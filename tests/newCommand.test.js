// `/new` を、本物の createBot に偽の Discord 操作を渡して確かめる（Discord には接続しない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Events } from 'discord.js';
import { createBot } from '../src/bot.js';

const USER = '111111111111111111';
const quiet = { info() {}, warn() {}, error() {} };

function setup({ projects = {}, registerFails = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'newcmd-'));
  const projectsRoot = path.join(base, 'root');
  fs.mkdirSync(projectsRoot);
  const projectsFile = path.join(base, 'projects.json');
  fs.writeFileSync(projectsFile, `${JSON.stringify(projects, null, 2)}\n`);

  const config = {
    guildId: '123456789012345678',
    allowedUserIds: new Set([USER]),
    timeoutMinutes: 30,
    projects: { ...projects },
    projectsFile,
    projectsRoot,
    agents: { claude: { path: 'claude', models: [], skills: [] }, codex: { path: 'codex', models: [] } },
    rootDir: base,
    dataDir: path.join(base, 'data'),
  };
  const saved = {};
  const sessions = { get: (id) => saved[id] ?? null, set: async (id, patch) => void (saved[id] = { ...saved[id], ...patch }) };
  const runs = [];
  const runAgent = (p) => {
    runs.push(p);
    return {
      cancel: () => true,
      done: Promise.resolve({ status: 'success', text: 'done', exitCode: 0, durationMs: 1, stderrTail: '' }),
    };
  };

  const bot = createBot({ config, sessions, runAgent, log: quiet });
  const registered = [];
  bot.client.guilds.fetch = async () => {
    if (registerFails) throw new Error('no guild');
    return { name: 'test', commands: { set: async (cmds) => void registered.push(cmds) } };
  };
  return { base, config, bot, saved, runs, registered, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

/** 偽の操作を流し、返信を記録する */
function interact(bot, options, { channel = { isThread: () => false, threads: {} } } = {}) {
  const log = { replies: [], edits: [], threads: [], threadMessages: [] };
  const thread = { id: '999', send: async (m) => (log.threadMessages.push(m), { edit: async () => {} }) };
  const interaction = {
    isChatInputCommand: () => true,
    commandName: 'new',
    user: { id: USER, tag: 'me' },
    channel,
    replied: false,
    deferred: false,
    options: {
      getString: (n) => options[n] ?? null,
      getBoolean: (n) => options[n] ?? null,
    },
    reply: async (m) => {
      interaction.replied = true;
      log.replies.push(m);
    },
    deferReply: async () => void (interaction.deferred = true),
    editReply: async (m) => void log.edits.push(m),
    followUp: async (m) => void log.replies.push(m),
    fetchReply: async () => ({ startThread: async (o) => (log.threads.push(o), thread) }),
  };
  bot.client.emit(Events.InteractionCreate, interaction);
  return log;
}

async function until(cond) {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('待ちきれませんでした');
}

test('/new name だけ: フォルダを作って登録し、コマンドの選択肢を更新する', async () => {
  const s = setup({ projects: { old: 'C:\\old' } });
  try {
    const log = interact(s.bot, { name: 'fresh', git: false });
    await until(() => log.edits.length > 0);
    const dir = path.join(s.config.projectsRoot, 'fresh');
    assert.ok(fs.statSync(dir).isDirectory());
    assert.equal(s.config.projects.fresh, dir, '再起動なしで使える');
    assert.equal(JSON.parse(fs.readFileSync(s.config.projectsFile, 'utf8')).fresh, dir);
    assert.match(log.edits[0], /fresh/);
    assert.match(log.edits[0], /\/claude project:fresh/);
    // 新しいプロジェクトが /claude の選択肢に入っている
    const claude = s.registered[0].find((c) => c.name === 'claude');
    assert.deepEqual(claude.options.find((o) => o.name === 'project').choices.map((c) => c.value), ['old', 'fresh']);
    assert.equal(log.threads.length, 0, '指示が無ければスレッドは作らない');
  } finally {
    s.cleanup();
  }
});

test('/new prompt 付き: 作ったフォルダでスレッドを作り、エージェントを動かす', async () => {
  const s = setup();
  try {
    const log = interact(s.bot, { name: 'app', prompt: 'README を書いて', agent: 'codex', git: false });
    await until(() => s.runs.length > 0);
    const dir = path.join(s.config.projectsRoot, 'app');
    assert.equal(s.runs[0].cwd, dir);
    assert.equal(s.runs[0].prompt, 'README を書いて');
    assert.equal(s.runs[0].agent.name, 'codex');
    assert.equal(s.runs[0].resumeId, null);
    assert.equal(log.threads.length, 1);
    assert.deepEqual(
      { agent: s.saved['999'].agent, project: s.saved['999'].project, ownerId: s.saved['999'].ownerId },
      { agent: 'codex', project: 'app', ownerId: USER },
    );
  } finally {
    s.cleanup();
  }
});

test('/new prompt 付きをスレッドの中で打つと、何も作らずに断る', async () => {
  const s = setup();
  try {
    const log = interact(s.bot, { name: 'nope', prompt: 'x' }, { channel: { isThread: () => true } });
    await until(() => log.replies.length > 0);
    assert.match(log.replies[0].content, /テキストチャンネル/);
    assert.equal(fs.readdirSync(s.config.projectsRoot).length, 0);
  } finally {
    s.cleanup();
  }
});

test('/new 失敗: 理由を返し、登録もしない', async () => {
  const s = setup();
  try {
    fs.mkdirSync(path.join(s.config.projectsRoot, 'taken'));
    const log = interact(s.bot, { name: 'taken', git: false });
    await until(() => log.edits.length > 0);
    assert.match(log.edits[0], /❌/);
    assert.match(log.edits[0], /すでにあります/);
    assert.equal(s.config.projects.taken, undefined);
    assert.equal(s.registered.length, 0);
  } finally {
    s.cleanup();
  }
});

test('/new を同時に 2 回打っても、同じ名前は 1 つしか作られない', async () => {
  const s = setup();
  try {
    const a = interact(s.bot, { name: 'twin', git: false });
    const b = interact(s.bot, { name: 'twin', git: false });
    await until(() => a.edits.length > 0 && b.edits.length > 0);
    const results = [a.edits[0], b.edits[0]];
    assert.equal(results.filter((m) => m.startsWith('📁')).length, 1);
    assert.equal(results.filter((m) => m.startsWith('❌')).length, 1);
  } finally {
    s.cleanup();
  }
});

test('/new を別の名前で同時に打っても、projects.json の追記を取りこぼさない（git init の待ちの間に重ならない）', async () => {
  const s = setup();
  try {
    const a = interact(s.bot, { name: 'one' });
    const b = interact(s.bot, { name: 'two' });
    await until(() => a.edits.length > 0 && b.edits.length > 0);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(s.config.projectsFile, 'utf8'))).sort(), ['one', 'two']);
  } finally {
    s.cleanup();
  }
});

test('/new: コマンドを登録し直せなくても、プロジェクトは作って知らせる', async () => {
  const s = setup({ registerFails: true });
  try {
    const log = interact(s.bot, { name: 'later', git: false });
    await until(() => log.edits.length > 0);
    assert.match(log.edits[0], /📁/);
    assert.match(log.edits[0], /起動し直す/);
    assert.ok(s.config.projects.later);
  } finally {
    s.cleanup();
  }
});
