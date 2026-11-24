import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SessionStore } from '../src/sessions.js';

async function tmpFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccbot-'));
  return path.join(dir, 'sub', 'sessions.json');
}

test('保存した内容を再読み込みで復元できる', async () => {
  const file = await tmpFile();
  const a = new SessionStore(file);
  await a.load();
  assert.equal(a.get('t1'), null);
  await a.set('t1', { agent: 'claude', project: 'p', sessionId: null });
  await a.set('t1', { sessionId: 's-1' });

  const b = new SessionStore(file);
  await b.load();
  const rec = b.get('t1');
  assert.equal(rec.agent, 'claude');
  assert.equal(rec.project, 'p');
  assert.equal(rec.sessionId, 's-1');
});

test('連続書き込みでも最後の状態が残る', async () => {
  const file = await tmpFile();
  const s = new SessionStore(file);
  await s.load();
  await Promise.all(Array.from({ length: 20 }, (_, i) => s.set(`t${i}`, { sessionId: `s${i}` })));
  const r = new SessionStore(file);
  await r.load();
  assert.equal(Object.keys(r.data).length, 20);
});

test('壊れたファイルは退避して空から始める', async () => {
  const file = await tmpFile();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{ broken');
  const s = new SessionStore(file, { warn: () => {} });
  await s.load();
  assert.deepEqual(s.data, {});
  const files = await fs.readdir(path.dirname(file));
  assert.ok(files.some((f) => f.startsWith('sessions.json.broken')));
});
