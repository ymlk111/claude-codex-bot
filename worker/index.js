// 大きいファイルを 1 時間だけ配る Worker。Bot だけが上げられ、署名つきのリンクでだけ取り出せる。
//
//   GET/HEAD /f/<key>   取り出す（Range 対応。動画をシークできる）
//   PUT      /f/<key>   1 回で上げる（Workers の本文の上限 100MB より小さいもの）
//   DELETE   /f/<key>   消す
//   POST/PUT /mpu/<key>?action=create|part|complete|abort  分割して上げる
//
// 利用者 → PC（受け取り箱）:
//   GET      /u/<id>          アップロード用のページ（Bot が署名したリンク）
//   POST/PUT /u/<id>/<name>?action=create|part|complete|abort&token=…
//                             ページから分割して上げる。token はページのリンクの署名（そのページだけで使える）
//   GET      /list/in/<id>    届いたものの一覧（Bot だけ）。Bot は /f/in/<id>/<name> で取り出して消す
//
// どの操作も署名（sign.js）と期限が要る。期限を過ぎたリンクは 410。
// 定期実行（cron）で、上げてから TTL_SECONDS を過ぎたものを消す。
import { verifyUrl } from './sign.js';
import { uploadPage } from './page.js';

const DEFAULT_TTL_SECONDS = 3600;
/** 中身を表示させてよい種類。ほかはダウンロードさせる（workers.dev 上で HTML などを開かせない） */
const INLINE = /^(video|audio)\/|^image\/(png|jpe?g|gif|webp|avif)$|^application\/pdf$/;
const KEY = /^(in\/)?[0-9a-f]{16}\/[^/]{1,200}$/;
const ID = /^[0-9a-f]{16}$/;
/** ページから上げるファイルの名前（パス区切りと制御文字は使えない） */
// eslint-disable-next-line no-control-regex
const NAME = /^[^/\\\x00-\x1f]{1,200}$/;
/** 受け取り箱 1 つに入れられる数と、1 ファイルの分割数の上限（50MB × 41 ≒ 2GB） */
export const INBOX_MAX_FILES = 10;
export const INBOX_MAX_PARTS = 41;

const text = (status, body) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
const json = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

export default {
  fetch: (request, env) => handle(request, env, Math.floor(Date.now() / 1000)),
  scheduled: (_event, env, ctx) => ctx.waitUntil(sweep(env, Date.now())),
};

/**
 * @param {Request} request
 * @param {{ BUCKET: R2Bucket, LINK_SECRET: string }} env
 * @param {number} now UNIX 秒
 */
export async function handle(request, env, now) {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/(f|mpu|u|list)\/(.+)$/);
  if (!match) return text(404, 'Not found');
  const [, route] = match;
  let segments;
  try {
    segments = match[2].split('/').map(decodeURIComponent);
  } catch {
    return text(400, 'Bad path');
  }
  const key = segments.join('/');

  // ページから上げるときは、ページのリンクの署名（token）で確かめる
  if (route === 'u' && segments.length === 2) {
    const [id, name] = segments;
    if (!ID.test(id) || !NAME.test(name)) return text(400, 'Bad path');
    const page = new URL(`/u/${id}`, url.origin);
    page.searchParams.set('exp', url.searchParams.get('exp') ?? '');
    page.searchParams.set('sig', url.searchParams.get('token') ?? '');
    const verdict = await verifyUrl({ secret: env.LINK_SECRET, method: 'GET', url: page, now });
    if (verdict === 'expired') return text(410, 'このページは期限切れです。Discord で /upload をやり直してください。');
    if (verdict !== 'ok') return text(403, 'Forbidden');
    return handleMultipart(request, env, `in/${id}/${name}`, url.searchParams, { inbox: `in/${id}/` });
  }

  if (route === 'u' ? !ID.test(key) : route === 'list' ? !/^in\/[0-9a-f]{16}$/.test(key) : !KEY.test(key)) {
    return text(400, 'Bad path');
  }
  const verdict = await verifyUrl({ secret: env.LINK_SECRET, method: request.method, url, now });
  if (verdict === 'expired') {
    return text(410, route === 'u' ? 'このページは期限切れです。Discord で /upload をやり直してください。' : 'このリンクは期限切れです（1 時間で消えます）。');
  }
  if (verdict !== 'ok') return text(403, 'Forbidden');

  if (route === 'u') return page(url, key);
  if (route === 'list') return listInbox(env, `${key}/`);
  return route === 'f' ? handleFile(request, env, key) : handleMultipart(request, env, key, url.searchParams);
}

/** アップロード用のページ。ページは自分のリンクの exp と sig を、上げるときの token として使う */
function page(url, id) {
  const html = uploadPage({ id, exp: url.searchParams.get('exp'), token: url.searchParams.get('sig') });
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
    },
  });
}

async function listInbox(env, prefix) {
  const page = await env.BUCKET.list({ prefix, limit: 1000 });
  return json({ objects: page.objects.map((o) => ({ key: o.key, size: o.size, uploaded: new Date(o.uploaded).toISOString() })) });
}

