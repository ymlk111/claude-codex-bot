// Bot の送り手（src/sendLink.js）と Worker（worker/index.js）を、偽の R2 でつないで確かめる（通信はしない）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handle, sweep, rangeOf, disposition } from '../worker/index.js';
import { createLinkClient, loadLinkSettings, contentTypeOf, LINK_TTL_SECONDS } from '../src/sendLink.js';

const BASE = 'https://send.example.workers.dev';
const SECRET = crypto.randomBytes(32).toString('hex');

/** R2 バインディングのうち、Worker が使うところだけを真似る */
function fakeBucket({ clock }) {
  const objects = new Map();
  const uploads = new Map();
  const toBuf = async (body) => Buffer.from(await new Response(body).arrayBuffer());
  const meta = (key, o) => ({
    key,
    size: o.data.length,
    uploaded: new Date(o.uploaded),
    httpEtag: `"${key.length}-${o.data.length}"`,
    writeHttpMetadata: (h) => h.set('content-type', o.contentType),
  });
  const parseRange = (headers, size) => {
    const v = headers?.get?.('range');
    const m = v && /^bytes=(\d*)-(\d*)$/.exec(v);
    if (!m) return undefined;
    if (m[1] === '') return { suffix: Number(m[2]) };
    const offset = Number(m[1]);
    return { offset, length: (m[2] === '' ? size - 1 : Number(m[2])) - offset + 1 };
  };
  return {
    objects,
    uploads,
    async put(key, body, { httpMetadata } = {}) {
      objects.set(key, { data: await toBuf(body), contentType: httpMetadata?.contentType, uploaded: clock() });
    },
    async head(key) {
      const o = objects.get(key);
      return o ? meta(key, o) : null;
    },
    async get(key, { range } = {}) {
      const o = objects.get(key);
      if (!o) return null;
      const r = parseRange(range, o.data.length);
      let data = o.data;
      if (r?.suffix !== undefined) data = o.data.subarray(o.data.length - r.suffix);
      else if (r) data = o.data.subarray(r.offset, r.offset + r.length);
      return { ...meta(key, o), range: r, body: new Blob([data]).stream() };
    },
    async delete(keys) {
      for (const k of [keys].flat()) objects.delete(k);
    },
    async list({ prefix = '' } = {}) {
      return { objects: [...objects].filter(([k]) => k.startsWith(prefix)).map(([k, o]) => meta(k, o)), truncated: false };
    },
    async createMultipartUpload(key, { httpMetadata } = {}) {
      const uploadId = `u${uploads.size + 1}`;
      uploads.set(uploadId, { key, parts: new Map(), contentType: httpMetadata?.contentType });
      return { uploadId };
    },
    resumeMultipartUpload(key, uploadId) {
      const u = uploads.get(uploadId);
      return {
        async uploadPart(n, body) {
          u.parts.set(n, await toBuf(body));
          return { partNumber: n, etag: `e${n}` };
        },
        async complete(parts) {
          const data = Buffer.concat(parts.map((p) => u.parts.get(p.partNumber)));
          objects.set(key, { data, contentType: u.contentType, uploaded: clock() });
          uploads.delete(uploadId);
          return { size: data.length };
        },
        async abort() {
          uploads.delete(uploadId);
        },
      };
    },
  };
}

function setup({ nowMs = 1_800_000_000_000, partBytes } = {}) {
  let now = nowMs;
  const bucket = fakeBucket({ clock: () => now });
  const env = { BUCKET: bucket, LINK_SECRET: SECRET, TTL_SECONDS: String(LINK_TTL_SECONDS) };
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ method: init.method ?? 'GET', url: String(url) });
    return handle(new Request(url, init), env, Math.floor(now / 1000));
  };
  const client = createLinkClient({ base: BASE, secret: SECRET, fetchImpl, now: () => now, sleep: async () => {}, ...(partBytes ? { partBytes } : {}) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sendlink-'));
  const file = (name, bytes) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, bytes);
    return { path: p, name, size: bytes.length };
  };
  return {
    env, bucket, client, requests, file, fetchImpl,
    advance: (ms) => (now += ms),
    get: (url, headers) => fetchImpl(url, { headers }),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('小さいファイル: 1 回で上げ、リンクで同じ中身が取れる', async () => {
  const s = setup();
  try {
    const bytes = crypto.randomBytes(1000);
    const r = await s.client.upload(s.file('clip.mp4', bytes));
    assert.equal(s.requests.filter((q) => q.method === 'PUT').length, 1);
    const res = await s.get(r.url);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.match(res.headers.get('content-disposition'), /^inline; .*clip\.mp4/);
    assert.equal(r.expiresAt, Math.floor(1_800_000_000_000 / 1000) + 3600);
  } finally {
    s.cleanup();
  }
});

test('大きいファイル: 分割して上げ、つなぎ直した中身がリンクで取れる', async () => {
  const s = setup({ partBytes: 400 });
  try {
    const bytes = crypto.randomBytes(1000); // 400 + 400 + 200
    const progress = [];
    const r = await s.client.upload(s.file('big.mov', bytes), { onProgress: (n) => progress.push(n) });
    assert.deepEqual(progress, [400, 800, 1000]);
    assert.equal(s.requests.filter((q) => q.url.includes('action=part')).length, 3);
    assert.equal(s.bucket.uploads.size, 0, '分割の途中が残っていない');
    const res = await s.get(r.url);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  } finally {
    s.cleanup();
  }
});

test('動画のシーク: Range で一部だけ返す（206）', async () => {
  const s = setup();
  try {
    const bytes = crypto.randomBytes(1000);
    const r = await s.client.upload(s.file('v.mp4', bytes));
    const res = await s.get(r.url, { range: 'bytes=100-199' });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 100-199/1000');
    assert.equal(res.headers.get('content-length'), '100');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.subarray(100, 200));

    const head = await s.fetchImpl(r.url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '1000');
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
  } finally {
    s.cleanup();
  }
});

