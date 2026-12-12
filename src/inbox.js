// 利用者 → PC の受け取り箱。/upload で出したページから届いたものを、PC に取り出して Cloudflare から消す。
// Bot はインターネットから呼べないので、開いている箱を数秒おきに見に行く。
// 開いている箱は data/inbox.json に残し、Bot を起動し直しても見張りを続ける。
import fs from 'node:fs/promises';
import path from 'node:path';
import { safeFileName, uniquePath } from './attachments.js';

export const POLL_MS = 5000;
/** 期限の直前に上げ終わったものを取りこぼさないよう、期限のあとも少しだけ見る */
export const GRACE_MS = 2 * 60_000;
/** 同じものの取り出しに続けて失敗したら諦める回数 */
const MAX_FAILURES = 3;

/**
 * @typedef {{ id: string, expiresAt: number, channelId: string, dir: string }} Watch expiresAt は UNIX 秒
 *
 * @param {object} p
 * @param {{ listInbox: Function, download: Function, remove: Function }} p.links
 * @param {string} p.stateFile data/inbox.json
 * @param {(watch: Watch, file: { name: string, size: number, path: string }) => Promise<void>} p.onReceived
 * @param {(watch: Watch, name: string, reason: string) => Promise<void>} [p.onFailed]
 * @param {() => number} [p.now] ミリ秒
 * @param {(ms: number) => Promise<void>} [p.sleep]
 * @param {Pick<Console, 'info' | 'warn'>} [p.log]
 */
export function createInboxWatcher({ links, stateFile, onReceived, onFailed = async () => {}, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console }) {
  /** id → Watch */
  const active = new Map();
  let saving = Promise.resolve();

  const persist = () => {
    const snapshot = JSON.stringify([...active.values()], null, 2);
    saving = saving
      .then(async () => {
        await fs.mkdir(path.dirname(stateFile), { recursive: true });
        await fs.writeFile(`${stateFile}.tmp`, snapshot, 'utf8');
        await fs.rename(`${stateFile}.tmp`, stateFile);
      })
      .catch((err) => log.warn(`受け取り箱の保存に失敗: ${err.message}`));
    return saving;
  };

  const openUntil = (watch) => watch.expiresAt * 1000 + GRACE_MS;

  /** 届いているものをすべて取り出す。1 件ずつ、取り出せたら消す */
  async function drain(watch, failures) {
    const items = await links.listInbox(watch.id);
    for (const item of items) {
      if ((failures.get(item.key) ?? 0) >= MAX_FAILURES) continue;
      try {
        await fs.mkdir(watch.dir, { recursive: true });
        const dest = await uniquePath(watch.dir, safeFileName(item.name));
        await links.download(item.key, dest);
        await links.remove(item.key).catch((err) => log.warn(`受け取ったものを Cloudflare から消せませんでした（1 時間で消えます）: ${err.message}`));
        log.info(`[inbox ${watch.id}] 受け取り: ${dest}（${item.size} bytes）`);
        await onReceived(watch, { name: path.basename(dest), size: item.size, path: dest });
      } catch (err) {
        const count = (failures.get(item.key) ?? 0) + 1;
        failures.set(item.key, count);
        log.warn(`[inbox ${watch.id}] ${item.name} の取り出しに失敗（${count} 回目）: ${err.message}`);
        if (count >= MAX_FAILURES) await onFailed(watch, item.name, err.message).catch(() => {});
      }
    }
  }

  async function loop(watch) {
    const failures = new Map();
    while (active.get(watch.id) === watch && now() < openUntil(watch)) {
      try {
        await drain(watch, failures);
      } catch (err) {
        log.warn(`[inbox ${watch.id}] 確認に失敗: ${err.message}`);
      }
      await sleep(POLL_MS);
    }
    if (active.get(watch.id) === watch) {
      active.delete(watch.id);
      await persist();
    }
  }

  return {
    /** 箱を見張り始める */
    start(watch) {
      active.set(watch.id, watch);
      void persist();
      return loop(watch);
    },
    /** 起動時に、data/inbox.json に残っている箱の見張りを続ける */
    async resume() {
      let saved = [];
      try {
        saved = JSON.parse(await fs.readFile(stateFile, 'utf8'));
      } catch {
        return 0;
      }
      const alive = (Array.isArray(saved) ? saved : []).filter((w) => w && typeof w.id === 'string' && now() < openUntil(w));
      for (const w of alive) {
        active.set(w.id, w);
        void loop(w);
      }
      await persist();
      return alive.length;
    },
    /** 見張りをやめる（終了時用。data/inbox.json は残すので、次の起動で続きを見る） */
    stopAll() {
      active.clear();
    },
    size: () => active.size,
  };
}