async function handleFile(request, env, key) {
  switch (request.method) {
    case 'GET':
    case 'HEAD':
      return serve(request, env, key);
    case 'PUT': {
      await env.BUCKET.put(key, request.body, { httpMetadata: { contentType: request.headers.get('content-type') || 'application/octet-stream' } });
      return json({ ok: true });
    }
    case 'DELETE':
      await env.BUCKET.delete(key);
      return json({ ok: true });
    default:
      return text(405, 'Method not allowed');
  }
}

async function handleMultipart(request, env, key, params, { inbox = null } = {}) {
  const action = params.get('action');
  if (action === 'create' && request.method === 'POST') {
    if (inbox) {
      const { objects } = await env.BUCKET.list({ prefix: inbox, limit: 1000 });
      if (objects.length >= INBOX_MAX_FILES) return text(409, `1 回に送れるのは ${INBOX_MAX_FILES} 件までです。`);
    }
    const upload = await env.BUCKET.createMultipartUpload(key, {
      httpMetadata: { contentType: request.headers.get('content-type') || 'application/octet-stream' },
    });
    return json({ uploadId: upload.uploadId });
  }
  const uploadId = params.get('uploadId');
  if (!uploadId) return text(400, 'uploadId がありません');
  const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);

  if (action === 'part' && request.method === 'PUT') {
    const partNumber = Number(params.get('partNumber'));
    const maxParts = inbox ? INBOX_MAX_PARTS : 10000;
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > maxParts) {
      return text(400, inbox ? '1 ファイル 2GB までです。' : 'partNumber が正しくありません');
    }
    const part = await upload.uploadPart(partNumber, request.body);
    return json({ partNumber: part.partNumber, etag: part.etag });
  }
  if (action === 'complete' && request.method === 'POST') {
    const { parts } = await request.json();
    const object = await upload.complete(parts);
    return json({ size: object.size });
  }
  if (action === 'abort' && request.method === 'POST') {
    await upload.abort();
    return json({ ok: true });
  }
  return text(400, '操作が正しくありません');
}

/** Content-Disposition の値（日本語の名前も壊さない） */
export function disposition(contentType, name) {
  const type = INLINE.test(contentType ?? '') ? 'inline' : 'attachment';
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function serve(request, env, key) {
  const head = request.method === 'HEAD';
  const object = head
    ? await env.BUCKET.head(key)
    : await env.BUCKET.get(key, { range: request.headers, onlyIf: request.headers });
  if (!object) return text(404, 'ファイルが見つかりません（消えた可能性があります）。');

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  const contentType = headers.get('content-type') ?? 'application/octet-stream';
  headers.set('etag', object.httpEtag);
  headers.set('accept-ranges', 'bytes');
  headers.set('cache-control', 'private, no-store');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('content-security-policy', "sandbox; default-src 'none'; media-src 'self'; img-src 'self'");
  headers.set('content-disposition', disposition(contentType, key.slice(key.indexOf('/') + 1)));

  if (head) {
    headers.set('content-length', String(object.size));
    return new Response(null, { headers });
  }
  // onlyIf が成り立たなかった（If-None-Match が一致など）ときは本文が無い
  if (!('body' in object) || !object.body) return new Response(null, { status: 304, headers });

  const range = rangeOf(object);
  if (range) {
    headers.set('content-range', `bytes ${range.start}-${range.end}/${object.size}`);
    headers.set('content-length', String(range.end - range.start + 1));
    return new Response(object.body, { status: 206, headers });
  }
  headers.set('content-length', String(object.size));
  return new Response(object.body, { headers });
}

/** R2 が返した範囲を「先頭と末尾のバイト位置」に直す（範囲の指定が無ければ null） */
export function rangeOf(object) {
  const r = object.range;
  if (!r) return null;
  if ('suffix' in r && r.suffix !== undefined) {
    const length = Math.min(r.suffix, object.size);
    return { start: object.size - length, end: object.size - 1 };
  }
  const start = r.offset ?? 0;
  const length = r.length ?? object.size - start;
  if (start === 0 && length >= object.size) return null;
  return { start, end: start + length - 1 };
}

/**
 * 上げてから TTL を過ぎたものを消す。
 * @param {{ BUCKET: R2Bucket, TTL_SECONDS?: string }} env
 * @param {number} nowMs
 * @returns {Promise<number>} 消した数
 */
export async function sweep(env, nowMs) {
  const ttlMs = (Number(env.TTL_SECONDS) || DEFAULT_TTL_SECONDS) * 1000;
  let cursor;
  let deleted = 0;
  do {
    const page = await env.BUCKET.list({ cursor, limit: 1000 });
    const old = page.objects.filter((o) => nowMs - new Date(o.uploaded).getTime() >= ttlMs).map((o) => o.key);
    if (old.length) {
      await env.BUCKET.delete(old);
      deleted += old.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return deleted;
}
