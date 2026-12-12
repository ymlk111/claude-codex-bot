import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCommands, parseSetOptions, RESET_VALUE } from '../src/commands.js';

test('9つのコマンドを定義し、プロジェクトを選択肢にする', () => {
  const cmds = buildCommands(['my-app', '勤務表ツール']);
  assert.deepEqual(cmds.map((c) => c.name), ['claude', 'codex', 'set', 'exec', 'stop', 'projects', 'new', 'sessions', 'upload']);
  const exec = cmds[3];
  assert.equal(exec.options.find((o) => o.name === 'command').required, true);
  assert.deepEqual(exec.options.find((o) => o.name === 'project').choices.map((c) => c.value), ['my-app', '勤務表ツール']);
  const claude = cmds[0];
  const project = claude.options.find((o) => o.name === 'project');
  assert.equal(project.required, true);
  assert.deepEqual(project.choices.map((c) => c.value), ['my-app', '勤務表ツール']);
  const prompt = claude.options.find((o) => o.name === 'prompt');
  assert.equal(prompt.required, true);
});

test('選択肢は 25 件まで', () => {
  const names = Array.from({ length: 30 }, (_, i) => `p${i}`);
  const project = buildCommands(names)[1].options.find((o) => o.name === 'project');
  assert.equal(project.choices.length, 25);
});

test('モデルと工数は任意オプションで、必須オプションより後ろに並ぶ', () => {
  const [claude, codex] = buildCommands(['my-app'], {
    claude: { models: ['opus', 'sonnet'] },
    codex: { models: ['gpt-6-astra'] },
  });

  assert.deepEqual(claude.options.map((o) => o.name), ['project', 'prompt', 'model', 'effort', 'file']);
  const model = claude.options.find((o) => o.name === 'model');
  assert.equal(model.required, false);
  assert.deepEqual(model.choices.map((c) => c.value), ['opus', 'sonnet']);
  const effort = claude.options.find((o) => o.name === 'effort');
  assert.equal(effort.required, false);
  assert.deepEqual(effort.choices.map((c) => c.value), ['low', 'medium', 'high', 'xhigh', 'max']);

  assert.deepEqual(codex.options.find((o) => o.name === 'model').choices.map((c) => c.value), ['gpt-6-astra']);
});

test('モデル候補を省略するとエージェントの既定を使う', () => {
  const model = buildCommands(['my-app'])[0].options.find((o) => o.name === 'model');
  assert.ok(model.choices.length > 0);
  assert.ok(model.choices.some((c) => c.value === 'opus'));
});

test('モデル候補が空ならモデルの選択肢を出さない', () => {
  const claude = buildCommands(['my-app'], { claude: { models: [] } })[0];
  assert.equal(claude.options.find((o) => o.name === 'model'), undefined);
  assert.ok(claude.options.find((o) => o.name === 'effort'), '工数は残る');
});

