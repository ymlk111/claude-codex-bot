// リンクとアップロードの署名。Worker と Bot の両方から使う（Web Crypto だけに依存する）。
//
// 署名するのは「メソッド・パス・sig 以外のクエリ（名前順）」。exp（UNIX 秒）を必ず含め、期限を過ぎたら通さない。
// HEAD は GET と同じ署名で通す（動画プレーヤーが先に HEAD を送ることがあるため）。

const encoder = new TextEncoder();

/** 署名する文字列を作る */
export function canonical(method, pathname, params) {
  const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  const query = [...params]
    .filter(([k]) => k !== 'sig')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `${m}\n${pathname}\n${query}`;
}

async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 長さに依らず比べる（一致する位置で時間が変わらないように） */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * 署名つきの URL を作る。
 * @param {{ base: string, secret: string, method: string, pathname: string, params?: Record<string, string>, exp: number }} p
 * @returns {Promise<string>}
 */
export async function signUrl({ base, secret, method, pathname, params = {}, exp }) {
  const url = new URL(pathname, base);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  url.searchParams.set('exp', String(exp));
  url.searchParams.set('sig', await hmacHex(secret, canonical(method, url.pathname, url.searchParams)));
  return url.toString();
}

/**
 * 署名と期限を確かめる。
 * @param {{ secret: string, method: string, url: URL, now: number }} p now は UNIX 秒
 * @returns {Promise<'ok' | 'expired' | 'bad'>}
 */
export async function verifyUrl({ secret, method, url, now }) {
  const sig = url.searchParams.get('sig');
  const exp = Number(url.searchParams.get('exp'));
  if (!secret || !sig || !Number.isInteger(exp)) return 'bad';
  const expected = await hmacHex(secret, canonical(method, url.pathname, url.searchParams));
  if (!safeEqual(sig, expected)) return 'bad';
  return exp >= now ? 'ok' : 'expired';
}
