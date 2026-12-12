// Discord との間でファイルをやり取りする。
// 受け取り: 添付を data/uploads に保存し、場所をプロンプトに書き添える。
// 送り出し: エージェントが作業フォルダの _send に置いたファイルを拾う。
import fs from 'node:fs/promises';
import path from 'node:path';

/** 1ファイルの上限（Discord の通常の上限に合わせる） */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** 1回に扱うファイル数の上限 */
export const MAX_FILES = 10;
/** エージェントがユーザーに渡したいファイルを置くフォルダ（作業フォルダ直下） */
export const SEND_DIR = '_send';
/** 送信済みの置き場（SEND_DIR の中。走査では無視される） */
export const SENT_DIR = '_sent';

const INVALID_CHARS = /[<>:"/\|?*]/g;
const MAX_NAME_LENGTH = 120;

const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1);

/** 受け取った名前を、保存先フォルダの中だけで完結する安全な名前にする */
export function safeFileName(name, fallback = 'file') {
  const base = path
    .basename(String(name ?? ''))
    .split('')
    .filter((c) => c.charCodeAt(0) > 31) // 制御文字を落とす
    .join('')
    .replace(INVALID_CHARS, '_')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  if (!base) return fallback;
  if (base.length <= MAX_NAME_LENGTH) return base;
  const ext = path.extname(base).slice(0, 20);
  return base.slice(0, MAX_NAME_LENGTH - ext.length) + ext;
}

/** 同じ名前があれば `name-1.txt` のように番号を足す */
export async function uniquePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 100; i += 1) {
    const full = path.join(dir, i === 0 ? name : `${stem}-${i}${ext}`);
    try {
      await fs.access(full);
    } catch {
      return full;
    }
  }
  return path.join(dir, `${Date.now()}-${name}`);
}

/**
 * Discord の添付をダウンロードして保存する。
 * @param {Array<{ name: string, url: string, size: number }>} attachments
 * @param {{ dir: string, fetchImpl?: typeof fetch, maxBytes?: number, maxFiles?: number }} options
 * @returns {Promise<{ saved: Array<{ name: string, path: string, size: number }>, skipped: Array<{ name: string, reason: string }> }>}
 */
export async function saveAttachments(attachments, { dir, fetchImpl = fetch, maxBytes = MAX_FILE_BYTES, maxFiles = MAX_FILES }) {
  const saved = [];
  const skipped = [];

  for (const over of attachments.slice(maxFiles)) {
    skipped.push({ name: safeFileName(over.name), reason: `一度に受け取れるのは ${maxFiles} 件までです` });
  }

  for (const attachment of attachments.slice(0, maxFiles)) {
    const name = safeFileName(attachment.name);
    if (attachment.size > maxBytes) {
      skipped.push({ name, reason: `大きすぎます（${mb(attachment.size)}MB / 上限 ${mb(maxBytes)}MB）` });
      continue;
    }
    try {
      const res = await fetchImpl(attachment.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = Buffer.from(await res.arrayBuffer());
      if (body.length > maxBytes) {
        skipped.push({ name, reason: `大きすぎます（${mb(body.length)}MB / 上限 ${mb(maxBytes)}MB）` });
        continue;
      }
      await fs.mkdir(dir, { recursive: true });
      const full = await uniquePath(dir, name);
      await fs.writeFile(full, body);
      saved.push({ name: path.basename(full), path: full, size: body.length });
    } catch (err) {
      skipped.push({ name, reason: `取得できませんでした（${err.message}）` });
    }
  }
  return { saved, skipped };
}

/** 保存した添付の場所をプロンプトの末尾に書き添える */
export function withAttachmentNote(prompt, saved) {
  if (!saved.length) return prompt;
  const list = saved.map((f) => `- ${f.path}`).join('\n');
  return `${prompt}\n\n---\n添付ファイルをこのPCに保存しました。必要なら読んでください。\n${list}`;
}

/**
 * 作業フォルダの `_send` にあるファイルを集める（サブフォルダは見ない）。
 * フォルダが無ければ空で返す。
 *
 * `files` は Discord に添付するもの、`large` は添付の上限を超えるのでリンクで渡すもの
 * （`linkMaxBytes` が 0 ならリンクは使えないものとして、超えたものは `skipped` に入る）。
 */
export async function collectOutgoing(cwd, { maxBytes = MAX_FILE_BYTES, maxFiles = MAX_FILES, linkMaxBytes = 0 } = {}) {
  const dir = path.join(cwd, SEND_DIR);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return { files: [], large: [], skipped: [] };
  }

  const files = [];
  const large = [];
  const skipped = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile()) continue; // _sent などのフォルダは対象外
    const full = path.join(dir, entry.name);
    const { size } = await fs.stat(full);
    const viaLink = size > maxBytes;
    if (viaLink && !linkMaxBytes) {
      skipped.push({ name: entry.name, reason: `大きすぎます（${mb(size)}MB / 上限 ${mb(maxBytes)}MB。大きいファイル用のリンクが未設定です）` });
    } else if (viaLink && size > linkMaxBytes) {
      skipped.push({ name: entry.name, reason: `大きすぎます（${mb(size)}MB / リンクの上限 ${mb(linkMaxBytes)}MB）` });
    } else if (files.length + large.length >= maxFiles) {
      skipped.push({ name: entry.name, reason: `一度に送れるのは ${maxFiles} 件までです` });
    } else {
      (viaLink ? large : files).push({ name: entry.name, path: full, size });
    }
  }
  return { files, large, skipped };
}

/**
 * 送信できたファイルを `_send/_sent` に移す（消さずに残す）。
 * @returns {Promise<Array<{ name: string, path: string, size: number, savedPath: string }>>} 移した先つき
 */
export async function markSent(files) {
  const moved = [];
  for (const file of files) {
    const dest = path.join(path.dirname(file.path), SENT_DIR);
    await fs.mkdir(dest, { recursive: true });
    const savedPath = await uniquePath(dest, file.name);
    await fs.rename(file.path, savedPath);
    moved.push({ ...file, savedPath });
  }
  return moved;
}

/**
 * 送ったファイルの記録を 1 行ずつ足す（data/sent-files.jsonl）。PC のどこに残したかを後から引ける。
 * @param {string} logFile
 * @param {Array<object>} entries
 */
export async function recordSent(logFile, entries) {
  if (!entries.length) return;
  await fs.mkdir(path.dirname(logFile), { recursive: true });
  await fs.appendFile(logFile, entries.map((e) => `${JSON.stringify(e)}\n`).join(''), 'utf8');
}
