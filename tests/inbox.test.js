// /upload の受け取り箱。見張り（src/inbox.js）と、Bot からの使い方を確かめる（Discord と Cloudflare には接続しない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Events } from 'discord.js';
import { createInboxWatcher, GRACE_MS } from '../src/inbox.js';
import { createBot } from '../src/bot.js';

const quiet = { info() {}, warn() {}, error() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-'));

/** Cloudflare の代わり。uploads に入れたものが届いた扱いになる */
function fakeLinks() {
  const store = new Map(); // key -> Buffer
  const calls = { download: [], remove: [] };
  return {
    store,
    calls,
    arrive: (id, name, bytes) => store.set(`in/${id}/${name}`, Buffer.from(bytes)),
    createInbox: async () => ({ id: '0123456789abcdef', url: 'https://send.example/u/0123456789abcdef?exp=1&sig=s', expiresAt: Math.floor(Date.now() / 1000) + 3600 }),
    listInbox: async (id) =>
      [...store].filter(([k]) => k.startsWith(`in/${id}/`)).map(([key, b]) => ({ key, name: key.split('/').pop(), size: b.length, uploaded: '' })),
    download: async (key, dest) => {
      calls.download.push(key);
      fs.writeFileSync(dest, store.get(key));
    },
    remove: async (key) => {
      calls.remove.push(key);
      store.delete(key);
    },
  };
}

async function until(cond) {
  for (let i = 0; i < 300; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('待ちきれませんでした');
}

test('見張り: 届いたものを PC に取り出し、Cloudflare から消して知らせる。同じ名前は上書きしない', async () => {
  const dir = tmp();
  const links = fakeLinks();
  const received = [];
  const w = createInboxWatcher({ links, stateFile: path.join(dir, 'inbox.json'), log: quiet, sleep: () => new Promise((r) => setTimeout(r, 1)), onReceived: async (_w, f) => void received.push(f) });
  const watch = { id: 'aaaaaaaaaaaaaaaa', expiresAt: Math.floor(Date.now() / 1000) + 3600, channelId: 'c1', dir: path.join(dir, 'up') };
  fs.mkdirSync(watch.dir);
  fs.writeFileSync(path.join(watch.dir, 'movie.mp4'), 'already here');
  void w.start(watch);
  try {
    links.arrive(watch.id, 'movie.mp4', 'new movie');
    await until(() => received.length === 1);
    assert.equal(received[0].path, path.join(watch.dir, 'movie-1.mp4'), '既にある名前は番号を足す');
    assert.equal(fs.readFileSync(received[0].path, 'utf8'), 'new movie');
    assert.equal(fs.readFileSync(path.join(watch.dir, 'movie.mp4'), 'utf8'), 'already here');
    assert.deepEqual(links.calls.remove, [`in/${watch.id}/movie.mp4`]);
    assert.equal(links.store.size, 0);
    // 開いている箱は保存されている（起動し直しても続けるため。保存は非同期なので書き終わるのを待つ）
    await until(() => fs.existsSync(path.join(dir, 'inbox.json')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'inbox.json'), 'utf8')).map((x) => x.id), [watch.id]);
  } finally {
    w.stopAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('見張り: 取り出しに 3 回続けて失敗したら諦めて知らせる（それまでは毎回やり直す）', async () => {
  const dir = tmp();
  const links = fakeLinks();
  let tries = 0;
  links.download = async () => {
    tries += 1;
    throw new Error('disk full');
  };
  const failed = [];
  const w = createInboxWatcher({ links, stateFile: path.join(dir, 'inbox.json'), log: quiet, sleep: () => new Promise((r) => setTimeout(r, 1)), onReceived: async () => {}, onFailed: async (_w, name, reason) => void failed.push([name, reason]) });
  const watch = { id: 'bbbbbbbbbbbbbbbb', expiresAt: Math.floor(Date.now() / 1000) + 3600, channelId: 'c1', dir: path.join(dir, 'up') };
  void w.start(watch);
  try {
    links.arrive(watch.id, 'x.mp4', 'x');
    await until(() => failed.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(tries, 3, '諦めたあとは取りに行かない');
    assert.deepEqual(failed, [['x.mp4', 'disk full']]);
    assert.equal(links.store.size, 1, '取り出せなかったものは消さない');
  } finally {
    w.stopAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('見張り: 期限（＋猶予）を過ぎたら終わり、保存からも外す', async () => {
  const dir = tmp();
  let now = 1_000_000_000_000;
  const w = createInboxWatcher({ links: fakeLinks(), stateFile: path.join(dir, 'inbox.json'), log: quiet, now: () => now, sleep: async () => void (now += 60_000), onReceived: async () => {} });
  try {
    await w.start({ id: 'cccccccccccccccc', expiresAt: now / 1000 + 600, channelId: 'c', dir });
    assert.ok(now >= 1_000_000_000_000 + 600_000 + GRACE_MS);
    assert.equal(w.size(), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'inbox.json'), 'utf8')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('見張り: 起動し直したら、期限内の箱だけ続ける', async () => {
  const dir = tmp();
  const stateFile = path.join(dir, 'inbox.json');
  const nowSec = Math.floor(Date.now() / 1000);
  fs.writeFileSync(stateFile, JSON.stringify([
    { id: 'dddddddddddddddd', expiresAt: nowSec + 600, channelId: 'c', dir },
    { id: 'eeeeeeeeeeeeeeee', expiresAt: nowSec - 3600, channelId: 'c', dir },
  ]));
  const links = fakeLinks();
  const received = [];
  const w = createInboxWatcher({ links, stateFile, log: quiet, sleep: () => new Promise((r) => setTimeout(r, 1)), onReceived: async (_w, f) => void received.push(f) });
  try {
    assert.equal(await w.resume(), 1);
    links.arrive('dddddddddddddddd', 'late.jpg', 'j');
    await until(() => received.length === 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).map((x) => x.id), ['dddddddddddddddd']);
  } finally {
    w.stopAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Bot の /upload ----

function setupBot({ links }) {
  const base = tmp();
  const saved = { T1: { agent: 'claude', project: 'proj', sessionId: 'sess', ownerId: 'u' } };
  const config = {
    guildId: '1',
    allowedUserIds: new Set(['111111111111111111']),
    timeoutMinutes: 30,
    projects: { proj: base },
    agents: { claude: { path: 'claude', models: [], skills: [] }, codex: { path: 'codex', models: [] } },
    rootDir: base,
    dataDir: path.join(base, 'data'),
  };
  const sessions = { get: (id) => saved[id] ?? null, set: async (id, patch) => void (saved[id] = { ...saved[id], ...patch }) };
  const runs = [];
  const runAgent = (p) => (runs.push(p), { cancel: () => true, done: Promise.resolve({ status: 'success', text: 'ok', exitCode: 0, durationMs: 1, stderrTail: '' }) });
  const bot = createBot({ config, sessions, runAgent, log: quiet, links, inboxOptions: { sleep: () => new Promise((r) => setTimeout(r, 1)) } });
  const channelPosts = [];
  const threadChannel = { id: 'T1', isThread: () => true, send: async (m) => (channelPosts.push(typeof m === 'string' ? m : m.content), { edit: async () => {} }) };
  bot.client.channels.fetch = async () => threadChannel;
  const emit = (i) => bot.client.emit(i.commandName ? Events.InteractionCreate : Events.MessageCreate, i);
  return { base, config, saved, runs, bot, channelPosts, threadChannel, emit, cleanup: () => (bot.stopAll(), fs.rmSync(base, { recursive: true, force: true })) };
}

test('/upload: 本人にだけリンクを返し、届いたら PC に保存してスレッドに知らせ、次の指示でエージェントに場所を伝える', async () => {
  const links = fakeLinks();
  const s = setupBot({ links });
  try {
    const replies = [];
    s.emit({
      isChatInputCommand: () => true,
      commandName: 'upload',
      user: { id: '111111111111111111', tag: 'me' },
      channelId: 'T1',
      channel: s.threadChannel,
      reply: async (m) => void replies.push(m),
    });
    await until(() => replies.length === 1);
    assert.equal(replies[0].flags, 64, '本人にだけ見える（Ephemeral）');
    assert.match(replies[0].content, /https:\/\/send\.example\/u\/0123456789abcdef/);
    assert.match(replies[0].content, /2GB/);

    links.arrive('0123456789abcdef', 'trip.mp4', 'video-bytes');
    await until(() => s.channelPosts.some((p) => p.includes('📥')));
    const savedPath = path.join(s.config.dataDir, 'uploads', 'T1', 'trip.mp4');
    assert.equal(fs.readFileSync(savedPath, 'utf8'), 'video-bytes');
    assert.ok(s.channelPosts.find((p) => p.includes('📥')).includes(savedPath));
    const log = fs.readFileSync(path.join(s.config.dataDir, 'received-files.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((e) => [e.name, e.path, e.via]), [['trip.mp4', savedPath, 'upload-link']]);

    // スレッドでの次の指示に、場所が書き添えられる（一度だけ）
    s.emit({ author: { id: '111111111111111111', bot: false }, channel: s.threadChannel, content: 'この動画を短くして', attachments: new Map(), reply: async () => {} });
    await until(() => s.runs.length === 1);
    assert.match(s.runs[0].prompt, /この動画を短くして/);
    assert.ok(s.runs[0].prompt.includes(savedPath));
    assert.deepEqual(s.saved.T1.pendingFiles, []);
  } finally {
    s.cleanup();
  }
});

test('/upload: リンクが未設定なら、その旨を本人にだけ返す', async () => {
  const s = setupBot({ links: null });
  try {
    const replies = [];
    s.emit({ isChatInputCommand: () => true, commandName: 'upload', user: { id: '111111111111111111', tag: 'me' }, channelId: 'T1', channel: s.threadChannel, reply: async (m) => void replies.push(m) });
    await until(() => replies.length === 1);
    assert.match(replies[0].content, /未設定/);
    assert.equal(replies[0].flags, 64);
  } finally {
    s.cleanup();
  }
});