test('1 時間を過ぎたリンクは 410 で、中身を返さない', async () => {
  const s = setup();
  try {
    const r = await s.client.upload(s.file('a.mp4', Buffer.from('x')));
    s.advance(3600 * 1000 + 1000);
    const res = await s.get(r.url);
    assert.equal(res.status, 410);
  } finally {
    s.cleanup();
  }
});

test('定期実行で、上げてから 1 時間を過ぎたものだけ消える', async () => {
  const s = setup();
  try {
    const old = await s.client.upload(s.file('old.mp4', Buffer.from('o')));
    s.advance(30 * 60 * 1000);
    const fresh = await s.client.upload(s.file('fresh.mp4', Buffer.from('f')));
    s.advance(31 * 60 * 1000); // old は 61 分、fresh は 31 分
    const deleted = await sweep(s.env, 1_800_000_000_000 + 61 * 60 * 1000);
    assert.equal(deleted, 1);
    assert.deepEqual([...s.bucket.objects.keys()], [fresh.key]);
    assert.ok(!s.bucket.objects.has(old.key));
  } finally {
    s.cleanup();
  }
});

test('署名の無い・書き換えた URL では、取り出しも上げも消しもできない', async () => {
  const s = setup();
  try {
    const r = await s.client.upload(s.file('a.mp4', Buffer.from('secret')));
    const plain = new URL(r.url);
    plain.search = '';
    assert.equal((await s.get(plain.toString())).status, 403);

    const other = new URL(r.url);
    other.pathname = other.pathname.replace('a.mp4', 'b.mp4');
    assert.equal((await s.get(other.toString())).status, 403);

    // 取り出し用のリンクで上書き・削除はできない
    assert.equal((await s.fetchImpl(r.url, { method: 'PUT', body: 'evil' })).status, 403);
    assert.equal((await s.fetchImpl(r.url, { method: 'DELETE' })).status, 403);
    assert.equal(s.bucket.objects.size, 1);

    // 形の違うキー・パスは 400 / 404
    assert.equal((await s.get(`${BASE}/f/not-hex/x`)).status, 400);
    assert.equal((await s.get(`${BASE}/f/0123456789abcdef/a/b`)).status, 400, '名前に / を含められない');
    assert.equal((await s.get(`${BASE}/f/../x`)).status, 404, '.. は URL の時点で消える');
    assert.equal((await s.get(`${BASE}/other`)).status, 404);
  } finally {
    s.cleanup();
  }
});

test('上げる途中で失敗したら、分割を取り消して理由を返す', async () => {
  const s = setup({ partBytes: 400 });
  try {
    const bucket = s.env.BUCKET;
    const resume = bucket.resumeMultipartUpload.bind(bucket);
    bucket.resumeMultipartUpload = (key, id) => {
      const u = resume(key, id);
      return { ...u, uploadPart: async (n, body) => (n === 2 ? Promise.reject(new Error('boom')) : u.uploadPart(n, body)) };
    };
    // Worker の例外は 500 になる（本物の Workers と同じく）
    const handleWith500 = s.fetchImpl;
    const client = createLinkClient({
      base: BASE,
      secret: SECRET,
      partBytes: 400,
      sleep: async () => {},
      now: () => 1_800_000_000_000,
      fetchImpl: async (url, init) => {
        try {
          return await handleWith500(url, init);
        } catch {
          return new Response('error', { status: 500 });
        }
      },
    });
    await assert.rejects(client.upload(s.file('x.mp4', crypto.randomBytes(1000))), /HTTP 500/);
    assert.equal(bucket.uploads.size, 0, '途中の分割を取り消している');
    assert.equal(bucket.objects.size, 0);
  } finally {
    s.cleanup();
  }
});

