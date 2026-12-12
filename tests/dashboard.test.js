import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { looksLikeQuestion, statusFromResult, titleFromThreadName, renderSessions, createDashboards } from '../src/dashboard.js';

test('looksLikeQuestion: 最後の段落が質問なら true', () => {
  assert.equal(looksLikeQuestion('作りました。\n\nコミットしてよいですか？'), true);
  assert.equal(looksLikeQuestion('作りました。\n\n**どれを作りますか？**（例:「全部」）'), true, '質問のあとに補足が続いても質問');
  assert.equal(looksLikeQuestion('作りました。\n\nhttps://example.com/a?b=1 に置きました。'), false, 'URL の ? は数えない');
  assert.equal(looksLikeQuestion('作りました。\n\n**どれを作りますか？**'), true);
  assert.equal(looksLikeQuestion('完了しました。\n\nテストは 143 件通過です。'), false);
  assert.equal(looksLikeQuestion('Do you want me to commit?'), true);
  assert.equal(looksLikeQuestion('進めてよろしいでしょうか'), true);
  assert.equal(looksLikeQuestion('何かありますか？と聞かれたので答えました。\n\n以上です。'), false, '途中の質問は見ない');
  assert.equal(looksLikeQuestion(''), false);
});

test('statusFromResult: 結果ごとの状態', () => {
  assert.equal(statusFromResult({ status: 'success', text: '終わりました。' }), 'done');
  assert.equal(statusFromResult({ status: 'success', text: '進めますか？' }), 'question');
  assert.equal(statusFromResult({ status: 'stopped' }), 'stopped');
  assert.equal(statusFromResult({ status: 'timeout' }), 'timeout');
  assert.equal(statusFromResult({ status: 'error' }), 'failed');
});

test('titleFromThreadName: 「Claude・project: 」を外す', () => {
  assert.equal(titleFromThreadName('Claude・my-site: 現在の状況を教えて'), '現在の状況を教えて');
  assert.equal(titleFromThreadName('ただの名前'), 'ただの名前');
});

const rec = (project, status, at, extra = {}) => ({ project, status, lastActivityAt: at, title: `${project}の作業`, channelId: 'C1', ...extra });

test('renderSessions: プロジェクトは最近動いた順、中は状態→新しい順。リンクと相対時刻つき', () => {
  const { text, count } = renderSessions({
    guildId: 'G',
    records: [
      ['t1', rec('old', 'done', '2026-11-01T00:00:00Z')],
      ['t2', rec('busy', 'done', '2026-12-10T00:00:00Z', { title: '古い完了' })],
      ['t3', rec('busy', 'question', '2026-12-09T00:00:00Z', { title: '確認したい' })],
      ['t4', rec('busy', 'running', '2026-12-12T00:00:00Z', { title: '作業中のもの' })],
    ],
  });
  assert.equal(count, 4);
  assert.ok(text.indexOf('■ busy') < text.indexOf('■ old'));
  const busy = text.slice(text.indexOf('■ busy'), text.indexOf('■ old'));
  assert.ok(busy.indexOf('作業中のもの') < busy.indexOf('確認したい') && busy.indexOf('確認したい') < busy.indexOf('古い完了'));
  assert.match(text, /⏳ \[作業中のもの\]\(https:\/\/discord\.com\/channels\/G\/t4\) — 作業中・<t:\d+:R>/);
  assert.match(text, /❓ \[確認したい\]/);
});

test('renderSessions: チャンネル・プロジェクトで絞り、多いものは「ほか n 件」にまとめる', () => {
  const records = Array.from({ length: 6 }, (_, i) => [`t${i}`, rec('p', 'done', `2026-12-0${i + 1}T00:00:00Z`)]);
  records.push(['x', rec('other', 'done', '2026-12-01T00:00:00Z', { channelId: 'C2' })]);
  records.push(['gone', rec('p', 'done', '2026-12-01T00:00:00Z', { missing: true })]);

  const ch = renderSessions({ guildId: 'G', channelId: 'C1', records });
  assert.ok(!ch.text.includes('■ other'));
  assert.match(ch.text, /ほか 2 件（`\/sessions project:p`）/);
  assert.equal(ch.count, 6, '消えたスレッドは数えない');

  const one = renderSessions({ guildId: 'G', project: 'p', records });
  assert.equal((one.text.match(/✅/g) ?? []).length, 6, 'プロジェクトで絞ったときは全部出す');
  assert.match(renderSessions({ guildId: 'G', project: 'none', records }).text, /まだありません/);
});

test('renderSessions: タイトルのリンク記法を壊す文字を消す', () => {
  const { text } = renderSessions({ guildId: 'G', records: [['t', rec('p', 'done', '2026-12-01T00:00:00Z', { title: 'a](evil) **b**' })]] });
  assert.match(text, /\[a evil b\]\(https/);
});

test('createDashboards: 初回は投稿してピン留めを試し、次からは同じメッセージを書き換える。消されたら作り直す', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-'));
  const posted = [];
  const messages = new Map();
  let pinTried = 0;
  const channel = {
    send: async (payload) => {
      const msg = { id: `m${posted.length + 1}`, edits: [], edit: async (p) => void msg.edits.push(p), pin: async () => { pinTried += 1; throw new Error('Missing Permissions'); } };
      posted.push(payload);
      messages.set(msg.id, msg);
      return msg;
    },
    messages: { fetch: async (id) => messages.get(id) ?? Promise.reject(new Error('Unknown Message')) },
  };
  const sessions = { data: { t1: rec('p', 'running', '2026-12-12T00:00:00Z') } };
  const warns = [];
  const d = createDashboards({ client: { channels: { fetch: async () => channel } }, sessions, guildId: 'G', storeFile: path.join(dir, 'dashboards.json'), log: { info() {}, warn: (m) => warns.push(m) } });
  try {
    await d.refreshNow('C1');
    assert.equal(posted.length, 1);
    assert.match(posted[0].embeds[0].data.description, /⏳/);
    assert.equal(pinTried, 1);
    assert.ok(warns.some((w) => w.includes('ピン留め')), 'ピン留めできなければ知らせる（止まらない）');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'dashboards.json'), 'utf8')), { C1: 'm1' });

    sessions.data.t1.status = 'done';
    await d.refreshNow('C1');
    assert.equal(posted.length, 1, '2 回目は書き換え');
    assert.match(messages.get('m1').edits[0].embeds[0].data.description, /✅/);

    messages.delete('m1'); // 人が消した
    await d.refreshNow('C1');
    assert.equal(posted.length, 2, '作り直す');
  } finally {
    d.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createDashboards: 続けて変わっても、書き換えは 1 回にまとめる', async () => {
  let sends = 0;
  const channel = { send: async () => (sends++, { id: 'm', edit: async () => {}, pin: async () => {} }), messages: { fetch: async () => Promise.reject(new Error('x')) } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-'));
  const d = createDashboards({ client: { channels: { fetch: async () => channel } }, sessions: { data: {} }, guildId: 'G', storeFile: path.join(dir, 'd.json'), log: { info() {}, warn() {} }, debounceMs: 20 });
  try {
    d.refresh('C1');
    d.refresh('C1');
    d.refresh('C1');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sends, 1);
  } finally {
    d.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
