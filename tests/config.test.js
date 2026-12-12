import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, withRunOptions, ConfigError } from '../src/config.js';

const ROOT = 'C:\\bot';
const CODEX_JS = 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js';
const CLAUDE_EXE = 'C:\\Users\\me\\.local\\bin\\claude.exe';

function setup({ env = {}, projects = { 'my-app': 'C:\\my-app' }, existing = [] } = {}) {
  const files = new Set([`${ROOT}\\projects.json`, CODEX_JS, CLAUDE_EXE, 'C:\\my-app', 'C:\\', ...existing]);
  return loadConfig({
    rootDir: ROOT,
    homeDir: 'C:\\Users\\me',
    env: {
      DISCORD_TOKEN: 'tok',
      GUILD_ID: '123456789012345678',
      ALLOWED_USER_IDS: '111111111111111111, 222222222222222222',
      APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
      ...env,
    },
    exists: (p) => files.has(p),
    readFile: () => JSON.stringify(projects),
  });
}

test('正しい設定を読み込む', () => {
  const c = setup();
  assert.equal(c.discordToken, 'tok');
  assert.equal(c.guildId, '123456789012345678');
  assert.deepEqual([...c.allowedUserIds], ['111111111111111111', '222222222222222222']);
  assert.equal(c.timeoutMinutes, 30);
  assert.deepEqual(c.projects, { 'my-app': 'C:\\my-app' });
  assert.equal(c.agents.claude.path, CLAUDE_EXE);
  assert.equal(c.agents.codex.path, CODEX_JS);
  assert.equal(c.dataDir, 'C:\\bot\\data');
});

test('必須項目が欠けていればまとめてエラー', () => {
  assert.throws(
    () => setup({ env: { DISCORD_TOKEN: '', GUILD_ID: 'abc', ALLOWED_USER_IDS: '' } }),
    (err) => err instanceof ConfigError && /DISCORD_TOKEN/.test(err.message) && /GUILD_ID/.test(err.message) && /ALLOWED_USER_IDS/.test(err.message),
  );
});

test('存在しないフォルダのプロジェクトは警告して除外', () => {
  const c = setup({ projects: { 'my-app': 'C:\\my-app', ghost: 'C:\\nope' } });
  assert.deepEqual(Object.keys(c.projects), ['my-app']);
  assert.ok(c.warnings.some((w) => w.includes('ghost')));
});

test('有効なプロジェクトが無ければエラー', () => {
  assert.throws(() => setup({ projects: { ghost: 'C:\\nope' } }), ConfigError);
});

test('CLAUDE_PATH / CODEX_PATH / モデル / タイムアウトの上書き', () => {
  const c = setup({ env: { CLAUDE_PATH: 'D:\\c.exe', CODEX_PATH: 'D:\\codex.exe', CLAUDE_MODEL: 'sonnet', CODEX_MODEL: 'gpt-5', RUN_TIMEOUT_MINUTES: '10', CLAUDE_CODE_OAUTH_TOKEN: 'ot' } });
  assert.equal(c.agents.claude.path, 'D:\\c.exe');
  assert.equal(c.agents.claude.model, 'sonnet');
  assert.equal(c.agents.claude.oauthToken, 'ot');
  assert.equal(c.agents.codex.path, 'D:\\codex.exe');
  assert.equal(c.agents.codex.model, 'gpt-5');
  assert.equal(c.timeoutMinutes, 10);
});

test('工数の既定とモデル候補を .env で指定できる', () => {
  const c = setup({
    env: { CLAUDE_EFFORT: 'high', CODEX_EFFORT: 'xhigh', CLAUDE_MODELS: 'opus, sonnet ,', CODEX_MODELS: 'gpt-6-astra' },
  });
  assert.equal(c.agents.claude.effort, 'high');
  assert.deepEqual(c.agents.claude.models, ['opus', 'sonnet']);
  assert.equal(c.agents.codex.effort, 'xhigh');
  assert.deepEqual(c.agents.codex.models, ['gpt-6-astra']);
});

test('工数とモデル候補を省略したときの既定', () => {
  const c = setup();
  assert.equal(c.agents.claude.effort, null);
  assert.equal(c.agents.codex.effort, null);
  assert.ok(c.agents.claude.models.includes('opus'));
  assert.ok(c.agents.codex.models.length > 0);
});

test('コマンドで選ばれたモデル・工数が既定より優先される', () => {
  const base = { path: 'c.exe', model: 'opus', effort: 'low', oauthToken: 'ot' };
  assert.deepEqual(withRunOptions(base, { model: 'sonnet', effort: 'high' }), { ...base, model: 'sonnet', effort: 'high' });
  assert.deepEqual(withRunOptions(base, { model: null, effort: null }), base, '未選択なら既定のまま');
  assert.deepEqual(withRunOptions(base), base);
});

test('CLAUDE_SKILLS でスキルの選択肢を指定できる', () => {
  assert.deepEqual(setup({ env: { CLAUDE_SKILLS: 'design-taste-frontend, figma:figma-use' } }).agents.claude.skills, [
    'design-taste-frontend',
    'figma:figma-use',
  ]);
  assert.deepEqual(setup().agents.claude.skills, [], 'PC に入っていなければ既定の候補も出さない');
});

test('使えない工数を指定したらエラー', () => {
  assert.throws(() => setup({ env: { CLAUDE_EFFORT: 'turbo' } }), /CLAUDE_EFFORT/);
});

test('工数の使える値はエージェントごとに違う（ultra は Codex だけ）', () => {
  assert.equal(setup({ env: { CODEX_EFFORT: 'ultra' } }).agents.codex.effort, 'ultra');
  assert.throws(() => setup({ env: { CLAUDE_EFFORT: 'ultra' } }), /CLAUDE_EFFORT/);
});

test('codex が見つからなければエラー', () => {
  assert.throws(() => setup({ env: { APPDATA: 'C:\\elsewhere' } }), /CODEX_PATH/);
});

test('/new がフォルダを作る場所: 既定は Bot のフォルダと同じ階層', () => {
  const c = setup();
  assert.equal(c.projectsRoot, 'C:\\');
  assert.equal(c.projectsFile, 'C:\\bot\\projects.json');
  assert.deepEqual(c.warnings, []);
});

test('/new がフォルダを作る場所: PROJECTS_ROOT で変えられ、無ければ警告する（起動は止めない）', () => {
  const ok = setup({ env: { PROJECTS_ROOT: 'D:\\work' }, existing: ['D:\\work'] });
  assert.equal(ok.projectsRoot, 'D:\\work');
  assert.deepEqual(ok.warnings, []);

  const missing = setup({ env: { PROJECTS_ROOT: 'D:\\nope' } });
  assert.ok(missing.warnings.some((w) => w.includes('PROJECTS_ROOT') && w.includes('D:\\nope')));
});
