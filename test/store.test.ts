import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { PARSER_VERSION } from '../src/core/acc';
import { summarizeFile } from '../src/core/parse';
import { Indexer } from '../src/server/indexer';
import { Pool } from '../src/server/pool';

let root: string;
let open: Indexer[];
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'loggy-store-'));
  fs.mkdirSync(path.join(root, 'claude', 'projects', '-w-app'), { recursive: true });
  open = [];
});
afterEach(() => {
  for (const ix of open) ix.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const sid = (n: number) => `cccccccc-0000-4000-8000-00000000000${n}`;
const logOf = (n: number) => path.join(root, 'claude', 'projects', '-w-app', `${sid(n)}.jsonl`);
const say = (n: number, text: string, i: number) =>
  fs.appendFileSync(logOf(n), JSON.stringify({ type: 'user', uuid: `u${n}-${i}`, parentUuid: null, isSidechain: false, sessionId: sid(n), cwd: '/w/app', timestamp: new Date(Date.now() + i).toISOString(), promptId: `p${i}`, origin: { kind: 'human' }, message: { role: 'user', content: text } }) + '\n');

/** An indexer whose parses are recorded: did each one resume? */
function indexer(): { ix: Indexer; resumed: boolean[] } {
  const pool = new Pool(undefined);
  const resumed: boolean[] = [];
  const run = pool.run.bind(pool);
  pool.run = ((task: any, priority?: boolean) => {
    if (task.kind === 'summary') resumed.push(!!task.resume);
    return run(task, priority);
  }) as typeof pool.run;
  const ix = new Indexer({ claudeDirs: [path.join(root, 'claude')], codexDirs: [], piDirs: [] }, pool, path.join(root, 'data'));
  open.push(ix);
  ix.loadCache();
  return { ix, resumed };
}
const restart = (ix: Indexer) => {
  ix.close();
  open = open.filter((x) => x !== ix);
  return indexer();
};
const dbFile = () => path.join(root, 'data', 'cache', 'index-v3.sqlite');
const plain = (ix: Indexer) => JSON.parse(JSON.stringify(ix.summaries()));

test('a restart reads the store, resumes a grown log and matches a full parse', async () => {
  say(1, 'first prompt', 1);
  say(2, 'other session', 1);
  const a = indexer();
  await a.ix.scan();
  const before = plain(a.ix);
  const b = restart(a.ix);
  await b.ix.scan();
  expect(b.resumed).toEqual([]);
  expect(plain(b.ix)).toEqual(before);
  expect(b.ix.gen).toBeGreaterThan(0);

  say(1, 'second prompt', 2);
  await b.ix.scan();
  expect(b.resumed).toEqual([true]);
  say(1, 'third prompt', 3); // resumes from the change that is not written yet
  await b.ix.scan();
  expect(b.resumed).toEqual([true, true]);
  expect(b.ix.search('third')).toEqual([`claude:${sid(1)}`]);
  const grown = plain(b.ix);
  b.ix.clearCache();
  await b.ix.scan();
  expect(b.resumed.slice(2)).toEqual([false, false]);
  const byId = (l: any[]) => [...l].sort((x, y) => x.id.localeCompare(y.id));
  expect(byId(plain(b.ix))).toEqual(byId(grown));
});

test('only the changed session is written, and a deleted log leaves the store', async () => {
  for (const n of [1, 2, 3]) say(n, `prompt ${n}`, 1);
  const { ix } = indexer();
  await ix.scan();
  ix.saveNow();
  const db = new DatabaseSync(dbFile());
  // Mark every row; a rewritten row loses the mark.
  db.exec("UPDATE sessions SET agent = 'marked'");
  say(2, 'more', 2);
  fs.rmSync(logOf(3));
  await ix.scan();
  ix.saveNow();
  const rows = db.prepare('SELECT file, agent FROM sessions ORDER BY file').all() as { file: string; agent: string }[];
  expect(rows.map((r) => [r.file, r.agent])).toEqual([
    [logOf(1), 'marked'],
    [logOf(2), 'claude'],
  ]);
  expect(db.prepare('SELECT count(*) AS n FROM search').get()).toEqual({ n: 2 });
  db.close();
});

test('the JSON index of older versions is imported once, without parsing again', async () => {
  say(1, 'find me later', 1);
  const st = fs.statSync(logOf(1));
  const r = summarizeFile(logOf(1), 'claude');
  const old = path.join(root, 'data', 'cache', 'index-v2.json');
  const write = (parser: number) => {
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, JSON.stringify({ v: 2, parser, entries: [{ file: logOf(1), agent: 'claude', size: st.size, mtime: st.mtimeMs, offset: r.offset, state: r.state, summary: { ...r.summary, mtime: st.mtimeMs }, search: 'find me later', files: r.files }] }));
  };
  write(PARSER_VERSION);
  const a = indexer();
  await a.ix.scan();
  expect(a.resumed).toEqual([]);
  expect(a.ix.search('LATER')).toEqual([`claude:${sid(1)}`]);
  expect(fs.existsSync(old)).toBe(false);
  say(1, 'and more', 2);
  await a.ix.scan();
  expect(a.resumed).toEqual([true]);

  // One from another parser version is dropped and the logs are parsed again.
  a.ix.clearCache();
  write(PARSER_VERSION - 1);
  const b = restart(a.ix);
  await b.ix.scan();
  expect(b.resumed).toEqual([false]);
});

test('a damaged store is rebuilt from the logs', async () => {
  say(1, 'hello', 1);
  fs.mkdirSync(path.dirname(dbFile()), { recursive: true });
  fs.writeFileSync(dbFile(), 'not a database, '.repeat(500));
  const { ix } = indexer();
  await ix.scan();
  expect(ix.summaries().length).toBe(1);
  ix.saveNow();
  const b = restart(ix);
  await b.ix.scan();
  expect(b.resumed).toEqual([]);
});

test('status follows the clock while nothing changes, and a client from before a restart gets everything', async () => {
  say(1, 'hello', 1);
  const { ix } = indexer();
  await ix.scan();
  expect(ix.summaries()[0].status).toBe('running');
  const real = Date.now;
  Date.now = () => real() + 5 * 60_000;
  try {
    expect(ix.summaries()[0].status).toBe('stalled');
  } finally {
    Date.now = real;
  }
  expect(ix.delta(ix.gen)).toMatchObject({ full: false, sessions: [] });
  expect(ix.delta(12).full).toBe(true);
  expect(ix.delta(NaN).full).toBe(true);
});
