// Keeps an in-memory index of every session, backed by an on-disk store. Only files whose
// size or mtime changed are parsed again, and growing files are resumed from the last offset.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PARSER_VERSION, computeOutcome, type AccState } from '../core/acc.js';
import type { SummaryResult } from '../core/parse.js';
import { liveStatus } from '../shared/status.js';
import { AGENTS, type Agent, type IndexProgress, type SessionMark, type SessionSummary, type SourceInfo } from '../shared/types.js';
import { ensureDir } from './config.js';
import type { Pool } from './pool.js';
import { readCodexThreads, type CodexThreads } from './codexstate.js';
import { isTrimmed, type ExtraDir } from './remote.js';
import { groupProjects, isUnder, readBranch, readRemote, type GroupBy, type Place } from './projects.js';
import { Store, type Row, type Saved } from './store.js';

/** Changed sessions are written together, this long after the first change. */
const SAVE_MS = 10_000;
/** How long a computed list is reused while no log changes (folders and Kimi titles can). */
const VIEW_MS = 10_000;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// ponytail: matches the Codex app's default <…>/Codex/YYYY-MM-DD/<slug>; read its state if that moves.
const CODEX_SCRATCH = /^(.*\/Codex)\/\d{4}-\d{2}-\d{2}\//;
const KEEP_STATE_MS = 3 * 86400_000;
const HOT_MS = 20 * 60_000;
const HEAD_BYTES = 256 * 1024;
const SEARCH_CHARS = 30_000;

export interface Entry extends Row {
  gen: number;
}

export interface Sources {
  claudeDirs: string[];
  codexDirs: string[];
  kimiDirs?: string[];
  piDirs: string[];
}

interface Discovered {
  file: string;
  agent: Agent;
}

export class Indexer extends EventEmitter {
  readonly entries = new Map<string, Entry>();
  private removed = new Map<string, number>();
  /** Starts at the clock, so a page left open across a restart is behind and gets a full list. */
  gen = Date.now();
  private removedFloor = this.gen;
  progress: IndexProgress = { phase: 'idle', filesTotal: 0, filesDone: 0, bytesTotal: 0, bytesDone: 0, startedAt: 0 };
  sourceInfo: SourceInfo[] = [];
  private inflight = new Map<string, Promise<void>>();
  private dirty = new Set<string>();
  private scanning: Promise<void> | null = null;
  private rescanAgain = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private timers: NodeJS.Timeout[] = [];
  private watchers: fs.FSWatcher[] = [];
  private gitRoots = new Map<string, string>();
  private branches = new Map<string, string | undefined>();
  private places = new Map<string, Place>();
  groupBy: GroupBy = 'smart';
  /** AI summary per session id, attached to the list (kept by the server). */
  aiLite = new Map<string, NonNullable<SessionSummary['ai']>>();
  /** Bookmarks, labels and notes (kept by the server). */
  marks = new Map<string, SessionMark>();
  /** Smart categories (kept by the server). */
  categories?: { sessions: Record<string, string>; projects: Record<string, { category: string }> };
  private known: Discovered[] = [];
  private base: { claude: string[]; codex: string[] };
  /** Extra log folder -> the SSH host or cloud its sessions ran on. */
  private hostOf = new Map<string, string>();
  /** Harnesses turned on in Settings; files of the others are not indexed. */
  enabled = Object.fromEntries(AGENTS.map((a) => [a, true])) as Record<Agent, boolean>;
  readonly cacheFile: string;
  private store: Store;
  /** Changes not written yet; undefined: the file is gone. */
  private unsaved = new Map<string, Saved | undefined>();

  constructor(
    private readonly sources: Sources,
    private readonly pool: Pool,
    dataDir: string,
  ) {
    super();
    this.base = { claude: [...sources.claudeDirs], codex: [...sources.codexDirs] };
    this.cacheFile = path.join(ensureDir(path.join(dataDir, 'cache')), 'index-v3.sqlite');
    this.store = new Store(this.cacheFile);
  }

  // ---------- cache ----------

  loadCache(): void {
    this.importV2();
    for (const e of this.store.load()) this.entries.set(e.file, { ...e, gen: this.gen });
    this.grouped = this.view = undefined;
  }

  /** The single-file JSON index of Loggy 0.9 and older. */
  private oldIndex(): string {
    return path.join(path.dirname(this.cacheFile), 'index-v2.json');
  }