test('/set は両エージェントのモデルを区別できる形で並べ、すべて任意オプション', () => {
  const set = buildCommands(['my-app'], { claude: { models: ['opus'] }, codex: { models: ['gpt-6-astra'] } })[2];
  assert.equal(set.name, 'set');
  assert.deepEqual(set.options.map((o) => o.name), ['model', 'effort', 'prompt']);
  assert.ok(set.options.every((o) => !o.required), 'すべて任意');

  const model = set.options.find((o) => o.name === 'model');
  assert.deepEqual(model.choices.map((c) => c.value), [RESET_VALUE, 'opus', 'gpt-6-astra']);
  assert.deepEqual(model.choices.map((c) => c.name), ['（既定に戻す）', 'opus（Claude）', 'gpt-6-astra（Codex）']);

  // 工数はエージェントごとに違うので、両方の和集合を出す（Codex だけ ultra が使える）
  const effort = set.options.find((o) => o.name === 'effort');
  assert.deepEqual(effort.choices.map((c) => c.value), [RESET_VALUE, 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
});

test('parseSetOptions: 指定したものだけ変え、既定に戻すと null になる', () => {
  const agent = { label: 'Claude', models: ['opus', 'sonnet'], efforts: ['low', 'high'] };

  assert.deepEqual(parseSetOptions({ model: 'sonnet' }, agent), { patch: { model: 'sonnet' } });
  assert.deepEqual(parseSetOptions({ effort: 'high' }, agent), { patch: { effort: 'high' } });
  assert.deepEqual(parseSetOptions({ model: 'opus', effort: 'low' }, agent), { patch: { model: 'opus', effort: 'low' } });
  assert.deepEqual(parseSetOptions({ model: RESET_VALUE, effort: RESET_VALUE }, agent), { patch: { model: null, effort: null } });
  assert.deepEqual(parseSetOptions({}, agent), { patch: {} }, '未指定なら何も変えない');
});

test('parseSetOptions: そのエージェントで使えない値はエラーにする', () => {
  const agent = { label: 'Claude', models: ['opus'], efforts: ['low'] };
  const byModel = parseSetOptions({ model: 'gpt-6-astra' }, agent);
  assert.match(byModel.error, /gpt-6-astra.*Claude.*opus/s);
  assert.equal(byModel.patch, undefined);
  assert.match(parseSetOptions({ effort: 'xhigh' }, agent).error, /xhigh/);
});

test('スキルを渡すと /claude に skill が付き、スレッド用の /skill が増える', () => {
  const skills = ['design-taste-frontend', 'frontend-design:frontend-design'];
  const cmds = buildCommands(['my-app'], { claude: { models: ['opus'], skills }, codex: { models: [] } });
  assert.deepEqual(cmds.map((c) => c.name), ['claude', 'codex', 'set', 'skill', 'exec', 'stop', 'projects', 'new', 'sessions', 'upload']);

  const [claude, codex, set, skill] = cmds;
  assert.deepEqual(claude.options.find((o) => o.name === 'skill').choices.map((c) => c.value), skills);
  assert.equal(claude.options.find((o) => o.name === 'skill').required, false);
  assert.equal(codex.options.find((o) => o.name === 'skill'), undefined, 'Codex には付けない');
  assert.deepEqual(set.options.map((o) => o.name), ['model', 'effort', 'prompt'], '/set はモデル・工数だけ');

  // /skill はプロジェクトを聞かない（スレッドから引き継ぐ）
  assert.deepEqual(skill.options.map((o) => o.name), ['skill', 'prompt', 'file']);
  assert.equal(skill.options.find((o) => o.name === 'skill').required, true);
  assert.equal(skill.options.find((o) => o.name === 'prompt').required, true);
  assert.deepEqual(skill.options.find((o) => o.name === 'skill').choices.map((c) => c.value), skills);
});

test('スキルが無ければ skill も /skill も出さない', () => {
  const cmds = buildCommands(['my-app'], { claude: { models: ['opus'], skills: [] } });
  assert.equal(cmds[0].options.find((o) => o.name === 'skill'), undefined);
  assert.ok(!cmds.some((c) => c.name === 'skill'));
});

test('/set の選択肢も 25 件まで', () => {
  const models = Array.from({ length: 30 }, (_, i) => `m${i}`);
  const set = buildCommands(['my-app'], { claude: { models }, codex: { models } })[2];
  assert.equal(set.options.find((o) => o.name === 'model').choices.length, 25);
});

test('モデル候補も 25 件まで', () => {
  const models = Array.from({ length: 30 }, (_, i) => `m${i}`);
  const model = buildCommands(['my-app'], { claude: { models } })[0].options.find((o) => o.name === 'model');
  assert.equal(model.choices.length, 25);
});

test('/new は名前だけ必須。エージェント・最初の指示・git は任意', () => {
  const newCmd = buildCommands(['my-app']).find((c) => c.name === 'new');
  assert.deepEqual(newCmd.options.map((o) => o.name), ['name', 'prompt', 'agent', 'git']);
  const byName = Object.fromEntries(newCmd.options.map((o) => [o.name, o]));
  assert.equal(byName.name.required, true);
  assert.equal(byName.name.max_length, 100);
  assert.equal(byName.prompt.required, false);
  assert.deepEqual(byName.agent.choices.map((c) => c.value), ['claude', 'codex']);
  assert.equal(byName.agent.required, false);
  assert.equal(byName.git.required, false);
  assert.equal(byName.git.type, 5, 'git は真偽値（Boolean = 5）');
});

test('/sessions はプロジェクトを任意で選べる', () => {
  const sessions = buildCommands(['my-app', 'other']).find((c) => c.name === 'sessions');
  const project = sessions.options.find((o) => o.name === 'project');
  assert.equal(project.required, false);
  assert.deepEqual(project.choices.map((c) => c.value), ['my-app', 'other']);
});
