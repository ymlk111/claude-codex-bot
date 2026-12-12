// セッション一覧まわりを、本物の createBot で確かめる（Discord には接続しない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Events, ThreadAutoArchiveDuration } from 'discord.js';
import { createBot } from '../src/bot.js';

const USER = '111111111111111111';
const quiet = { info() {}, warn() {}, error() {} };

function setup({ answer = '終わりました。', data = {}, channels = {} } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'botdash-'));
  const config = {
    guildId: 'G',
    allowedUserIds: new Set([USER]),
    timeoutMinutes: 30,
    projects: { proj: base },
    agents: { claude: { path: 'claude', models: [], skills: [] }, codex: { path: 'codex', models: [] } },
    rootDir: base,
    dataDir: path.join(base, 'data'),
  };
  const sessions = {
    data,
    get: (id) => data[id] ?? null,
    set: async (id, patch) => void (data[id] = { ...data[id], ...patch, updatedAt: new Date().toISOString() }),
  };
  const runAgent = () => ({ cancel: () => true, done: Promise.resolve({ status: 'success', text: answer, exitCode: 0, durationMs: 1, stderrTail: '' }) });
  const bot = createBot({ config, sessions, runAgent, log: quiet });

  // #ai チャンネル（一覧を置く先）
  const dashboard = { posts: [], edits: [] };
  const aiChannel = {
    id: 'AI',
    send: async (p) => {
      dashboard.posts.push(p);
      return { id: `dash${dashboard.posts.length}`, pin: async () => Promise.reject(new Error('Missing Permissions')), edit: async (e) => void dashboard.edits.push(e) };
    },
    messages: { fetch: async () => Promise.reject(new Error('Unknown Message')) },
  };
  bot.client.channels.fetch = async (id) => {
    if (id === 'AI') return aiChannel;
    if (channels[id]) return channels[id];
    const err = new Error('Unknown Channel');
    err.code = 10003;
    throw err;
  };
  bot.client.guilds.fetch = async () => ({ name: 'g', commands: { set: async () => {} } });

  const threadOpts = [];
  const thread = { id: 'T1', parentId: 'AI', send: async () => ({ edit: async () => {} }) };
  const startClaude = (prompt) =>
    bot.client.emit(Events.InteractionCreate, {
      isChatInputCommand: () => true,
      commandName: 'claude',
      user: { id: USER, tag: 'me' },
      channel: { isThread: () => false, threads: {} },
      options: { getString: (n) => ({ project: 'proj', prompt })[n] ?? null, getAttachment: () => null },
      reply: async () => {},
      fetchReply: async () => ({ channelId: 'AI', startThread: async (o) => (threadOpts.push(o), thread) }),
    });
  return { base, data, bot, dashboard, threadOpts, startClaude, cleanup: () => (bot.stopAll(), fs.rmSync(base, { recursive: true, force: true })) };
}

async function until(cond, ms = 4000) {
  for (let i = 0; i < ms / 10; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('待ちきれませんでした');
}

const lastDescription = (d) => (d.edits.at(-1) ?? d.posts.at(-1))?.embeds?.[0]?.data?.description ?? '';

test('スレッドは 1 週間でアーカイブ。タイトル・親チャンネル・状態を記録し、#ai の一覧に出る', async () => {
  const s = setup();
  try {
    s.startClaude('READMEを書いて');
    await until(() => s.data.T1?.status === 'done');
    assert.equal(s.threadOpts[0].autoArchiveDuration, ThreadAutoArchiveDuration.OneWeek);
    assert.equal(s.data.T1.title, 'READMEを書いて');
    assert.equal(s.data.T1.channelId, 'AI');
    assert.ok(s.data.T1.lastActivityAt);

    await until(() => lastDescription(s.dashboard).includes('✅'), 5000);
    const d = lastDescription(s.dashboard);
    assert.match(d, /■ proj/);
    assert.match(d, /✅ \[READMEを書いて\]\(https:\/\/discord\.com\/channels\/G\/T1\) — 完了/);
  } finally {
    s.cleanup();
  }
});

test('回答が質問で終わったら「確認待ち」になる', async () => {
  const s = setup({ answer: '作りました。\n\nコミットしてよいですか？' });
  try {
    s.startClaude('作って');
    await until(() => s.data.T1?.status === 'question');
  } finally {
    s.cleanup();
  }
});

test('起動時: 前からあるスレッドの親チャンネルとタイトルを埋め、消えたスレッドは外し、一覧を作る', async () => {
  const data = {
    OLD: { agent: 'claude', project: 'my-site', sessionId: 's', updatedAt: '2026-11-28T14:23:11.972Z' },
    GONE: { agent: 'claude', project: 'x', sessionId: 's', updatedAt: '2026-11-01T00:00:00Z' },
  };
  const s = setup({ data, channels: { OLD: { id: 'OLD', parentId: 'AI', name: 'Claude・my-site: 現在の状況を教えて' } } });
  try {
    s.bot.client.emit(Events.ClientReady, { user: { tag: 'bot', id: '1' } });
    await until(() => s.dashboard.posts.length === 1);
    assert.deepEqual(
      { channelId: data.OLD.channelId, title: data.OLD.title, status: data.OLD.status, lastActivityAt: data.OLD.lastActivityAt },
      { channelId: 'AI', title: '現在の状況を教えて', status: 'done', lastActivityAt: '2026-11-28T14:23:11.972Z' },
    );
    assert.equal(data.GONE.missing, true);
    const d = lastDescription(s.dashboard);
    assert.match(d, /■ my-site/);
    assert.ok(!d.includes('■ x'));
  } finally {
    s.cleanup();
  }
});

test('/sessions は本人にだけ、プロジェクトで絞って返す', async () => {
  const data = {
    A: { project: 'proj', title: 'aの作業', status: 'running', channelId: 'AI', lastActivityAt: '2026-12-12T00:00:00Z' },
    B: { project: 'other', title: 'bの作業', status: 'done', channelId: 'AI', lastActivityAt: '2026-12-11T00:00:00Z' },
  };
  const s = setup({ data });
  try {
    const replies = [];
    s.bot.client.emit(Events.InteractionCreate, {
      isChatInputCommand: () => true,
      commandName: 'sessions',
      user: { id: USER, tag: 'me' },
      options: { getString: (n) => (n === 'project' ? 'proj' : null) },
      reply: async (m) => void replies.push(m),
    });
    await until(() => replies.length === 1);
    assert.equal(replies[0].flags, 64);
    const d = replies[0].embeds[0].data.description;
    assert.match(d, /aの作業/);
    assert.ok(!d.includes('bの作業'));
    assert.match(replies[0].embeds[0].data.title, /proj/);
  } finally {
    s.cleanup();
  }
});
