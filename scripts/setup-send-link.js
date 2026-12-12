// 大きいファイルをリンクで送る仕組みを Cloudflare に用意する（何度実行しても同じ結果になる）。
//
//   1. R2 バケット codex-bot-send を作る（あれば何もしない）
//   2. バケットに「1 日で消す」ルールを付ける（Worker の定期実行が 1 時間で消すが、止まったときの保険）
//   3. 署名の鍵を作る（data/send-link.json にあればそれを使う）
//   4. Worker（worker/）をデプロイし、鍵を Worker の secret に入れる
//   5. data/send-link.json に接続先と鍵を保存する（.env は使わない。data/ は .gitignore 済み）
//   6. 実物で上げて・取り出して・消して確かめる
//
// 使い方（wrangler にログインしてある環境で）:
//   set WRANGLER=C:\path\to\node_modules\wrangler\bin\wrangler.js
//   set XDG_CONFIG_HOME=...（Claude デスクトップアプリでログインした場合。README 参照）
//   node scripts/setup-send-link.js
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLinkClient, loadLinkSettings } from '../src/sendLink.js';

const BUCKET = 'codex-bot-send';
const RULE = 'expire-after-1-day';
const ABORT_RULE = 'abort-incomplete-after-1-day';
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerDir = path.join(rootDir, 'worker');
const dataDir = path.join(rootDir, 'data');
const settingsFile = path.join(dataDir, 'send-link.json');

const wranglerJs = process.env.WRANGLER;
if (!wranglerJs || !fs.existsSync(wranglerJs)) {
  console.error('環境変数 WRANGLER に wrangler.js のパスを入れてください（例: ...\\node_modules\\wrangler\\bin\\wrangler.js）');
  process.exit(2);
}

/** wrangler を実行して出力を返す。失敗したら出力ごと例外にする */
function wrangler(args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [wranglerJs, ...args], {
      cwd: workerDir,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' },
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`wrangler ${args.join(' ')} が失敗しました (${code})\n${out}`))));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

const step = (msg) => console.log(`\n▶ ${msg}`);

step(`R2 バケット ${BUCKET}`);
const buckets = await wrangler(['r2', 'bucket', 'list']);
if (new RegExp(`^name:\\s+${BUCKET}$`, 'm').test(buckets)) console.log('  すでにあります');
else {
  await wrangler(['r2', 'bucket', 'create', BUCKET, '--location', 'apac']);
  console.log('  作りました（APAC）');
}

step('1 日で消すルール（保険）');
const rules = await wrangler(['r2', 'bucket', 'lifecycle', 'list', BUCKET]);
if (rules.includes(RULE)) console.log('  すでにあります');
else {
  await wrangler(['r2', 'bucket', 'lifecycle', 'add', BUCKET, RULE, '', '--expire-days', '1', '--force']);
  console.log('  付けました');
}
// 途中でやめたアップロード（ブラウザを閉じたなど）は一覧に出ず、Worker の定期実行では消せない。既定の 7 日を 1 日に縮める
if (rules.includes(ABORT_RULE)) console.log('  途中でやめたアップロードを 1 日で消すルール: すでにあります');
else {
  await wrangler(['r2', 'bucket', 'lifecycle', 'add', BUCKET, ABORT_RULE, '', '--abort-multipart-days', '1', '--force']);
  console.log('  途中でやめたアップロードを 1 日で消すルール: 付けました');
}

step('署名の鍵');
let existing = null;
try {
  existing = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
} catch {
  /* 初回 */
}
const secret = typeof existing?.secret === 'string' && existing.secret.length >= 64 ? existing.secret : crypto.randomBytes(32).toString('hex');
console.log(existing?.secret === secret ? '  data/send-link.json の鍵を使います' : '  新しく作りました');

step('Worker をデプロイ');
const deployed = await wrangler(['deploy', '--config', 'wrangler.jsonc']);
const url = deployed.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/)?.[0];
if (!url) throw new Error(`デプロイ先の URL が出力に見つかりません:\n${deployed}`);
console.log(`  ${url}`);

step('鍵を Worker の secret に入れる');
await wrangler(['secret', 'put', 'LINK_SECRET', '--config', 'wrangler.jsonc'], { input: secret });
console.log('  入れました');

fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(settingsFile, `${JSON.stringify({ url, secret, bucket: BUCKET, worker: 'codex-bot-send', updatedAt: new Date().toISOString() }, null, 2)}\n`);
console.log(`  保存しました: ${settingsFile}`);

step('実物で確かめる');
const settings = loadLinkSettings(dataDir);
const client = createLinkClient({ base: settings.url, secret: settings.secret });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'send-link-check-'));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
try {
  for (const [name, size] of [['check-small.bin', 1024 * 1024], ['check-multipart.mp4', 55 * 1024 * 1024]]) {
    const bytes = crypto.randomBytes(size);
    const file = path.join(tmp, name);
    fs.writeFileSync(file, bytes);
    const started = Date.now();
    // secret の反映に数秒かかることがあるので、403 のあいだは待って送り直す
    let r;
    for (let i = 0; ; i += 1) {
      try {
        r = await client.upload({ path: file, name, size });
        break;
      } catch (err) {
        if (!/HTTP 403/.test(err.message) || i >= 10) throw err;
        await new Promise((res) => setTimeout(res, 3000));
      }
    }
    const up = ((Date.now() - started) / 1000).toFixed(1);
    const got = Buffer.from(await (await fetch(r.url)).arrayBuffer());
    const part = await fetch(r.url, { headers: { range: 'bytes=10-19' } });
    const partBytes = Buffer.from(await part.arrayBuffer());
    const tampered = new URL(r.url);
    tampered.searchParams.set('exp', String(r.expiresAt + 3600));
    const denied = (await fetch(tampered)).status;
    console.log(
      `  ${name}: ${(size / 1024 / 1024).toFixed(0)}MB 上げ ${up}秒 / 取り出し ${sha(got) === sha(bytes) ? '一致' : '不一致!'} / ` +
        `Range ${part.status} ${partBytes.equals(bytes.subarray(10, 20)) ? '一致' : '不一致!'} / 期限の書き換え ${denied}`,
    );
    await client.remove(r.key);
    console.log(`  ${name}: 消しました（取り出すと ${(await fetch(r.url)).status}）`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log('\n完了。Bot を起動し直すと、10MB を超えるファイルがリンクで送られます。');
