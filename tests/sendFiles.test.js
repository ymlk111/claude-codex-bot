// エージェントが _send に置いたファイルの送り方を、本物の createBot で確かめる（Discord と Cloudflare には接続しない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Events } from 'discord.js';
import { createBot } from '../src/bot.js';

const USER = '111111111111111111';
const quiet = { info() {}, warn() {}, error() {} };

function setup({ links, files }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sendfiles-'));
  const project = path.join(base, 'proj');
  fs.mkdirSync(project);
  const config = {
    guildId: '1',
    allowedUserIds: new Set([USER]),
    timeoutMinutes: 30,
    projects: { proj: project },
    projectsFile: path.join(base, 'projects.json'),
    projectsRoot: base,
    agents: { claude: { path: 'claude', models: [], skills: [] }, codex: { path: 'codex', models: [] } },
    rootDir: base,
    dataDir: path.join(base, 'data'),
  };
  const sessions = { get: () => null, set: async () => {} };
  // エージェントの代わりに、_send にファイルを置いて終わる
  const runAgent = ({ cwd }) => {
    fs.mkdirSync(path.join(cwd, '_send'), { recursive: true });
    for (const [name, size] of Object.entries(files)) fs.writeFileSync(path.join(cwd, '_send', name), Buffer.alloc(size, 1));
    return { cancel: () => true, done: Promise.resolve({ status: 'success', text: 'ok', exitCode: 0, durationMs: 1, stderrTail: '' }) };
  };
  const bot = createBot({ config, sessions, runAgent, log: quiet, links });

  const posted = [];
  const thread = {
    id: '999',
    send: async (m) => {
      const entry = { content: typeof m === 'string' ? m : m.content, files: m.files ?? [], edits: [] };
      posted.push(entry);
      return { edit: async (c) => void entry.edits.push(c) };
    },
  };
  const interaction = {
    isChatInputCommand: () => true,
    commandName: 'claude',
    user: { id: USER, tag: 'me' },
    channel: { isThread: () => false, threads: {} },
    options: { getString: (n) => ({ project: 'proj', prompt: 'make files' })[n] ?? null, getAttachment: () => null },
    reply: async () => {},
    fetchReply: async () => ({ startThread: async () => thread }),
  };
  bot.client.emit(Events.InteractionCreate, interaction);
  const finalOf = (entry) => entry.edits.at(-1) ?? entry.content;
  return {
    project,
    posted,
    finalOf,
    sentLog: () =>
      fs.existsSync(path.join(config.dataDir, 'sent-files.jsonl'))
        ? fs.readFileSync(path.join(config.dataDir, 'sent-files.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
        : [],
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

async function until(cond) {
  for (let i = 0; i < 300; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('待ちきれませんでした');
}

const MB = 1024 * 1024;

test('10MB 以下は添付、超えたものはリンク。どちらも PC に残し、場所を記録する', async () => {
  const uploads = [];
  const links = {
    upload: async (file, { onProgress }) => {
      uploads.push({ name: file.name, size: file.size, exists: fs.existsSync(file.path) });
      onProgress(file.size);
      return { url: 'https://send.example/f/abc/movie.mp4?exp=1&sig=x', expiresAt: 1_900_000_000, key: 'abc/movie.mp4' };
    },
  };
  const s = setup({ links, files: { 'note.txt': 100, 'movie.mp4': 11 * MB } });
  try {
    await until(() => s.sentLog().length === 2);
    assert.deepEqual(uploads, [{ name: 'movie.mp4', size: 11 * MB, exists: true }]);

    const attach = s.posted.find((p) => p.files.length);
    assert.deepEqual(attach.files.map((f) => f.name), ['note.txt']);
    assert.match(attach.content, /PC にも残しています/);

    const link = s.posted.find((p) => /🔗/.test(s.finalOf(p)));
    const text = s.finalOf(link);
    assert.match(text, /\[movie\.mp4\]\(https:\/\/send\.example\/f\/abc\/movie\.mp4\?exp=1&sig=x\)/);
    assert.match(text, /<t:1900000000:t> まで有効/);
    const sentDir = path.join(s.project, '_send', '_sent');
    assert.ok(text.includes(path.join(sentDir, 'movie.mp4')), 'PC の場所を出す');

    // 両方とも _send/_sent に残り、_send には何も残らない
    assert.deepEqual(fs.readdirSync(sentDir).sort(), ['movie.mp4', 'note.txt']);
    assert.deepEqual(fs.readdirSync(path.join(s.project, '_send')), ['_sent']);

    const log = s.sentLog();
    assert.deepEqual(log.map((e) => [e.name, e.via, e.project, e.path]).sort(), [
      ['movie.mp4', 'link', 'proj', path.join(sentDir, 'movie.mp4')],
      ['note.txt', 'discord', 'proj', path.join(sentDir, 'note.txt')],
    ]);
    assert.equal(log.find((e) => e.via === 'link').expiresAt, new Date(1_900_000_000 * 1000).toISOString());
  } finally {
    s.cleanup();
  }
});

test('アップロードに失敗したら _send に残し、理由を出す（記録しない）', async () => {
  const links = { upload: async () => Promise.reject(new Error('HTTP 503')) };
  const s = setup({ links, files: { 'movie.mp4': 11 * MB } });
  try {
    await until(() => s.posted.some((p) => /リンクにできませんでした/.test(s.finalOf(p))));
    assert.match(s.finalOf(s.posted.find((p) => /⚠️/.test(s.finalOf(p)))), /HTTP 503/);
    assert.ok(fs.existsSync(path.join(s.project, '_send', 'movie.mp4')), '_send に残す');
    assert.deepEqual(s.sentLog(), []);
  } finally {
    s.cleanup();
  }
});

test('リンクが未設定なら、大きいファイルは理由つきで送らない', async () => {
  const s = setup({ links: null, files: { 'movie.mp4': 11 * MB } });
  try {
    await until(() => s.posted.some((p) => /送れなかった/.test(s.finalOf(p))));
    assert.match(s.finalOf(s.posted.find((p) => /送れなかった/.test(s.finalOf(p)))), /未設定/);
    assert.ok(fs.existsSync(path.join(s.project, '_send', 'movie.mp4')));
  } finally {
    s.cleanup();
  }
});
