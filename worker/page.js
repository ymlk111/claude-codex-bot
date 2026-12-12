// /upload で出すアップロード用のページ。スマホのブラウザで開いて、ファイルを選んで送る。
// ページに埋めるのは id・期限・token（どれも 16 進数か数字）だけ。

/** 1 回に送る大きさ（Workers の本文の上限 100MB より小さく。R2 は最後以外を同じ大きさにする必要がある） */
export const PAGE_PART_BYTES = 50 * 1024 * 1024;

/**
 * @param {{ id: string, exp: string, token: string }} p
 * @returns {string}
 */
export function uploadPage({ id, exp, token }) {
  const data = JSON.stringify({ id, exp, token, partBytes: PAGE_PART_BYTES }).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>PC へファイルを送る</title>
<style>
  :root { color-scheme: light dark; --accent: #5865f2; --muted: #8a8f98; --line: #8884; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 16px/1.6 system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif; }
  main { max-width: 34rem; margin: 0 auto; padding: 1.5rem 1.1rem 3rem; }
  h1 { font-size: 1.3rem; margin: 0 0 .25rem; }
  .sub { color: var(--muted); font-size: .9rem; margin: 0 0 1.25rem; }
  label.pick { display: block; border: 2px dashed var(--line); border-radius: 14px; padding: 2rem 1rem; text-align: center; cursor: pointer; }
  label.pick strong { display: block; font-size: 1.05rem; }
  label.pick span { color: var(--muted); font-size: .85rem; }
  input[type=file] { display: none; }
  button { width: 100%; margin-top: 1rem; padding: .9rem; border: 0; border-radius: 12px; background: var(--accent); color: #fff; font-size: 1rem; font-weight: 600; }
  button:disabled { opacity: .45; }
  ul { list-style: none; padding: 0; margin: 1.25rem 0 0; }
  li { padding: .7rem 0; border-top: 1px solid var(--line); }
  .row { display: flex; justify-content: space-between; gap: .75rem; font-size: .95rem; }
  .name { overflow-wrap: anywhere; }
  .size, .state { color: var(--muted); font-size: .85rem; white-space: nowrap; }
  progress { width: 100%; height: .5rem; margin-top: .35rem; accent-color: var(--accent); }
  .done .state { color: #2e9e5b; }
  .fail .state { color: #d4453b; }
  #msg { margin-top: 1rem; font-size: .95rem; }
</style>
</head>
<body>
<main>
  <h1>PC へファイルを送る</h1>
  <p class="sub" id="limit"></p>
  <label class="pick">
    <input type="file" id="files" multiple>
    <strong>ファイルを選ぶ</strong>
    <span>動画・写真など。1 ファイル 2GB まで、10 件まで</span>
  </label>
  <button id="send" disabled>送る</button>
  <ul id="list"></ul>
  <p id="msg"></p>
</main>
<script>
const D = ${data};
const MAX = 2 * 1024 * 1024 * 1024;
const $ = (id) => document.getElementById(id);
const mb = (n) => (n / 1024 / 1024).toFixed(1) + 'MB';
const until = new Date(Number(D.exp) * 1000);
$('limit').textContent = until.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) + ' まで使えます。送ったものは PC に保存され、Discord に通知が届きます。';

let picked = [];
$('files').addEventListener('change', (e) => {
  picked = [...e.target.files].slice(0, 10);
  $('list').innerHTML = '';
  for (const f of picked) {
    const li = document.createElement('li');
    li.innerHTML = '<div class="row"><span class="name"></span><span class="size"></span></div><progress max="1" value="0"></progress><div class="state">待機中</div>';
    li.querySelector('.name').textContent = f.name;
    li.querySelector('.size').textContent = mb(f.size);
    if (f.size > MAX) { li.className = 'fail'; li.querySelector('.state').textContent = '2GB を超えているので送れません'; }
    f.li = li;
    $('list').append(li);
  }
  $('send').disabled = !picked.some((f) => f.size <= MAX);
  $('msg').textContent = e.target.files.length > 10 ? '先頭の 10 件だけ送ります。' : '';
});

/** パス区切りや制御文字を外した名前 */
const safeName = (n) => (n.replace(/[\\/\\\\\\u0000-\\u001f]/g, '_').replace(/^[\\s.]+|[\\s.]+$/g, '') || 'file').slice(0, 200);

async function call(method, name, params, body, headers) {
  const q = new URLSearchParams({ ...params, exp: D.exp, token: D.token });
  const url = '/u/' + D.id + '/' + encodeURIComponent(name) + '?' + q;
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(url, { method, body, headers });
      if (res.ok) return res;
      last = new Error((await res.text()) || ('HTTP ' + res.status));
      // 期限切れ・件数超過などは送り直しても通らない
      if (res.status < 500 && res.status !== 429) { last.permanent = true; throw last; }
    } catch (err) {
      if (err.permanent) throw err;
      last = err; // 通信の切断など。間をあけて送り直す
    }
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  throw last;
}

async function sendOne(f) {
  const st = f.li.querySelector('.state');
  const bar = f.li.querySelector('progress');
  const name = safeName(f.name);
  const type = f.type || 'application/octet-stream';
  st.textContent = '送信中…';
  const { uploadId } = await (await call('POST', name, { action: 'create' }, null, { 'content-type': type })).json();
  const parts = [];
  try {
    for (let off = 0, n = 1; off < f.size || n === 1; off += D.partBytes, n++) {
      const blob = f.slice(off, Math.min(off + D.partBytes, f.size));
      const res = await call('PUT', name, { action: 'part', uploadId, partNumber: String(n) }, blob);
      parts.push(await res.json());
      bar.value = Math.min(off + D.partBytes, f.size) / (f.size || 1);
      st.textContent = '送信中… ' + Math.floor(bar.value * 100) + '%';
      if (f.size === 0) break;
    }
    await call('POST', name, { action: 'complete', uploadId }, JSON.stringify({ parts }), { 'content-type': 'application/json' });
  } catch (err) {
    call('POST', name, { action: 'abort', uploadId }).catch(() => {});
    throw err;
  }
  bar.value = 1;
  f.li.className = 'done';
  st.textContent = '✓ 送りました（PC が受け取ると Discord に通知が届きます）';
}

$('send').addEventListener('click', async () => {
  $('send').disabled = true;
  $('files').disabled = true;
  let ok = 0;
  for (const f of picked) {
    if (f.size > MAX) continue;
    try { await sendOne(f); ok++; }
    catch (err) { f.li.className = 'fail'; f.li.querySelector('.state').textContent = '送れませんでした: ' + err.message; }
  }
  $('msg').textContent = ok ? ok + ' 件送りました。このページは閉じて大丈夫です。' : '送れませんでした。';
});
</script>
</body>
</html>`;
}
