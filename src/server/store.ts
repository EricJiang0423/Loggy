// On-disk index: one row per log file in SQLite, so a changed session rewrites its own row and
// not the whole index. Parser state and search text are only kept here, not in memory.

import fs from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { PARSER_VERSION, type AccState } from '../core/acc.js';
import type { Agent, SessionSummary } from '../shared/types.js';

const STORE_VERSION = 3;
/** SQLITE_CORRUPT and SQLITE_NOTADB. */
const DAMAGED = [11, 26];

export interface Row {
  file: string;
  agent: Agent;
  size: number;
  mtime: number;
  offset: number;
  summary: SessionSummary;
  /** Paths edited in the session (for related sessions). */
  files?: string[];
}

export interface Saved extends Row {
  /** Parser state to resume from when the file grows. */
  state?: AccState;
  /** Lowercase text the search looks in. */
  search: string;
}

export class Store {
  private db: DatabaseSync;
  private put!: StatementSync;
  private putText!: StatementSync;

  constructor(readonly file: string) {
    try {
      this.db = this.open(file);
    } catch (err) {
      const damaged = DAMAGED.includes((err as { errcode?: number }).errcode ?? 0);
      console.error(`[loggy] ${damaged ? 'the index is damaged, building a new one' : 'could not open the index, keeping it in memory'}:`, (err as Error).message);
      if (damaged) for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
      this.db = this.open(damaged ? file : ':memory:');
    }
  }

  private open(file: string): DatabaseSync {
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 4194304;');
      const version = STORE_VERSION * 1000 + PARSER_VERSION;
      const found = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      if (found !== version) db.exec('DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS search;');
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (file TEXT PRIMARY KEY, agent TEXT, size INTEGER, mtime REAL, offset INTEGER, summary TEXT, files TEXT, state TEXT);
        CREATE TABLE IF NOT EXISTS search (file TEXT PRIMARY KEY, text TEXT);
        PRAGMA user_version = ${version};`);
      this.put = db.prepare(
        `INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (file) DO UPDATE SET
          agent = excluded.agent, size = excluded.size, mtime = excluded.mtime, offset = excluded.offset, summary = excluded.summary, files = excluded.files, state = excluded.state`,
      );
      this.putText = db.prepare('INSERT INTO search VALUES (?, ?) ON CONFLICT (file) DO UPDATE SET text = excluded.text WHERE text <> excluded.text');
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  load(): Row[] {
    const rows = this.db.prepare('SELECT file, agent, size, mtime, offset, summary, files FROM sessions ORDER BY rowid').all() as unknown as (Omit<Row, 'summary' | 'files'> & { summary: string; files: string | null })[];
    return rows.map((r) => ({ ...r, summary: JSON.parse(r.summary), files: r.files ? JSON.parse(r.files) : undefined }));
  }

  /** Writes changed rows and drops removed ones (undefined), all or nothing. */
  save(rows: Iterable<[string, Saved | undefined]>): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [file, r] of rows) {
        if (!r) {
          this.db.prepare('DELETE FROM sessions WHERE file = ?').run(file);
          this.db.prepare('DELETE FROM search WHERE file = ?').run(file);
          continue;
        }
        this.put.run(file, r.agent, r.size, r.mtime, r.offset, JSON.stringify(r.summary), r.files ? JSON.stringify(r.files) : null, r.state ? JSON.stringify(r.state) : null);
        this.putText.run(file, r.search);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Where to resume parsing. State and offset come from one row, so they always match. */
  resume(file: string): { state: AccState; offset: number } | undefined {
    const r = this.db.prepare('SELECT state, offset FROM sessions WHERE file = ?').get(file) as { state: string | null; offset: number } | undefined;
    return r?.state ? { state: JSON.parse(r.state), offset: r.offset } : undefined;
  }

  /** Files whose search text contains the term. */
  matching(term: string): Set<string> {
    return new Set((this.db.prepare('SELECT file FROM search WHERE instr(text, ?) > 0').all(term) as { file: string }[]).map((r) => r.file));
  }

  clear(): void {
    this.db.exec('DELETE FROM sessions; DELETE FROM search;');
  }

  close(): void {
    this.db.close();
  }
}