  /** Moves the old index into the store. */
  private importV2(): void {
    const old = this.oldIndex();
    if (!fs.existsSync(old)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(old, 'utf8'));
      if (raw.v === 2 && raw.parser === PARSER_VERSION && Array.isArray(raw.entries)) this.store.save((raw.entries as Saved[]).map((e) => [e.file, e]));
    } catch (err) {
      console.error('[loggy] could not import the old index, parsing the logs again:', (err as Error).message);
    }
    fs.rmSync(old, { force: true });
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, SAVE_MS);
    this.saveTimer.unref();
  }

  saveNow(): void {
    if (!this.unsaved.size) return;
    try {
      this.store.save(this.unsaved);
      this.unsaved.clear();
    } catch (err) {
      // Kept in memory and tried again with the next change.
      console.error('[loggy] could not write cache:', (err as Error).message);
    }
  }

  clearCache(): void {
    this.entries.clear();
    this.unsaved.clear();
    this.store.clear();
    fs.rmSync(this.oldIndex(), { force: true });
    this.gen++;
    this.removedFloor = this.gen;
  }

  // ---------- discovery ----------

  discover(): Discovered[] {
    const out: Discovered[] = [];
    const info: SourceInfo[] = [];
    for (const dir of this.sources.claudeDirs) {
      const projects = path.join(dir, 'projects');
      const before = out.length;
      for (const proj of readdir(projects)) {
        if (!proj.isDirectory()) continue;
        const pdir = path.join(projects, proj.name);
        for (const f of readdir(pdir)) {
          if (f.isFile() && f.name.endsWith('.jsonl')) out.push({ file: path.join(pdir, f.name), agent: 'claude' });
          else if (f.isDirectory()) {
            const sub = path.join(pdir, f.name, 'subagents');
            for (const s of readdir(sub)) {
              if (s.isFile() && s.name.endsWith('.jsonl')) out.push({ file: path.join(sub, s.name), agent: 'claude' });
            }
          }
        }
      }
      info.push({ agent: 'claude', dir: projects, exists: fs.existsSync(projects), files: out.length - before, bytes: 0 });
    }
    for (const dir of this.sources.codexDirs) {
      const before = out.length;
      for (const sub of ['sessions', 'archived_sessions']) walkRollouts(path.join(dir, sub), out, 0);
      info.push({ agent: 'codex', dir, exists: fs.existsSync(path.join(dir, 'sessions')), files: out.length - before, bytes: 0 });
    }
    for (const dir of this.sources.kimiDirs ?? []) {
      // sessions/wd_<dir>_<hash>/session_<id>/agents/<agent>/wire.jsonl
      const sessions = path.join(dir, 'sessions');
      const before = out.length;
      for (const wd of readdir(sessions)) {
        if (!wd.isDirectory() || !wd.name.startsWith('wd_')) continue;
        for (const sess of readdir(path.join(sessions, wd.name))) {
          if (!sess.isDirectory() || !sess.name.startsWith('session_')) continue;
          const agents = path.join(sessions, wd.name, sess.name, 'agents');
          for (const a of readdir(agents)) {
            const file = path.join(agents, a.name, 'wire.jsonl');
            if (a.isDirectory() && fs.existsSync(file)) out.push({ file, agent: 'kimi' });
          }
        }
      }
      info.push({ agent: 'kimi', dir: sessions, exists: fs.existsSync(sessions), files: out.length - before, bytes: 0 });
    }
    for (const dir of this.sources.piDirs) {
      const before = out.length;
      for (const proj of readdir(dir)) {
        if (!proj.isDirectory()) continue;
        const pdir = path.join(dir, proj.name);
        for (const f of readdir(pdir)) {
          if (f.isFile() && f.name.endsWith('.jsonl')) out.push({ file: path.join(pdir, f.name), agent: 'pi' });
        }
      }
      info.push({ agent: 'pi', dir, exists: fs.existsSync(dir), files: out.length - before, bytes: 0 });
    }
    // Prefer the plain file when both a .jsonl and its .zst copy exist.
    const plain = new Set(out.filter((d) => !d.file.endsWith('.zst')).map((d) => d.file));
    const result = out.filter((d) => this.enabled[d.agent] && !(d.file.endsWith('.zst') && plain.has(d.file.slice(0, -4))));
    this.sourceInfo = info;
    this.known = result;
    return result;
  }

  // ---------- scanning ----------

  /** Full pass: discover files, parse what changed, drop what disappeared. */
  scan(): Promise<void> {
    if (this.scanning) {
      this.rescanAgain = true;
      return this.scanning;
    }
    this.scanning = this.doScan().finally(() => {
      this.scanning = null;
      if (this.rescanAgain) {
        this.rescanAgain = false;
        void this.scan();
      }
    });
    return this.scanning;
  }

  private async doScan(): Promise<void> {
    const started = Date.now();
    this.progress = { phase: 'scanning', filesTotal: 0, filesDone: 0, bytesTotal: 0, bytesDone: 0, startedAt: started };
    this.emit('progress');
    const found = this.discover();
    const seen = new Set<string>();
    const jobs: { file: string; agent: Agent; size: number; mtime: number }[] = [];
    for (const d of found) {
      seen.add(d.file);
      let st: fs.Stats;
      try {
        st = fs.statSync(d.file);
      } catch {
        continue;
      }
      const s = this.sourceInfo.find((i) => i.agent === d.agent && (d.file.startsWith(i.dir) || d.file.startsWith(path.dirname(i.dir))));
      if (s) s.bytes += st.size;
      const e = this.entries.get(d.file);
      if (!e || e.size !== st.size || e.mtime !== st.mtimeMs) jobs.push({ ...d, size: st.size, mtime: st.mtimeMs });
    }
    for (const file of [...this.entries.keys()]) {
      if (!seen.has(file)) this.removeEntry(file);
    }
    jobs.sort((a, b) => b.mtime - a.mtime);
    this.progress = {
      phase: 'parsing',
      filesTotal: jobs.length,
      filesDone: 0,
      bytesTotal: jobs.reduce((n, j) => n + j.size, 0),
      bytesDone: 0,
      startedAt: started,
    };
    this.emit('progress');
    let lastEmit = Date.now();
    await Promise.all(
      jobs.map((j) =>
        this.parse(j.file, j.agent).then(() => {
          this.progress.filesDone++;
          this.progress.bytesDone += j.size;
          if (Date.now() - lastEmit > 250) {
            lastEmit = Date.now();
            this.emit('progress');
            this.emit('update');
          }
        }),
      ),
    );
    this.progress = { ...this.progress, phase: 'ready', finishedAt: Date.now(), lastDurationMs: Date.now() - started };
    this.emit('progress');
    this.emit('update');
    if (jobs.length) this.scheduleSave();
  }

  /** Parses one file (resuming when it only grew). Concurrent requests for a file coalesce. */
  parse(file: string, agent: Agent): Promise<void> {
    const running = this.inflight.get(file);
    if (running) {
      this.dirty.add(file);
      return running;
    }
    const p = this.doParse(file, agent)
      .catch((err) => {
        console.error(`[loggy] failed to parse ${file}: ${(err as Error).message}`);
      })
      .finally(() => {
        this.inflight.delete(file);
        if (this.dirty.delete(file)) void this.parse(file, agent);
      });
    this.inflight.set(file, p);
    return p;
  }

  private async doParse(file: string, agent: Agent): Promise<void> {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      this.removeEntry(file);
      return;
    }
    const prev = this.entries.get(file);
    if (prev && prev.size === st.size && prev.mtime === st.mtimeMs) return;
    // Text dropped before this index had it (e.g. a new parser): the remote sync pulls it back.
    if (isTrimmed(file)) return;
    const saved = prev && st.size >= prev.size ? this.resumeFrom(file) : undefined;
    const resume = saved && saved.offset <= st.size ? saved : undefined;
    const skipFrom = agent === 'claude' && !resume ? this.forkSources(file) : undefined;
    const r = await this.pool.run<SummaryResult>({ kind: 'summary', file, agent, resume, skipFrom });
    const summary = r.summary;
    summary.mtime = st.mtimeMs;
    // Pi logs carry no branch, so it is read from the repository the session ran in.
    if (agent === 'pi' && !summary.branch && summary.cwd) summary.branch = this.branchOf(summary.cwd);
    const keepState = Date.now() - st.mtimeMs < KEEP_STATE_MS && !file.endsWith('.zst');
    const row: Row = { file, agent, size: st.size, mtime: st.mtimeMs, offset: r.offset, summary, files: r.files };
    this.entries.set(file, { ...row, gen: ++this.gen });
    this.unsaved.set(file, { ...row, state: keepState ? r.state : undefined, search: searchText(summary, r.state) });
    if (summary.parentId) this.bumpParent(summary.parentId);
    this.scheduleSave();
  }

  private resumeFrom(file: string): { state: AccState; offset: number } | undefined {
    const u = this.unsaved.get(file);
    if (!u) return this.store.resume(file);
    return u.state ? { state: u.state, offset: u.offset } : undefined;
  }

  private bumpParent(parentId: string): void {
    for (const e of this.entries.values()) {
      if (e.summary.id === parentId) {
        e.gen = ++this.gen;
        return;
      }
    }
  }

  private removeEntry(file: string): void {
    const e = this.entries.get(file);
    if (!e) return;
    this.entries.delete(file);
    this.unsaved.set(file, undefined);
    this.removed.set(e.summary.id, ++this.gen);
    this.scheduleSave();
  }

  // ---------- live updates ----------

  /** Starts fs watchers plus polling of recently active files. */
  watch(): void {
    const roots = [
      ...this.sources.claudeDirs.map((d) => path.join(d, 'projects')),
      ...this.sources.codexDirs.flatMap((d) => [path.join(d, 'sessions'), path.join(d, 'archived_sessions')]),
      ...(this.sources.kimiDirs ?? []).map((d) => path.join(d, 'sessions')),
      ...this.sources.piDirs,
    ];
    let pending = false;
    const kick = () => {
      if (pending) return;
      pending = true;
      setTimeout(() => {
        pending = false;
        void this.pollHot(true);
      }, 80).unref();
    };
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      try {
        const w = fs.watch(root, { recursive: true }, (_ev, name) => {
          if (name && /\.jsonl(\.zst)?$/.test(String(name))) {
            const file = path.join(root, String(name));
            this.hotFiles.add(file);
            kick();
          }
        });
        w.on('error', () => undefined);
        this.watchers.push(w);
      } catch {
        // Recursive watching is unsupported here; polling still works.
      }
    }
    this.timers.push(setInterval(() => void this.pollHot(false), 2000));
    this.timers.push(
      setInterval(() => {
        if (!this.scanning) void this.scan();
      }, 30_000),
    );
    for (const t of this.timers) t.unref();
  }

  private hotFiles = new Set<string>();
  private lastLive = '';
  private polling = false;

  private async pollHot(fromWatch: boolean): Promise<void> {
    if (this.polling) {
      if (fromWatch) setTimeout(() => void this.pollHot(true), 100).unref();
      return;
    }
    this.polling = true;
    try {
      const now = Date.now();
      const files = new Set(this.hotFiles);
      this.hotFiles.clear();
      if (!fromWatch) for (const e of this.entries.values()) if (now - e.mtime < HOT_MS) files.add(e.file);
      let changed = false;
      const jobs: Promise<void>[] = [];
      for (const file of files) {
        let st: fs.Stats;
        try {
          st = fs.statSync(file);
        } catch {
          if (this.entries.has(file)) {
            this.removeEntry(file);
            changed = true;
          }
          continue;
        }
        const e = this.entries.get(file);
        if (e && e.size === st.size && e.mtime === st.mtimeMs) continue;
        const agent: Agent | undefined = e?.agent ?? this.agentOf(file);
        if (!agent) continue;
        changed = true;
        jobs.push(this.parse(file, agent));
      }
      await Promise.all(jobs);
      // A Claude process can change state (e.g. start waiting for approval) without writing a log line.
      if (!fromWatch) {
        const live = JSON.stringify([...this.liveClaude()].sort());
        if (live !== this.lastLive) {
          const before = new Map<string, string>(JSON.parse(this.lastLive || '[]'));
          const after = new Map<string, string>(JSON.parse(live));
          this.lastLive = live;
          for (const e of this.entries.values()) {
            const sid = e.summary.sessionId;
            if (e.agent === 'claude' && before.get(sid) !== after.get(sid)) {
              e.gen = ++this.gen;
              changed = true;
            }
          }
        }
      }
      if (changed) this.emit('update');
    } finally {
      this.polling = false;
    }
  }

  private agentOf(file: string): Agent | undefined {
    const agent = this.agentOfPath(file);
    return agent && this.enabled[agent] ? agent : undefined;
  }

  private agentOfPath(file: string): Agent | undefined {
    if (this.sources.claudeDirs.some((d) => file.startsWith(path.join(d, 'projects')))) return 'claude';
    if (this.sources.codexDirs.some((d) => file.startsWith(d)) && /rollout-.*\.jsonl(\.zst)?$/.test(file)) return 'codex';
    if ((this.sources.kimiDirs ?? []).some((d) => file.startsWith(path.join(d, 'sessions'))) && path.basename(file) === 'wire.jsonl') return 'kimi';
    if (this.sources.piDirs.some((d) => file.startsWith(d)) && file.endsWith('.jsonl')) return 'pi';
    return undefined;
  }

  /** Turns harnesses on or off; a harness turned off is dropped from the index and not watched. */
  setHarnesses(h: Partial<Record<Agent, boolean>>, rescan = true): void {
    const next = Object.fromEntries(AGENTS.map((a) => [a, h[a] !== false])) as Record<Agent, boolean>;
    if (AGENTS.every((a) => next[a] === this.enabled[a])) return;
    this.enabled = next;
    if (!rescan) return;
    this.gen++;
    this.removedFloor = this.gen;
    void this.scan();
  }

  /** Log folders pulled from SSH hosts or Codex Cloud, next to the local ones. */
  setExtra(dirs: ExtraDir[]): void {
    const claude = dirs.flatMap((d) => (d.claude ? [d.claude] : []));
    const codex = dirs.flatMap((d) => (d.codex ? [d.codex] : []));
    const next = [...this.base.claude, ...claude].join('\n') + '\0' + [...this.base.codex, ...codex].join('\n');
    if (next === this.sources.claudeDirs.join('\n') + '\0' + this.sources.codexDirs.join('\n')) return;
    this.sources.claudeDirs = [...this.base.claude, ...claude];
    this.sources.codexDirs = [...this.base.codex, ...codex];
    this.hostOf = new Map(dirs.flatMap((d) => [d.claude, d.codex].filter((x): x is string => !!x).map((x) => [x + path.sep, d.host] as [string, string])));
    this.gen++;
    this.removedFloor = this.gen;
    void this.scan();
  }

  close(): void {
    for (const t of this.timers) clearInterval(t);
    for (const w of this.watchers) w.close();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveNow();
    this.store.close();
  }

  // ---------- queries ----------

  private view?: { gen: number; at: number; app: CodexThreads; list: SessionSummary[]; byId: Map<string, SessionSummary> };

  /**
   * Summaries with live status and subagent roll-ups. The list is computed once per change;
   * what depends on the clock or on running processes is filled in on every call.
   */
  summaries(): SessionSummary[] {
    return this.current().list;
  }

  summary(id: string): SessionSummary | undefined {
    return this.current().byId.get(id);
  }

  private current(): NonNullable<Indexer['view']> {
    const now = Date.now();
    const app = this.codexThreads();
    let v = this.view;
    if (!v || v.gen !== this.gen || v.app !== app || now - v.at > VIEW_MS) {
      const list = this.compute(app);
      v = this.view = { gen: this.gen, at: now, app, list, byId: new Map(list.map((s) => [s.id, s])) };
    }
    const live = this.liveClaude();
    for (const s of v.list) {
      s.status = liveStatus(s, now);
      const proc = s.agent === 'claude' && !s.isSubagent ? live.get(s.sessionId) : undefined;
      if (proc === 'busy') s.status = 'running';
      else if (proc === 'waiting') s.status = 'needs_input';
      else if (proc === 'idle' && (s.status === 'running' || s.status === 'stalled')) s.status = 'idle';
      s.ai = this.aiLite.get(s.id);
    }
    return v;
  }

  private compute(app: CodexThreads): SessionSummary[] {
    const { groups, mergedId } = this.groups();
    const merged = [...groups.entries()].map(([key, pages]) => {
      const s = pages.length === 1 ? { ...pages[0].summary } : mergePages(pages.map((e) => e.summary), key.startsWith('lineage:'));
      // A mark made before a rewind is kept under the earlier id.
      for (let i = pages.length - 1; i >= 0 && !s.mark; i--) s.mark = this.marks.get(pages[i].summary.id);
      return s;
    });
    // Subagents of an earlier file of a forked conversation belong to the merged session.
    for (const s of merged) if (s.parentId && mergedId.has(s.parentId)) s.parentId = mergedId.get(s.parentId);
    // By session id: the Claude app also keeps a local copy of SSH sessions (projects/ssh-<id>),
    // which wins over the pulled one.
    const hostBySid = new Map<string, string>();
    for (const e of this.entries.values()) for (const [dir, host] of this.hostOf) if (e.file.startsWith(dir)) hostBySid.set(e.summary.id, host);
    for (const s of merged) s.host = hostBySid.get(s.id) ?? (s.agent === 'claude' && s.file.includes(`${path.sep}projects${path.sep}ssh-`) ? 'SSH' : undefined);
    // The Codex app's own thread names (latest rename) and the projects the user put threads in.
    for (const s of merged) {
      const name = s.agent === 'codex' ? app.names.get(s.sessionId) : undefined;
      if (name) {
        s.title = name;
        s.titleSource = 'custom';
      }
    }
    for (const s of merged) {
      const t = s.agent === 'kimi' && !s.isSubagent ? this.kimiTitle(s.file) : undefined;
      if (t) {
        s.title = t.title;
        s.titleSource = t.custom ? 'custom' : 'ai';
      }
    }
    // Codex threads are placed by folder like Claude sessions, so both land in the same project:
    // a thread that ran outside its app project's folders counts as in the first one, and the
    // dated folders the app makes for chats without a project count as one folder.
    const home = new Map<string, string>();
    for (const s of merged) {
      if (s.agent !== 'codex' || !s.cwd) continue;
      const roots = app.projects.get(s.sessionId);
      const scratch = CODEX_SCRATCH.exec(s.cwd + '/')?.[1];
      if (roots && !roots.some((r) => isUnder(s.cwd, r))) home.set(s.sessionId, roots[0]);
      else if (!roots && scratch) home.set(s.sessionId, scratch);
    }
    groupProjects(merged, this.groupBy, (cwd) => this.place(cwd), undefined, home);
    if (this.categories) {
      const cats = this.categories;
      const byId = new Map(merged.map((s) => [s.id, s]));
      for (const s of merged) s.category = cats.sessions[s.id] ?? cats.projects[s.projectPath]?.category;
      // Subagents take their parent's category.
      for (const s of merged) if (s.isSubagent && s.parentId) s.category = byId.get(s.parentId)?.category ?? s.category;
    }
    const byId = new Map(merged.map((s) => [s.id, s]));
    for (const s of merged) {
      // A subagent's edits count as committed once its parent commits after them.
      const parent = s.isSubagent && s.uncommittedEdits && s.parentId ? byId.get(s.parentId) : undefined;
      if (parent?.lastCommitTs && s.lastEditTs && parent.lastCommitTs >= s.lastEditTs) {
        s.uncommittedEdits = false;
        s.outcome = computeOutcome(s.turns, s.lastTurn, false, s.pendingBackground);
      }
    }
    // Handoffs: a first prompt that names one other session (Loggy's handoff text, a codex://
    // link, a log path) continues it, across Claude and Codex alike.
    const bySid = new Map<string, string>();
    for (const s of merged) if (!s.isSubagent) bySid.set(s.sessionId.toLowerCase(), s.id);
    for (const s of merged) {
      if (s.isSubagent) continue;
      const named = new Set((s.firstPrompt.match(UUID) ?? []).map((u) => bySid.get(u.toLowerCase())).filter((id) => id && id !== s.id));
      if (named.size === 1) s.continues = [...named][0];
    }
    const kids = new Map<string, { n: number; cost: number }>();
    for (const s of merged) {
      const p = s.parentId;
      if (!p) continue;
      const k = kids.get(p) ?? { n: 0, cost: 0 };
      k.n++;
      k.cost += s.costUSD;
      kids.set(p, k);
    }
    for (const s of merged) {
      const k = kids.get(s.id);
      s.children = k?.n ?? 0;
      s.totalCostUSD = s.costUSD + (k?.cost ?? 0);
    }
    return merged;
  }

  /** Changes since a generation: full list when the client is too far behind. */
  delta(since: number): { gen: number; full: boolean; sessions: SessionSummary[]; removed: string[] } {
    const all = this.summaries();
    if (!(since >= this.removedFloor && since <= this.gen)) return { gen: this.gen, full: true, sessions: all, removed: [] };
    const changedFiles = new Set<string>();
    const { mergedId } = this.groups();
    for (const e of this.entries.values()) if (e.gen > since) changedFiles.add(mergedId.get(e.summary.id) ?? e.summary.id);
    const removed = [...this.removed.entries()].filter(([, g]) => g > since).map(([id]) => id);
    return { gen: this.gen, full: false, sessions: all.filter((s) => changedFiles.has(s.id)), removed };
  }

  private grouped?: { gen: number; groups: Map<string, Entry[]>; mergedId: Map<string, string>; pages: Map<string, Entry[]> };

  /**
   * Entries grouped into sessions, oldest page first. One session can span files: newer Codex
   * versions continue a thread in a new rollout file with the same thread id, and a Claude
   * rewind forks the conversation into a new file that starts with a copy of the old one.
   */
  private groups(): NonNullable<Indexer['grouped']> {
    if (this.grouped?.gen === this.gen) return this.grouped;
    const byId = new Map<string, Entry[]>();
    for (const e of this.entries.values()) {
      const s = e.summary;
      const key = s.agent === 'claude' && !s.isSubagent && s.lineage ? `lineage:${s.lineage}` : s.id;
      const pages = byId.get(key);
      if (!pages) {
        byId.set(key, [e]);
        continue;
      }
      // The same rollout under two roots (e.g. sessions and archived_sessions) is one page.
      const dup = pages.findIndex((p) => path.basename(p.file) === path.basename(e.file));
      if (dup === -1) pages.push(e);
      else if (e.summary.end > pages[dup].summary.end) pages[dup] = e;
    }
    for (const pages of byId.values()) if (pages.length > 1) pages.sort((a, b) => a.summary.start - b.summary.start);
    // Id of every page -> its session's pages, and the id of that session (the newest page's).
    const pagesOf = new Map<string, Entry[]>();
    const mergedId = new Map<string, string>();
    for (const pages of byId.values()) {
      const id = pages[pages.length - 1].summary.id;
      for (const p of pages) {
        if (!pagesOf.has(p.summary.id)) pagesOf.set(p.summary.id, pages);
        if (pages.length > 1) mergedId.set(p.summary.id, id);
      }
    }
    return (this.grouped = { gen: this.gen, groups: byId, mergedId, pages: pagesOf });
  }

  /** Every page of a session, oldest first; any page's id finds the session. */
  pagesOf(id: string): Entry[] {
    return this.groups().pages.get(id) ?? [];
  }

  /** Sessions that edited the same files, most shared first. */
  related(id: string, limit = 8): { id: string; shared: number }[] {
    const { groups, mergedId } = this.groups();
    const filesOf = (pages: Entry[]) => new Set(pages.flatMap((p) => p.files ?? []));
    const mine = filesOf(this.pagesOf(id));
    if (!mine.size) return [];
    const self = mergedId.get(id) ?? id;
    const out: { id: string; shared: number }[] = [];
    for (const pages of groups.values()) {
      const gid = pages[pages.length - 1].summary.id;
      if (gid === self || pages[0].summary.isSubagent) continue;
      let shared = 0;
      for (const f of filesOf(pages)) if (mine.has(f)) shared++;
      if (shared) out.push({ id: mergedId.get(gid) ?? gid, shared });
    }
    return out.sort((a, b) => b.shared - a.shared).slice(0, limit);
  }

  search(q: string): string[] {
    // A pasted codex://threads/<id> link or log path searches by the session id inside it.
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean).map((t) => t.match(UUID)?.[0] ?? t);
    if (!terms.length) return [];
    const { mergedId } = this.groups();
    this.saveNow();
    const hits = terms.map((t) => this.store.matching(t));
    const out = new Set<string>();
    const names = this.codexThreads().names;
    for (const e of this.entries.values()) {
      const name = e.agent === 'codex' ? names.get(e.summary.sessionId)?.toLowerCase() : undefined;
      if (terms.every((t, i) => hits[i].has(e.file) || name?.includes(t))) out.add(mergedId.get(e.summary.id) ?? e.summary.id);
    }
    return [...out];
  }

  private threads?: { parts: CodexThreads[]; value: CodexThreads };

  /** Thread names and projects of every Codex home; the same object until one of them changes. */
  private codexThreads(): CodexThreads {
    const parts = this.sources.codexDirs.map((d) => readCodexThreads(d));
    const last = this.threads;
    if (last && last.parts.length === parts.length && parts.every((p, i) => p === last.parts[i])) return last.value;
    const value: CodexThreads = { names: new Map(parts.flatMap((p) => [...p.names])), projects: new Map(parts.flatMap((p) => [...p.projects])) };
    this.threads = { parts, value };
    return value;
  }

  /** Current title of a Kimi Code session (state.json changes on a rename without a log line). */
  private kimiTitles = new Map<string, { mtime: number; title?: string; custom: boolean }>();
  private kimiTitle(file: string): { title: string; custom: boolean } | undefined {
    const state = path.join(path.dirname(path.dirname(path.dirname(file))), 'state.json');
    let mtime = 0;
    try {
      mtime = fs.statSync(state).mtimeMs;
    } catch {
      return undefined;
    }
    let hit = this.kimiTitles.get(state);
    if (!hit || hit.mtime !== mtime) {
      hit = { mtime, custom: false };
      try {
        const d = JSON.parse(fs.readFileSync(state, 'utf8'));
        if (typeof d.title === 'string' && d.title.trim()) hit = { mtime, title: d.title.trim(), custom: !!d.isCustomTitle };
      } catch {
        // being rewritten; keep the parsed title
      }
      this.kimiTitles.set(state, hit);
    }
    return hit.title ? { title: hit.title, custom: hit.custom } : undefined;
  }

  // ---------- live Claude processes ----------

  /** sessionId -> status of running Claude Code processes (~/.claude/sessions/<pid>.json). */
  private liveClaude(): Map<string, string> {
    // A handful of small files; read every time so a new state shows up immediately.
    const value = new Map<string, string>();
    for (const dir of this.sources.claudeDirs) {
      for (const f of readdir(path.join(dir, 'sessions'))) {
        if (!f.isFile() || !f.name.endsWith('.json')) continue;
        try {
          const d = JSON.parse(fs.readFileSync(path.join(dir, 'sessions', f.name), 'utf8'));
          if (typeof d.sessionId !== 'string' || typeof d.status !== 'string' || !pidAlive(d.pid)) continue;
          value.set(d.sessionId, d.status);
        } catch {
          // being rewritten; try again next time
        }
      }
    }
    return value;
  }

  // ---------- rewinds ----------

  /** file -> first uuid ('' when none), with the size it was read at. */
  private heads = new Map<string, { size: number; head: string }>();

  /** uuid of the first record of a Claude transcript: forks of one conversation share it. */
  private lineageHead(file: string): string | undefined {
    const parsed = this.entries.get(file)?.summary.lineage;
    if (parsed) return parsed;
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      return undefined;
    }
    const hit = this.heads.get(file);
    // a miss is final once the whole read window is filled; until then the file may still grow into it
    if (hit && (hit.head || hit.size === size || hit.size >= HEAD_BYTES)) return hit.head || undefined;
    let text = '';
    try {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(Math.min(size, HEAD_BYTES));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      text = buf.toString('utf8', 0, n);
    } catch {
      return undefined;
    }
    let head = '';
    for (const line of text.split('\n')) {
      if (!line.includes('"uuid"')) continue;
      try {
        const d = JSON.parse(line);
        if (typeof d.uuid === 'string' && !d.isSidechain) {
          head = d.uuid;
          break;
        }
      } catch {
        // partial line at the end of the read
      }
    }
    this.heads.set(file, { size, head });
    return head || undefined;
  }

  /** Earlier files of the same conversation, oldest first: their records were copied into this one. */
  private forkSources(file: string): string[] | undefined {
    if (file.includes(`${path.sep}subagents${path.sep}`)) return undefined;
    const head = this.lineageHead(file);
    if (!head) return undefined;
    const born = (f: string) => {
      try {
        const st = fs.statSync(f);
        return [st.birthtimeMs || st.mtimeMs, st.mtimeMs];
      } catch {
        return [Infinity, Infinity];
      }
    };
    const mine = born(file);
    const earlier = this.known
      .filter((d) => d.agent === 'claude' && d.file !== file && !d.file.includes(`${path.sep}subagents${path.sep}`) && path.dirname(d.file) === path.dirname(file))
      .filter((d) => this.lineageHead(d.file) === head)
      .map((d) => ({ f: d.file, b: born(d.file) }))
      .filter((x) => x.b[0] < mine[0] || (x.b[0] === mine[0] && x.b[1] < mine[1]))
      .sort((a, b) => a.b[0] - b.b[0] || a.b[1] - b.b[1]);
    return earlier.length ? earlier.map((x) => x.f) : undefined;
  }

  // ---------- helpers ----------

  gitRoot(cwd: string): string {
    if (!cwd) return '';
    const hit = this.gitRoots.get(cwd);
    if (hit !== undefined) return hit;
    let dir = cwd;
    let root = cwd;
    for (let i = 0; i < 30; i++) {
      if (fs.existsSync(path.join(dir, '.git'))) {
        root = dir;
        break;
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    this.gitRoots.set(cwd, root);
    return root;
  }

  place(cwd: string): Place {
    let p = this.places.get(cwd);
    if (!p) {
      const root = this.gitRoot(cwd);
      const isGit = fs.existsSync(path.join(root, '.git'));
      p = { root, isGit, remote: isGit ? readRemote(root) : undefined };
      this.places.set(cwd, p);
    }
    return p;
  }

  /** Checked-out branch of the repository containing cwd, cached per git root. */
  private branchOf(cwd: string): string | undefined {
    const root = this.gitRoot(cwd);
    if (!fs.existsSync(path.join(root, '.git'))) return undefined;
    let branch = this.branches.get(root);
    if (branch === undefined) {
      branch = readBranch(root);
      this.branches.set(root, branch);
    }
    return branch;
  }

  /** New smart categories: every client gets a full list. */
  setCategories(c: Indexer['categories']): void {
    this.categories = c;
    this.gen++;
    this.removedFloor = this.gen;
    this.emit('update');
  }

  /** Marks a session as changed (e.g. a new AI summary) so clients fetch it again. */
  touch(id: string): void {
    for (const e of this.pagesOf(id)) e.gen = ++this.gen;
    this.emit('update');
  }

  /** Changes how sessions are grouped into projects; clients get a full list next time. */
  setGroupBy(mode: GroupBy): void {
    if (mode === this.groupBy) return;
    this.groupBy = mode;
    this.gen++;
    this.removedFloor = this.gen;
    this.emit('update');
  }

  knownFiles(): number {
    return this.known.length;
  }
}

/** One session from the summaries of its pages, oldest first. */
/** User inputs on the final path of a forked conversation (later files replace what came after their fork). */
function keptInputs(pages: SessionSummary[]): number {
  let kept = pages[0].inputTimes;
  for (const p of pages.slice(1)) kept = [...kept.filter((t) => !p.forkTs || t <= p.forkTs), ...p.inputTimes];
  return kept.length;
}

function mergePages(pages: SessionSummary[], forked = false): SessionSummary {
  const first = pages[0];
  const last = pages[pages.length - 1];
  const sum = (k: keyof SessionSummary) => pages.reduce((n, p) => n + (p[k] as number), 0);
  const buckets = new Map<number, number>();
  for (const p of pages) for (const [b, v] of p.buckets) buckets.set(b, (buckets.get(b) ?? 0) + v);
  const named = last.titleSource === 'custom' || last.titleSource === 'ai' ? last : first;
  return {
    ...last,
    title: named.title,
    titleSource: named.titleSource,
    firstPrompt: first.firstPrompt,
    models: [...new Set(pages.flatMap((p) => p.models))],
    start: Math.min(...pages.map((p) => p.start || Infinity)) || last.start,
    end: Math.max(...pages.map((p) => p.end)),
    mtime: Math.max(...pages.map((p) => p.mtime)),
    tokens: {
      input: pages.reduce((n, p) => n + p.tokens.input, 0),
      output: pages.reduce((n, p) => n + p.tokens.output, 0),
      cacheRead: pages.reduce((n, p) => n + p.tokens.cacheRead, 0),
      cacheWrite: pages.reduce((n, p) => n + p.tokens.cacheWrite, 0),
      reasoning: pages.reduce((n, p) => n + p.tokens.reasoning, 0),
    },
    costUSD: sum('costUSD'),
    ctxPeakPct: Math.max(...pages.map((p) => p.ctxPeakPct)),
    maxToolCallsPerTurn: Math.max(...pages.map((p) => p.maxToolCallsPerTurn)),
    turns: sum('turns'),
    userInputs: sum('userInputs'),
    toolCalls: sum('toolCalls'),
    toolErrors: sum('toolErrors'),
    interrupts: sum('interrupts'),
    compactions: sum('compactions'),
    apiErrors: sum('apiErrors'),
    questions: sum('questions'),
    // ponytail: a file edited on two pages counts twice here; the detail view has the exact list.
    filesChanged: sum('filesChanged'),
    linesAdded: sum('linesAdded'),
    linesRemoved: sum('linesRemoved'),
    commits: sum('commits'),
    pushes: sum('pushes'),
    activeMs: sum('activeMs'),
    waitMs: sum('waitMs'),
    badLines: sum('badLines'),
    hasPlan: pages.some((p) => p.hasPlan),
    lastEditTs: Math.max(0, ...pages.map((p) => p.lastEditTs ?? 0)) || undefined,
    lastCommitTs: Math.max(0, ...pages.map((p) => p.lastCommitTs ?? 0)) || undefined,
    repo: pages.find((p) => p.repo)?.repo,
    commitShas: pages.flatMap((p) => p.commitShas ?? []),
    commitRuns: pages.flatMap((p) => p.commitRuns ?? []),
    buckets: [...buckets].sort((a, b) => a[0] - b[0]),
    inputTimes: pages.flatMap((p) => p.inputTimes).slice(-500),
    ...(forked ? { rewinds: pages.length - 1, rewoundInputs: pages.reduce((n, p) => n + p.inputTimes.length, 0) - keptInputs(pages) } : {}),
  };
}

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readdir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function walkRollouts(dir: string, out: Discovered[], depth: number): void {
  if (depth > 5) return;
  for (const d of readdir(dir)) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) walkRollouts(p, out, depth + 1);
    else if (d.isFile() && /^rollout-.*\.jsonl(\.zst)?$/.test(d.name)) out.push({ file: p, agent: 'codex' });
  }
}

function searchText(s: SessionSummary, state: AccState): string {
  const parts = [s.title, s.firstPrompt, s.cwd, s.branch ?? '', s.models.join(' '), s.sessionId];
  let left = SEARCH_CHARS - parts.join('\n').length;
  for (const t of state.turns) {
    if (left <= 0) break;
    parts.push(t.prompt);
    left -= t.prompt.length + 1;
  }
  return parts.join('\n').slice(0, SEARCH_CHARS).toLowerCase().slice(0, SEARCH_CHARS);
}