test('一時的な失敗（5xx）は送り直し、4xx は送り直さない', async () => {
  let calls = 0;
  const flaky = createLinkClient({
    base: BASE,
    secret: SECRET,
    sleep: async () => {},
    fetchImpl: async () => (++calls < 3 ? new Response('busy', { status: 503 }) : new Response('{}', { status: 200 })),
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-'));
  try {
    const p = path.join(dir, 'a.bin');
    fs.writeFileSync(p, 'a');
    await flaky.upload({ path: p, name: 'a.bin', size: 1 });
    assert.equal(calls, 3);

    calls = 0;
    const denied = createLinkClient({ base: BASE, secret: SECRET, sleep: async () => {}, fetchImpl: async () => (calls++, new Response('no', { status: 403 })) });
    await assert.rejects(denied.upload({ path: p, name: 'a.bin', size: 1 }), /HTTP 403/);
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('表示してよい種類だけ inline、HTML などはダウンロードさせる', () => {
  assert.match(disposition('video/mp4', 'a.mp4'), /^inline/);
  assert.match(disposition('image/png', 'a.png'), /^inline/);
  assert.match(disposition('text/html', 'a.html'), /^attachment/);
  assert.match(disposition('image/svg+xml', 'a.svg'), /^attachment/);
  assert.match(disposition('video/mp4', '動画.mp4'), /filename\*=UTF-8''%E5%8B%95%E7%94%BB\.mp4/);
  assert.equal(contentTypeOf('A.MP4'), 'video/mp4');
  assert.equal(contentTypeOf('x.unknown'), 'application/octet-stream');
});

test('rangeOf: 全体を指す範囲は null、末尾指定も扱う', () => {
  assert.equal(rangeOf({ size: 10 }), null);
  assert.equal(rangeOf({ size: 10, range: { offset: 0, length: 10 } }), null);
  assert.deepEqual(rangeOf({ size: 10, range: { offset: 2, length: 3 } }), { start: 2, end: 4 });
  assert.deepEqual(rangeOf({ size: 10, range: { suffix: 4 } }), { start: 6, end: 9 });
});

test('loadLinkSettings: 揃っていれば読み、足りなければ null', () => {
  const read = (obj) => () => JSON.stringify(obj);
  const secret = 'a'.repeat(64);
  assert.deepEqual(loadLinkSettings('d', { readFile: read({ url: 'https://x.workers.dev', secret }) }), { url: 'https://x.workers.dev', secret });
  assert.equal(loadLinkSettings('d', { readFile: read({ url: 'http://x', secret }) }), null);
  assert.equal(loadLinkSettings('d', { readFile: read({ url: 'https://x', secret: 'short' }) }), null);
  assert.equal(loadLinkSettings('d', { readFile: () => { throw new Error('ENOENT'); } }), null);
});

// ---- 利用者 → PC（受け取り箱） ----

/** アップロード用のページがするのと同じ呼び出しで、1 ファイル上げる */
async function pageUpload(s, pageUrl, name, bytes, { partBytes = 400 } = {}) {
  const page = new URL(pageUrl);
  const id = page.pathname.split('/')[2];
  const call = async (method, params, body, headers) => {
    const q = new URLSearchParams({ ...params, exp: page.searchParams.get('exp'), token: page.searchParams.get('sig') });
    return s.fetchImpl(`${BASE}/u/${id}/${encodeURIComponent(name)}?${q}`, { method, body, headers });
  };
  const created = await call('POST', { action: 'create' }, null, { 'content-type': 'video/mp4' });
  if (!created.ok) return created;
  const { uploadId } = await created.json();
  const parts = [];
  for (let off = 0, n = 1; off < bytes.length; off += partBytes, n += 1) {
    const res = await call('PUT', { action: 'part', uploadId, partNumber: String(n) }, bytes.subarray(off, off + partBytes));
    if (!res.ok) return res;
    parts.push(await res.json());
  }
  return call('POST', { action: 'complete', uploadId }, JSON.stringify({ parts }), { 'content-type': 'application/json' });
}

test('受け取り箱: ページを出し、ページから上げたものを Bot が一覧して PC に取り出し、消す', async () => {
  const s = setup();
  try {
    const inbox = await s.client.createInbox();
    assert.match(inbox.id, /^[0-9a-f]{16}$/);
    const pageRes = await s.get(inbox.url);
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.headers.get('content-type'), /text\/html/);
    assert.match(await pageRes.text(), /PC へファイルを送る/);

    assert.deepEqual(await s.client.listInbox(inbox.id), [], 'まだ何も無い');
    const bytes = crypto.randomBytes(1000);
    assert.equal((await pageUpload(s, inbox.url, '旅行 動画.mp4', bytes)).status, 200);

    const items = await s.client.listInbox(inbox.id);
    assert.deepEqual(items.map((i) => [i.name, i.size]), [['旅行 動画.mp4', 1000]]);

    const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-')), 'got.mp4');
    await s.client.download(items[0].key, dest);
    assert.deepEqual(fs.readFileSync(dest), bytes);
    assert.equal(fs.existsSync(`${dest}.part`), false);
    await s.client.remove(items[0].key);
    assert.deepEqual(await s.client.listInbox(inbox.id), []);
  } finally {
    s.cleanup();
  }
});

test('受け取り箱: ページの token では、ほかの箱・一覧・取り出し・削除はできない', async () => {
  const s = setup();
  try {
    const a = await s.client.createInbox();
    const b = await s.client.createInbox();
    await pageUpload(s, b.url, 'b.mp4', Buffer.from('b'));
    const pa = new URL(a.url);
    const tokenQuery = `exp=${pa.searchParams.get('exp')}&token=${pa.searchParams.get('sig')}`;

    // a の token で b の箱に上げる
    const ida = a.id;
    const idb = b.id;
    assert.equal((await s.fetchImpl(`${BASE}/u/${idb}/x.mp4?action=create&${tokenQuery}`, { method: 'POST' })).status, 403);
    // a の token（= ページの sig）で一覧・取り出し・削除
    assert.equal((await s.get(`${BASE}/list/in/${idb}?exp=${pa.searchParams.get('exp')}&sig=${pa.searchParams.get('sig')}`)).status, 403);
    assert.equal((await s.get(`${BASE}/f/in/${idb}/b.mp4?exp=${pa.searchParams.get('exp')}&sig=${pa.searchParams.get('sig')}`)).status, 403);
    assert.equal((await s.fetchImpl(`${BASE}/f/in/${idb}/b.mp4?exp=${pa.searchParams.get('exp')}&sig=${pa.searchParams.get('sig')}`, { method: 'DELETE' })).status, 403);
    // token が無い・書き換えた
    assert.equal((await s.fetchImpl(`${BASE}/u/${ida}/x.mp4?action=create&exp=${pa.searchParams.get('exp')}`, { method: 'POST' })).status, 403);
    assert.equal((await s.fetchImpl(`${BASE}/u/${ida}/x.mp4?action=create&exp=9999999999&token=${pa.searchParams.get('sig')}`, { method: 'POST' })).status, 403);
    assert.equal(s.bucket.objects.size, 1);
  } finally {
    s.cleanup();
  }
});

test('受け取り箱: 1 時間を過ぎたページは開けず、上げられない', async () => {
  const s = setup();
  try {
    const inbox = await s.client.createInbox();
    s.advance(3601 * 1000);
    assert.equal((await s.get(inbox.url)).status, 410);
    assert.equal((await pageUpload(s, inbox.url, 'late.mp4', Buffer.from('x'))).status, 410);
  } finally {
    s.cleanup();
  }
});

test('受け取り箱: 10 件まで、1 ファイル 2GB（41 分割）まで、名前にパスは使えない', async () => {
  const s = setup();
  try {
    const inbox = await s.client.createInbox();
    for (let i = 0; i < 10; i += 1) assert.equal((await pageUpload(s, inbox.url, `${i}.jpg`, Buffer.from('x'))).status, 200);
    const eleventh = await pageUpload(s, inbox.url, '10.jpg', Buffer.from('x'));
    assert.equal(eleventh.status, 409);

    const other = await s.client.createInbox();
    const page = new URL(other.url);
    const q = `exp=${page.searchParams.get('exp')}&token=${page.searchParams.get('sig')}`;
    const { uploadId } = await (await s.fetchImpl(`${BASE}/u/${other.id}/big.mp4?action=create&${q}`, { method: 'POST' })).json();
    assert.equal((await s.fetchImpl(`${BASE}/u/${other.id}/big.mp4?action=part&uploadId=${uploadId}&partNumber=42&${q}`, { method: 'PUT', body: 'x' })).status, 400);
    assert.equal((await s.fetchImpl(`${BASE}/u/${other.id}/${encodeURIComponent(`..${String.fromCharCode(92)}evil.exe`)}?action=create&${q}`, { method: 'POST' })).status, 400);
    assert.equal((await s.fetchImpl(`${BASE}/u/${other.id}/a/b.mp4?action=create&${q}`, { method: 'POST' })).status, 400);
  } finally {
    s.cleanup();
  }
});
