import test from 'node:test';
import assert from 'node:assert/strict';
import { claude } from '../src/agents/claude.js';
import { parseFixture } from './helpers.js';

const settings = { path: 'C:\\bin\\claude.exe', model: null, oauthToken: null };

test('新規セッションの引数: stream-json・権限スキップ・プロンプトは標準入力', () => {
  const spec = claude.buildCommand({ prompt: 'こんにちは', resumeId: null, cwd: 'C:\\proj', settings });
  assert.equal(spec.command, 'C:\\bin\\claude.exe');
  assert.equal(spec.cwd, 'C:\\proj');
  assert.equal(spec.stdin, 'こんにちは');
  assert.deepEqual(spec.args.slice(0, 6), ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions']);
  assert.ok(spec.args.includes('--append-system-prompt'));
  assert.ok(!spec.args.includes('--resume'));
  assert.ok(!spec.args.includes('こんにちは'), 'プロンプトを引数に入れない');
});

test('再開時は --resume、モデル指定は --model', () => {
  const spec = claude.buildCommand({ prompt: 'つづき', resumeId: 'abc', cwd: 'C:\\proj', settings: { ...settings, model: 'sonnet' } });
  const i = spec.args.indexOf('--resume');
  assert.equal(spec.args[i + 1], 'abc');
  const m = spec.args.indexOf('--model');
  assert.equal(spec.args[m + 1], 'sonnet');
});

test('工数の指定は --effort、未指定なら付けない', () => {
  const spec = claude.buildCommand({ prompt: 'x', resumeId: null, cwd: 'C:\\proj', settings: { ...settings, effort: 'high' } });
  const i = spec.args.indexOf('--effort');
  assert.equal(spec.args[i + 1], 'high');
  const none = claude.buildCommand({ prompt: 'x', resumeId: null, cwd: 'C:\\proj', settings });
  assert.ok(!none.args.includes('--effort'));
});

test('選べるモデルと工数を公開している', () => {
  assert.ok(claude.models.includes('opus'));
  assert.ok(claude.models.includes('haiku'));
  assert.deepEqual(claude.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('長期トークンが設定されていれば子プロセスに渡す', () => {
  const spec = claude.buildCommand({ prompt: 'x', resumeId: null, cwd: 'C:\\proj', settings: { ...settings, oauthToken: 'tok' } });
  assert.equal(spec.envOptions.extra.CLAUDE_CODE_OAUTH_TOKEN, 'tok');
});

test('ツール使用・途中発言・最終回答を正規化イベントにする', () => {
  const events = parseFixture(claude.createParser({ cwd: 'C:\\proj' }), 'claude-tools.jsonl');

  assert.deepEqual(events[0], { type: 'session', id: '11111111-2222-3333-4444-555555555555' });
  const activities = events.filter((e) => e.type === 'activity').map((e) => e.text);
  assert.deepEqual(activities, [
    '📖 src\\app.js',
    '✏️ src\\app.js',
    '▶ npm test',
    '📝 D:\\other\\notes.md',
    '🔍 TODO',
    '🤖 テストを調査',
    '🔧 mcp__foo__bar',
  ]);
  const messages = events.filter((e) => e.type === 'message');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, 'ファイルを確認します。\n詳しく見ていきます。');
  const final = events.at(-1);
  assert.deepEqual(final, { type: 'final', text: '修正してテストが通りました。', isError: false });
});

test('認証エラーは isError の最終回答になる', () => {
  const events = parseFixture(claude.createParser({ cwd: 'C:\\sample' }), 'claude-auth-error.jsonl');
  const final = events.find((e) => e.type === 'final');
  assert.equal(final.isError, true);
  assert.match(final.text, /Failed to authenticate/);
});

test('結果テキストのないエラー種別は種別名を本文にする', () => {
  const parser = claude.createParser({ cwd: 'C:\\proj' });
  const events = parser.parse({ type: 'result', subtype: 'error_max_turns', is_error: true, session_id: 's' });
  const final = events.find((e) => e.type === 'final');
  assert.equal(final.isError, true);
  assert.match(final.text, /error_max_turns/);
});
