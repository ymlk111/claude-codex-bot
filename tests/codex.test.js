import test from 'node:test';
import assert from 'node:assert/strict';
import { codex, unwrapShell } from '../src/agents/codex.js';
import { parseFixture } from './helpers.js';

const jsSettings = { path: 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js', model: null };

test('新規セッション: node で codex.js を起動し、全自動・JSON出力・標準入力', () => {
  const spec = codex.buildCommand({ prompt: '直して', resumeId: null, cwd: 'C:\\proj', settings: jsSettings });
  assert.equal(spec.command, process.execPath);
  assert.equal(spec.args[0], jsSettings.path);
  assert.deepEqual(spec.args.slice(1), ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-']);
  assert.equal(spec.cwd, 'C:\\proj');
  assert.match(spec.stdin, /直して$/);
  assert.match(spec.stdin, /Discord/, '初回は運用上の注意を前置きする');
  assert.ok(spec.envOptions.drop.includes('CLAUDE_CODE_OAUTH_TOKEN'));
});

test('再開: exec resume <id> -、前置きなし、モデル指定', () => {
  const spec = codex.buildCommand({ prompt: 'つづき', resumeId: 'tid-1', cwd: 'C:\\proj', settings: { ...jsSettings, model: 'gpt-5' } });
  assert.deepEqual(spec.args.slice(1), ['exec', 'resume', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-m', 'gpt-5', 'tid-1', '-']);
  assert.equal(spec.stdin, 'つづき');
});

test('工数の指定は -c model_reasoning_effort、未指定なら付けない', () => {
  const spec = codex.buildCommand({ prompt: 'x', resumeId: null, cwd: 'C:\\proj', settings: { ...jsSettings, effort: 'xhigh' } });
  const i = spec.args.indexOf('-c');
  assert.equal(spec.args[i + 1], 'model_reasoning_effort="xhigh"');
  const none = codex.buildCommand({ prompt: 'x', resumeId: null, cwd: 'C:\\proj', settings: jsSettings });
  assert.ok(!none.args.includes('-c'));
});

test('選べるモデルと工数を公開している', () => {
  assert.ok(codex.models.includes('gpt-6.2-astra'));
  assert.deepEqual(codex.efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
});

test('codex.exe を直接指定した場合はそのまま起動する', () => {
  const spec = codex.buildCommand({ prompt: 'x', resumeId: null, cwd: 'C:\\proj', settings: { path: 'C:\\bin\\codex.exe', model: null } });
  assert.equal(spec.command, 'C:\\bin\\codex.exe');
  assert.equal(spec.args[0], 'exec');
});

test('実機の出力を正規化イベントにする', () => {
  const events = parseFixture(codex.createParser({ cwd: 'C:\\sample' }), 'codex-basic.jsonl');
  assert.deepEqual(events[0], { type: 'session', id: '01a1b966-595f-7be0-b6ad-8a935d305959' });
  assert.ok(!events.some((e) => /Skill descriptions/.test(e.text ?? '')), '毎回出る Skill の注意書きは表示しない');
  const activities = events.filter((e) => e.type === 'activity').map((e) => e.text);
  assert.deepEqual(activities, ['▶ Get-Content -LiteralPath hello.txt']);
  const final = events.at(-1);
  assert.deepEqual(final, { type: 'final', text: 'The secret word is banana.', isError: false });
});

test('ファイル変更・失敗コマンド・turn.failed', () => {
  const parser = codex.createParser({ cwd: 'C:\\proj' });
  const ev = [
    ...parser.parse({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'C:\\proj\\a.js', kind: 'update' }, { path: 'C:\\proj\\b.js', kind: 'add' }, { path: 'C:\\proj\\c.js', kind: 'delete' }] } }),
    ...parser.parse({ type: 'item.completed', item: { type: 'command_execution', command: 'bash -lc \'npm test\'', exit_code: 1, status: 'failed' } }),
    ...parser.parse({ type: 'turn.failed', error: { message: 'stream disconnected' } }),
  ];
  assert.deepEqual(ev.slice(0, 4).map((e) => e.text), ['✏️ a.js', '📝 b.js', '🗑️ c.js', '⚠️ 終了コード 1: npm test']);
  assert.deepEqual(ev.at(-1), { type: 'final', text: 'stream disconnected', isError: true });
});

test('Skill の注意書きは消し、ほかの警告は残す', () => {
  const parser = codex.createParser({ cwd: 'C:\\proj' });
  const skill = 'Skill descriptions were shortened to fit the skills context budget.';
  assert.deepEqual(parser.parse({ type: 'item.completed', item: { type: 'error', message: skill } }), []);
  assert.deepEqual(parser.parse({ type: 'error', message: skill }), []);
  assert.deepEqual(parser.parse({ type: 'item.completed', item: { type: 'error', message: 'model overloaded' } }), [{ type: 'warning', text: 'model overloaded' }]);
  assert.deepEqual(parser.parse({ type: 'error', message: 'Reconnecting... 1/5' }), [{ type: 'warning', text: 'Reconnecting... 1/5' }]);
});

test('シェルの包みを外してコマンド本体だけにする', () => {
  assert.equal(unwrapShell('"C:\\\\WINDOWS\\\\powershell.exe" -Command \'Get-ChildItem\''), 'Get-ChildItem');
  assert.equal(unwrapShell("bash -lc 'ls -la'"), 'ls -la');
  assert.equal(unwrapShell("powershell.exe -Command 'echo ''hi'''"), "echo 'hi'");
  assert.equal(unwrapShell('npm test'), 'npm test');
});
