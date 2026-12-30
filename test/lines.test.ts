import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { scanLines } from '../src/core/lines';

test('lines that span or exceed the 8 MB read buffer come out whole, and an unfinished tail is left', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'loggy-lines-')), 'a.jsonl');
  const MB = 1024 * 1024;
  const lines = [3, 7, 20, 0, 5].map((mb, i) => JSON.stringify({ i, x: String(i).repeat(mb * MB) }));
  const body = lines.join('\n') + '\n';
  const read = (from = 0) => {
    const out: string[] = [];
    const r = scanLines(file, from, (b, s, e) => out.push(b.toString('utf8', s, e)));
    return { out, ...r };
  };
  fs.writeFileSync(file, body + '{"half":');
  const a = read();
  expect(a.out.length).toBe(5);
  expect(a.out.every((l, i) => l === lines[i])).toBe(true);
  expect(a.endOffset).toBe(body.length);
  fs.appendFileSync(file, '1}');
  const b = read(a.endOffset);
  expect(b.out).toEqual(['{"half":1}']);
  expect(b.endOffset).toBe(b.size);
  expect(read(b.endOffset).out).toEqual([]);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});
