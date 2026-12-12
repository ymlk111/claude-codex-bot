// セッション一覧。スレッドが散らばっても、1 か所で「どのプロジェクトで・何が・どういう状態か」を追えるようにする。
//
// - チャンネルごとに一覧のメッセージを 1 つ置き、スレッドの状態が変わるたびに書き換える（data/dashboards.json）
// - /sessions で同じ一覧を本人にだけ出す
import fs from 'node:fs/promises';
import path from 'node:path';
import { EmbedBuilder } from 'discord.js';

export const STATUS = {
  running: { icon: '⏳', label: '作業中' },
  question: { icon: '❓', label: '確認待ち' },
  done: { icon: '✅', label: '完了' },
  failed: { icon: '❌', label: '失敗' },
  stopped: { icon: '⏹', label: '中断' },
  timeout: { icon: '⏱', label: '時間切れ' },
};
/** 一覧で上に出す順（同じプロジェクトの中は、状態のあとに新しい順） */
const ORDER = ['running', 'question', 'failed', 'timeout', 'stopped', 'done'];
const EMBED_MAX = 4000; // 埋め込みの本文の上限 4096 より少し小さく
const DEBOUNCE_MS = 1500;

/**
 * 回答の終わりが利用者への質問になっているか（「確認待ち」にするかどうか）。
 * 最後の段落だけを見る。途中の質問は、その後に作業が続いていることが多いため。
 */
export function looksLikeQuestion(text) {
  const tail = String(text ?? '').trim().split(/\n\s*\n/).filter((p) => p.trim()).at(-1) ?? '';
  // 「**どれにしますか？**（例: …）」のように、質問のあとに補足が続くことも多い。URL の ? は数えない
  const plain = tail.replace(/https?:\/\/\S+/g, '');
  return /？|\?(\s|$|\*|）|\)|」)/m.test(plain) || /(ですか|ますか|でしょうか|しょうか)[。]?\s*(\*\*)?\s*$/m.test(plain);
}

/** 実行結果からスレッドの状態を決める */
export function statusFromResult(result) {
  if (result.status === 'success') return looksLikeQuestion(result.text) ? 'question' : 'done';
  if (result.status === 'stopped' || result.status === 'timeout') return result.status;
  return 'failed';
}

/** スレッド名「Claude・project: 指示」から、指示の部分だけを取り出す */
export function titleFromThreadName(name) {
  return String(name ?? '').replace(/^[^:：]*[:：]\s*/, '').trim() || String(name ?? '');
}

const unix = (iso) => Math.floor(new Date(iso).getTime() / 1000);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const escape = (s) => s.replace(/[[\]()*_`~|\\]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * 一覧の本文を作る。
 * @param {object} p
 * @param {Array<[string, object]>} p.records [スレッドID, セッション] の組
 * @param {string} p.guildId
 * @param {string} [p.channelId] このチャンネルのスレッドだけにする
 * @param {string} [p.project] このプロジェクトだけにする
 * @param {number} [p.perProject] プロジェクトごとに出す数
 * @returns {{ text: string, count: number }}
 */
export function renderSessions({ records, guildId, channelId, project, perProject = 4 }) {
  const items = records
    .filter(([, r]) => r && !r.missing && r.project && (!channelId || r.channelId === channelId) && (!project || r.project === project))
    .map(([id, r]) => ({ id, ...r, at: r.lastActivityAt ?? r.updatedAt ?? r.createdAt ?? new Date(0).toISOString(), status: STATUS[r.status] ? r.status : 'done' }));
  if (!items.length) return { text: project ? `\`${project}\` のセッションはまだありません。` : 'セッションはまだありません。', count: 0 };

  // プロジェクトは「いちばん最近動いた順」
  const byProject = new Map();
  for (const it of items) byProject.set(it.project, [...(byProject.get(it.project) ?? []), it]);
  const groups = [...byProject].sort(([, a], [, b]) => Math.max(...b.map((x) => unix(x.at))) - Math.max(...a.map((x) => unix(x.at))));

  const blocks = [];
  for (const [name, list] of groups) {
    list.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || unix(b.at) - unix(a.at));
    const shown = project ? list : list.slice(0, perProject);
    const lines = shown.map((it) => {
      const s = STATUS[it.status];
      const title = clip(escape(it.title ?? 'スレッド'), 36);
      return `${s.icon} [${title}](https://discord.com/channels/${guildId}/${it.id}) — ${s.label}・<t:${unix(it.at)}:R>`;
    });
    if (list.length > shown.length) lines.push(`　…ほか ${list.length - shown.length} 件（\`/sessions project:${name}\`）`);
    blocks.push(`**■ ${escape(name)}**\n${lines.join('\n')}`);
  }

  let text = '';
  let omitted = 0;
  for (const b of blocks) {
    if (text.length + b.length + 2 > EMBED_MAX) omitted += 1;
    else text += (text ? '\n\n' : '') + b;
  }
  if (omitted) text += `\n\n…ほか ${omitted} プロジェクト（\`/sessions project:<名前>\`）`;
  return { text, count: items.length };
}

