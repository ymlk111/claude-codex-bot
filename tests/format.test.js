import test from 'node:test';
import assert from 'node:assert/strict';
import { splitMessage, formatDuration, renderProgress, truncate, oneLine, threadName } from '../src/format.js';

const fenceCount = (s) => (s.match(/^\s*```/gm) ?? []).length;

test('短い文はそのまま1つ', () => {
  assert.deepEqual(splitMessage('こんにちは'), ['こんにちは']);
  assert.deepEqual(splitMessage(''), []);
});

test('長文は上限以内に分割し、内容を失わない', () => {
  const lines = Array.from({ length: 300 }, (_, i) => `行${i} ${'あ'.repeat(20)}`);
  const text = lines.join('\n');
  const chunks = splitMessage(text, 500);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 500, `長さ ${c.length}`);
  assert.equal(chunks.join('\n'), text);
});

test('改行のない極端に長い行も分割する', () => {
  const text = 'x'.repeat(5000);
  const chunks = splitMessage(text, 1900);
  for (const c of chunks) assert.ok(c.length <= 1900);
  assert.equal(chunks.join(''), text);
});

test('コードブロックの途中で切れたら閉じて次で開き直す', () => {
  const code = Array.from({ length: 100 }, (_, i) => `console.log(${i}); // ${'z'.repeat(30)}`).join('\n');
  const text = `説明です\n\`\`\`js\n${code}\n\`\`\`\nおわり`;
  const chunks = splitMessage(text, 800);
  assert.ok(chunks.length > 2);
  for (const c of chunks) {
    assert.ok(c.length <= 800, `長さ ${c.length}`);
    assert.equal(fenceCount(c) % 2, 0, `フェンスが閉じていない: ${c.slice(0, 40)}`);
  }
  assert.ok(chunks[1].startsWith('```js'));
  assert.ok(chunks.at(-1).endsWith('おわり'));
});

test('経過時間の表示', () => {
  assert.equal(formatDuration(4_200), '4秒');
  assert.equal(formatDuration(83_000), '1分23秒');
  assert.equal(formatDuration(3_725_000), '1時間2分');
});

test('truncate / oneLine', () => {
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(truncate('abc', 4), 'abc');
  assert.equal(oneLine('  一行目  \n二行目', 50), '一行目');
  assert.equal(oneLine(undefined), '');
});

test('スレッド名は100文字以内で改行なし', () => {
  const name = threadName('Claude', 'my-app', 'あ'.repeat(200) + '\nい');
  assert.ok(name.length <= 100);
  assert.ok(name.startsWith('Claude・my-app: '));
  assert.ok(!name.includes('\n'));
});

test('進捗表示: 直近10件・件数・経過時間、コードブロックを壊さない', () => {
  const activities = Array.from({ length: 15 }, (_, i) => `▶ cmd${i}`);
  activities.push('▶ echo ```danger```');
  const s = renderProgress({ label: 'Codex', activities, total: 16, elapsedMs: 65_000, status: 'running' });
  assert.match(s, /Codex/);
  assert.match(s, /1分5秒/);
  assert.match(s, /16件/);
  assert.ok(!s.includes('cmd5\n'), '古い操作は表示しない');
  assert.ok(s.includes('cmd14'));
  assert.ok(s.includes("'''danger'''"), '``` は無害化する');
  assert.equal(fenceCount(s) % 2, 0);
  assert.ok(s.length <= 2000);
});

test('進捗表示: 状態ごとの見出し', () => {
  const base = { label: 'Claude', activities: [], total: 0, elapsedMs: 1000 };
  assert.match(renderProgress({ ...base, status: 'success' }), /✅/);
  assert.match(renderProgress({ ...base, status: 'error' }), /❌/);
  assert.match(renderProgress({ ...base, status: 'stopped' }), /⏹/);
  assert.match(renderProgress({ ...base, status: 'timeout', timeoutMinutes: 30 }), /⏱.*30分/);
});
