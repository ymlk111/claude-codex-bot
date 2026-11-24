import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChildEnv } from '../src/env.js';

test('Bot の秘密情報は子プロセスに渡さない', () => {
  const env = buildChildEnv({ PATH: 'p', DISCORD_TOKEN: 'secret', GUILD_ID: '1', ALLOWED_USER_IDS: '2', USERPROFILE: 'u' });
  assert.deepEqual(env, { PATH: 'p', USERPROFILE: 'u' });
});

test('Claude Code セッション内から起動されたときは親セッション用の変数を除く', () => {
  const env = buildChildEnv({
    PATH: 'p',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
    CLAUDE_CODE_SESSION_ID: 'x',
    CLAUDE_AGENT_SDK_VERSION: '1',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1234',
    CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe',
    CLAUDE_CODE_USE_BEDROCK: '1',
  });
  assert.deepEqual(env, { PATH: 'p', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe', CLAUDE_CODE_USE_BEDROCK: '1' });
});

test('通常起動ではユーザー設定の ANTHROPIC_BASE_URL を残す', () => {
  const env = buildChildEnv({ PATH: 'p', ANTHROPIC_BASE_URL: 'https://proxy' });
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://proxy');
});

test('extra で追加、drop で除外', () => {
  const env = buildChildEnv({ PATH: 'p', CLAUDE_CODE_OAUTH_TOKEN: 't' }, { drop: ['CLAUDE_CODE_OAUTH_TOKEN'], extra: { FOO: 'bar', EMPTY: null } });
  assert.deepEqual(env, { PATH: 'p', FOO: 'bar' });
});
