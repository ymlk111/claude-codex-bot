// Discord に添付できない大きいファイルを Worker（worker/）へ上げ、1 時間だけ有効なリンクにする。
// 接続先と署名の鍵は data/send-link.json に置く（scripts/setup-send-link.js が作る。.env は使わない）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { signUrl } from '../worker/sign.js';

/** リンクの有効時間（Worker の TTL_SECONDS と同じ。Worker は 5 分おきに、これを過ぎたものを消す） */
export const LINK_TTL_SECONDS = 3600;
/** リンクで送れる 1 ファイルの上限 */
export const LINK_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** 分割して上げるときの 1 回の大きさ（Workers の本文の上限 100MB より小さく。R2 は最後以外を同じ大きさにする必要がある） */
export const PART_BYTES = 50 * 1024 * 1024;
/** 1 回の通信の署名の期限（上げている途中で切れないよう、通信ごとに作り直す） */
const REQUEST_TTL_SECONDS = 15 * 60;
const RETRIES = 3;

const TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg', '.flac': 'audio/flac', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf', '.zip': 'application/zip',
};
export const contentTypeOf = (name) => TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';

/**
 * data/send-link.json を読む。無い・壊れている・項目が足りないときは null（大きいファイルはリンクにしない）。
 * @returns {{ url: string, secret: string } | null}
 */
export function loadLinkSettings(dataDir, { readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  try {
    const s = JSON.parse(readFile(path.join(dataDir, 'send-link.json')));
    if (typeof s.url === 'string' && /^https:\/\//.test(s.url) && typeof s.secret === 'string' && s.secret.length >= 32) {
      return { url: s.url, secret: s.secret };
    }
  } catch {
    /* 未設定 */
  }
  return null;
}

/** R2 のキー。推測できない接頭辞 + ファイル名（名前は呼ぶ側で安全なものにしてある） */
const newKey = (name) => `${crypto.randomBytes(8).toString('hex')}/${name}`;
const keyPath = (prefix, key) => `/${prefix}/${key.split('/').map(encodeURIComponent).join('/')}`;

/**
 * @param {object} p
 * @param {string} p.base Worker の URL
 * @param {string} p.secret
 * @param {typeof fetch} [p.fetchImpl]
 * @param {() => number} [p.now] ミリ秒
 * @param {number} [p.partBytes]
 * @param {(ms: number) => Promise<void>} [p.sleep]
 */
export function createLinkClient({ base, secret, fetchImpl = fetch, now = () => Date.now(), partBytes = PART_BYTES, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const sign = (method, pathname, params = {}, ttl = REQUEST_TTL_SECONDS) =>
    signUrl({ base, secret, method, pathname, params, exp: Math.floor(now() / 1000) + ttl });

  /** 一時的な失敗（通信の切断・5xx・429）だけ、間をあけて送り直す */
  async function call(method, pathname, params, init = {}) {
    let lastError;
    for (let attempt = 1; attempt <= RETRIES; attempt += 1) {
      try {
        const res = await fetchImpl(await sign(method, pathname, params), { method, ...init });
        if (res.ok) return res;
        const body = (await res.text().catch(() => '')).slice(0, 200);
        lastError = new Error(`HTTP ${res.status}${body ? `: ${body}` : ''}`);
        if (res.status < 500 && res.status !== 429) throw lastError;
      } catch (err) {
        lastError = err;
        if (/^HTTP [1-4]\d\d/.test(err.message) && !/^HTTP 429/.test(err.message)) throw err;
      }
      if (attempt < RETRIES) await sleep(1000 * 4 ** (attempt - 1));
    }
    throw lastError;
  }

  async function readRange(handle, offset, length) {
    const buf = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const { bytesRead } = await handle.read(buf, done, length - done, offset + done);
      if (bytesRead === 0) throw new Error('ファイルが途中で短くなりました');
      done += bytesRead;
    }
    return buf;
  }

  /**
   * ファイルを上げて、1 時間だけ有効なリンクを返す。
   * @param {{ path: string, name: string, size: number }} file
   * @param {{ onProgress?: (sentBytes: number) => void }} [options]
   * @returns {Promise<{ url: string, expiresAt: number, key: string }>} expiresAt は UNIX 秒
   */
  async function upload(file, { onProgress = () => {} } = {}) {
    const key = newKey(file.name);
    const headers = { 'content-type': contentTypeOf(file.name) };
    const handle = await fsp.open(file.path, 'r');
    try {
      if (file.size <= partBytes) {
        const body = await readRange(handle, 0, file.size);
        await call('PUT', keyPath('f', key), {}, { body, headers });
        onProgress(file.size);
      } else {
        const mpu = keyPath('mpu', key);
        const { uploadId } = await (await call('POST', mpu, { action: 'create' }, { headers })).json();
        try {
          const parts = [];
          for (let offset = 0, n = 1; offset < file.size; offset += partBytes, n += 1) {
            const body = await readRange(handle, offset, Math.min(partBytes, file.size - offset));
            const res = await call('PUT', mpu, { action: 'part', uploadId, partNumber: String(n) }, { body });
            parts.push(await res.json());
            onProgress(Math.min(offset + partBytes, file.size));
          }
          await call('POST', mpu, { action: 'complete', uploadId }, { body: JSON.stringify({ parts }), headers: { 'content-type': 'application/json' } });
        } catch (err) {
          await call('POST', mpu, { action: 'abort', uploadId }).catch(() => {});
          throw err;
        }
      }
    } finally {
      await handle.close();
    }
    const expiresAt = Math.floor(now() / 1000) + LINK_TTL_SECONDS;
    const url = await signUrl({ base, secret, method: 'GET', pathname: keyPath('f', key), exp: expiresAt });
    return { url, expiresAt, key };
  }

  /** 上げたものを消す */
  const remove = (key) => call('DELETE', keyPath('f', key));

  /**
   * 利用者 → PC の受け取り箱を作る（アップロード用のページのリンク）。
   * @returns {Promise<{ id: string, url: string, expiresAt: number }>} expiresAt は UNIX 秒
   */
  async function createInbox() {
    const id = crypto.randomBytes(8).toString('hex');
    const expiresAt = Math.floor(now() / 1000) + LINK_TTL_SECONDS;
    const url = await signUrl({ base, secret, method: 'GET', pathname: `/u/${id}`, exp: expiresAt });
    return { id, url, expiresAt };
  }

  /**
   * 受け取り箱に届いたもの（上げ終わったものだけ）。
   * @returns {Promise<Array<{ key: string, name: string, size: number, uploaded: string }>>}
   */
  async function listInbox(id) {
    const { objects } = await (await call('GET', `/list/in/${id}`)).json();
    return objects.map((o) => ({ ...o, name: o.key.slice(o.key.lastIndexOf('/') + 1) }));
  }

  /** 取り出して、そのままディスクに書く（メモリに溜めない） */
  async function download(key, destPath) {
    const res = await call('GET', keyPath('f', key));
    const tmp = `${destPath}.part`;
    try {
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
      await fsp.rename(tmp, destPath);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      throw err;
    }
  }

  return { upload, remove, createInbox, listInbox, download };
}
