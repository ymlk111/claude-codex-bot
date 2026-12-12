// 起動の入口。`npm start`（= node --env-file=.env src/index.js）で実行する。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, loadConfig } from './config.js';
import { SessionStore } from './sessions.js';
import { createBot } from './bot.js';
import { acquireLock } from './lock.js';
import { createLinkClient, loadLinkSettings } from './sendLink.js';

// 終了コード: 0 = 正常終了 / 2 = 設定エラー / 3 = 既に起動中（いずれも自動再起動しない）
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let config;
try {
  config = loadConfig({ rootDir });
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`設定エラー:\n${err.message}`);
    process.exit(2);
  }
  throw err;
}
for (const w of config.warnings) console.warn(`⚠ ${w}`);

const lock = await acquireLock(config.lockPort);
if (!lock) {
  console.error(`別の Bot がすでに起動しています（ポート ${config.lockPort} が使用中）。`);
  process.exit(3);
}

// scripts/stop-bot.ps1 が止める対象を見つけるための PID ファイル
const pidFile = path.join(config.dataDir, 'bot.pid');
fs.mkdirSync(config.dataDir, { recursive: true });
fs.writeFileSync(pidFile, String(process.pid));

const sessions = new SessionStore(path.join(config.dataDir, 'sessions.json'));
await sessions.load();

// 大きいファイルのリンク（data/send-link.json があるときだけ。作り方は scripts/setup-send-link.js）
const linkSettings = loadLinkSettings(config.dataDir);
const links = linkSettings ? createLinkClient({ base: linkSettings.url, secret: linkSettings.secret }) : null;
console.info(links ? `大きいファイルはリンクで送ります: ${new URL(linkSettings.url).host}` : '大きいファイルのリンクは未設定です（10MB を超えるものは送れません）');

const bot = createBot({ config, sessions, links });

let shuttingDown = false;
/**
 * 後片付けをしてから終了する。接続を閉じきる前に process.exit すると
 * Windows の Node が内部エラー（UV_HANDLE_CLOSING）で落ち、終了コードが変わってしまうため。
 */
async function shutdown(code, reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (reason) console.info(reason);
  bot.stopAll();
  await sessions.queue;
  await bot.client.destroy().catch(() => {});
  await new Promise((resolve) => lock.close(() => resolve()));
  fs.rmSync(pidFile, { force: true });
  process.exitCode = code;
  // 何かが残って自然終了しない場合の保険
  setTimeout(() => process.exit(code), 3000).unref();
}
process.on('SIGINT', () => void shutdown(0, 'SIGINT を受け取ったので終了します'));
process.on('SIGTERM', () => void shutdown(0, 'SIGTERM を受け取ったので終了します'));
process.on('unhandledRejection', (err) => console.error('unhandledRejection:', err));

console.info(`プロジェクト: ${Object.keys(config.projects).join(', ')}`);
try {
  await bot.start();
} catch (err) {
  // 設定の誤りは再起動しても直らないので終了コード 2 で止める（ネットワーク不調などは 1 で再起動させる）
  if (err.code === 'TokenInvalid') {
    await shutdown(2, 'DISCORD_TOKEN が正しくありません。Developer Portal > Bot > Reset Token で発行し直して .env に貼ってください。');
  } else if (err.code === 'DisallowedIntents' || /disallowed intents/i.test(err.message)) {
    await shutdown(2, 'Developer Portal > Bot で「MESSAGE CONTENT INTENT」をオンにしてください。');
  } else {
    console.error('Discord への接続に失敗しました:', err);
    await shutdown(1);
  }
}
