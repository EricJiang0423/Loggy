import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import { Pool } from '../src/server/pool';

test('workers start on demand with the configuration, and one that dies is replaced', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loggy-pool-'));
  const script = path.join(dir, 'worker.mjs');
  fs.writeFileSync(
    script,
    `import { parentPort, threadId } from 'node:worker_threads';
     let prices = 'none';
     parentPort.on('message', ({ id, task }) => {
       if (task.kind === 'prices') prices = Object.keys(task.table).join();
       if (task.file === 'die') throw new Error('boom');
       parentPort.postMessage({ id, result: { prices, threadId } });
     });`,
  );
  const pool = new Pool(pathToFileURL(script), 1);
  pool.configure({ kind: 'prices', table: { m1: { input: 1, output: 1 } as never } });
  const run = (file: string) => pool.run<{ prices: string; threadId: number }>({ kind: 'detail', files: [], file, agent: 'claude' } as never);
  const [a, b] = await Promise.all([run('1'), run('2')]);
  expect(a.prices).toBe('m1');
  expect(b.threadId).toBe(a.threadId);
  await expect(run('die')).rejects.toThrow('boom');
  const c = await run('3');
  expect(c.prices).toBe('m1');
  expect(c.threadId).not.toBe(a.threadId);
  await pool.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
