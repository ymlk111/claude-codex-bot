import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { formatResult, runCommand } from '../src/exec.js';

const onWindows = process.platform === 'win32';

test('コマンドの標準出力と終了コードを返す', async () => {
  const r = await runCommand(onWindows ? 'Write-Output "こんにちは"' : 'echo こんにちは');
  assert.equal(r.code, 0);
  assert.match(r.stdout, /こんにちは/);
  assert.equal(r.timedOut, false);
  assert.equal(r.spawnError, null);
  assert.ok(r.durationMs >= 0);
});

test('失敗したコマンドは終了コードが 0 以外になる', async () => {
  const r = await runCommand(onWindows ? 'exit 3' : 'exit 3');
  assert.equal(r.code, 3);
});

test('指定した場所で実行する', async () => {
  const dir = os.tmpdir();
  const r = await runCommand(onWindows ? 'Get-Location | Select-Object -ExpandProperty Path' : 'pwd', { cwd: dir });
  assert.equal(r.code, 0);
  assert.ok(r.stdout.trim().length > 0);
});

test('Bot の秘密情報は子プロセスに渡さない', async () => {
  const baseEnv = { ...process.env, DISCORD_TOKEN: 'ひみつ', MY_OK: 'みえる' };
  const r = await runCommand(onWindows ? 'Write-Output "$env:DISCORD_TOKEN|$env:MY_OK"' : 'echo "$DISCORD_TOKEN|$MY_OK"', { baseEnv });
  assert.ok(!r.stdout.includes('ひみつ'), 'トークンは渡らない');
  assert.match(r.stdout, /みえる/, 'ほかの変数は渡る');
});

test('時間を超えたら中断する', async () => {
  const r = await runCommand(onWindows ? 'Start-Sleep -Seconds 30' : 'sleep 30', { timeoutMs: 700 });
  assert.equal(r.timedOut, true);
  assert.ok(r.durationMs < 20_000);
});

test('formatResult: 成功・失敗・タイムアウトで見出しが変わる', () => {
  const base = { code: 0, stdout: 'ok', stderr: '', timedOut: false, spawnError: null, durationMs: 1200 };
  const ok = formatResult('ls', base);
  assert.match(ok, /^`\$ ls`/);
  assert.match(ok, /✅ 終了コード 0（1\.2秒）/);
  assert.match(ok, /```\nok\n```/);

  assert.match(formatResult('ls', base, { label: 'my-app' }), /^`\$ ls` · `my-app`/, '実行した場所を1行目に出す');
  assert.match(formatResult('ls', { ...base, code: 1 }), /❌ 終了コード 1/);
  assert.match(formatResult('ls', { ...base, timedOut: true }), /⏱ .*中断/);
  assert.match(formatResult('ls', { ...base, spawnError: '見つからない' }), /起動できませんでした: 見つからない/);
});

test('formatResult: 出力なし・stderr・コードブロック壊しへの対処', () => {
  const base = { code: 0, stdout: '', stderr: '', timedOut: false, spawnError: null, durationMs: 100 };
  assert.match(formatResult('x', base), /出力はありませんでした/);
  assert.match(formatResult('x', { ...base, stderr: '警告' }), /\*\*stderr\*\*/);
  assert.match(formatResult('x', { ...base, stdout: 'a ``` b' }), /a '''/, '``` を無害化する');
});