/** 一覧の埋め込み */
export function sessionsEmbed(rendered, { title = '📋 セッション一覧' } = {}) {
  return new EmbedBuilder()
    .setTitle(title)
    .setDescription(rendered.text)
    .setColor(0x5865f2)
    .setFooter({ text: '⏳作業中 ❓確認待ち ✅完了 ❌失敗 — 名前をタップでスレッドへ' })
    .setTimestamp(new Date());
}

/**
 * チャンネルごとの一覧メッセージを持ち、書き換える。
 * @param {object} p
 * @param {import('discord.js').Client} p.client
 * @param {{ data: Record<string, object> }} p.sessions
 * @param {string} p.guildId
 * @param {string} p.storeFile data/dashboards.json
 * @param {Pick<Console, 'info' | 'warn'>} [p.log]
 * @param {number} [p.debounceMs]
 */
export function createDashboards({ client, sessions, guildId, storeFile, log = console, debounceMs = DEBOUNCE_MS }) {
  /** channelId → messageId */
  let store = null;
  const timers = new Map();
  let chain = Promise.resolve();

  async function load() {
    if (store) return store;
    try {
      store = JSON.parse(await fs.readFile(storeFile, 'utf8'));
    } catch {
      store = {};
    }
    return store;
  }
  async function save() {
    await fs.mkdir(path.dirname(storeFile), { recursive: true });
    await fs.writeFile(`${storeFile}.tmp`, JSON.stringify(store, null, 2), 'utf8');
    await fs.rename(`${storeFile}.tmp`, storeFile);
  }

  /** 一覧を書き換える。メッセージが消されていたら作り直す */
  async function update(channelId) {
    await load();
    const rendered = renderSessions({ records: Object.entries(sessions.data), guildId, channelId });
    const payload = { content: '', embeds: [sessionsEmbed(rendered)] };
    const channel = await client.channels.fetch(channelId);
    const known = store[channelId];
    if (known) {
      try {
        const msg = await channel.messages.fetch(known);
        await msg.edit(payload);
        return;
      } catch {
        log.info(`一覧のメッセージが見つからないので作り直します（${channelId}）`);
      }
    }
    const msg = await channel.send(payload);
    store[channelId] = msg.id;
    await save();
    try {
      await msg.pin();
    } catch (err) {
      log.warn(`一覧をピン留めできませんでした（権限が無い可能性。手でピン留めしてください）: ${err.message}`);
    }
  }

  return {
    /** 少し待ってから書き換える（続けて変わったときは 1 回にまとめる） */
    refresh(channelId) {
      if (!channelId) return;
      clearTimeout(timers.get(channelId));
      timers.set(
        channelId,
        setTimeout(() => {
          timers.delete(channelId);
          chain = chain.then(() => update(channelId)).catch((err) => log.warn(`一覧を更新できませんでした（${channelId}）: ${err.message}`));
        }, debounceMs),
      );
    },
    /** 今すぐ書き換えて、終わるまで待つ（起動時・テスト用） */
    async refreshNow(channelId) {
      chain = chain.then(() => update(channelId)).catch((err) => log.warn(`一覧を更新できませんでした（${channelId}）: ${err.message}`));
      await chain;
    },
    /** 待っている書き換えを捨てる（終了時用） */
    stop() {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
