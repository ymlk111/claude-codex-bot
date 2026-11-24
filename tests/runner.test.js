import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { runAgent } from '../src/runner.js';
import { fixturesDir } from './helpers.js';

const FAKE = path.join(fixturesDir, 'fake-agent.js');

const fakeAgent = {
  name: 'fake',
  label: 'Fake',
  buildCommand: ({ prompt, cwd, settings }) => ({
    command: settings.command ?? process.execPath,
    args: [FAKE, settings.mode],
    cwd,
    stdin: prompt,
    envOptions: { extra: { FAKE_EXTRA: 'yes' } },
  }),
  createParser: () => ({
    parse: (o) => {
      if (o.t === 'session') return [{ type: 'session', id: o.id }];
      if (o.t === 'activity') return [{ type: 'activity', text: o.text }];
      if (o.t === 'final') return [{ type: 'final', text: o.text, isError: false }];
      return [];
    },
  }),
};

const run = (mode, extra = {}) =>
  runAgent({ agent: fakeAgent, prompt: '日本語のテスト🍌', cwd: os.tmpdir(), resumeId: null, settings: { mode }, ...extra });

test('成功: 標準入力の日本語が往復し、セッションIDと最終回答を返す', async () => {
  const events = [];
  const r = await run('echo', { onEvent: (e) => events.push(e) }).done;
  assert.equal(r.status, 'success');
  assert.equal(r.text, '受信: 日本語のテスト🍌');
  assert.equal(r.sessionId, 'sess-1');
  assert.equal(r.exitCode, 0);
  assert.deepEqual(events.map((e) => e.type), ['session', 'activity', 'final']);
});

test('失敗: 終了コードと stderr の末尾を返す', async () => {
  const r = await run('fail').done;
  assert.equal(r.status, 'error');
  assert.equal(r.exitCode, 1);
  assert.equal(r.sessionId, 'sess-f');
  assert.match(r.stderrTail, /boom: 認証エラー/);
});

test('最終回答なしで終わったらエラー扱い', async () => {
  const r = await run('silent').done;
  assert.equal(r.status, 'error');
});

test('Bot の秘密情報は渡さず、追加の環境変数は渡す', async () => {
  process.env.DISCORD_TOKEN = 'should-not-leak';
  try {
    const r = await run('env').done;
    assert.deepEqual(JSON.parse(r.text), { discord: null, extra: 'yes' });
  } finally {
    delete process.env.DISCORD_TOKEN;
  }
});

test('タイムアウトで止まる', async () => {
  const started = Date.now();
  const r = await run('hang', { timeoutMs: 500 }).done;
  assert.equal(r.status, 'timeout');
  assert.equal(r.sessionId, 'sess-h');
  assert.ok(Date.now() - started < 10_000);
});

test('中断: 孫プロセスごと止まる', async () => {
  let handle;
  const sessionSeen = new Promise((resolve) => {
    handle = run('child-hang', { onEvent: (e) => e.type === 'session' && resolve() });
  });
  await sessionSeen;
  assert.equal(handle.cancel('stopped'), true);
  assert.equal(handle.cancel('stopped'), false, '2回目は何もしない');
  const r = await handle.done;
  assert.equal(r.status, 'stopped');
});

test('実行ファイルが無ければ起動エラー', async () => {
  const r = await run('echo', { settings: { mode: 'echo', command: 'C:\\no\\such\\agent.exe' } }).done;
  assert.equal(r.status, 'error');
  assert.ok(r.spawnError);
});
