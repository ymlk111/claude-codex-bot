import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectOutgoing, markSent, safeFileName, saveAttachments, withAttachmentNote } from '../src/attachments.js';

const tmpDir = () => fs.mkdtemp(path.join(os.tmpdir(), 'ccbot-files-'));

/** url をそのまま中身として返すフェイク */
const fakeFetch = async (url) => ({ ok: true, arrayBuffer: async () => Buffer.from(`body:${url}`) });

const attachment = (name, { url = `https://cdn/${name}`, size = 10 } = {}) => ({ name, url, size });

test('safeFileName: パス区切りや使えない文字を落とす', () => {
  assert.equal(safeFileName('report.pdf'), 'report.pdf');
  assert.equal(safeFileName('report-2026 勤怠 (1).xlsx'), 'report-2026 勤怠 (1).xlsx', 'ハイフン・空白・日本語は残す');
  assert.equal(safeFileName('../../etc/passwd'), 'passwd', '上の階層へ逃がさない');
  assert.equal(safeFileName('C:\\win\\evil.txt'), 'evil.txt');
  assert.equal(safeFileName('a<b>c:d|e?f*.txt'), 'a_b_c_d_e_f_.txt');
  assert.equal(safeFileName('...'), 'file', '名前が無くなったら既定の名前');
  assert.equal(safeFileName(null), 'file');
});

test('safeFileName: 長すぎる名前は拡張子を残して短くする', () => {
  const name = `${'あ'.repeat(300)}.png`;
  const safe = safeFileName(name);
  assert.ok(safe.length <= 120);
  assert.ok(safe.endsWith('.png'));
});

test('saveAttachments: ダウンロードして保存し、同名は番号を足す', async () => {
  const dir = await tmpDir();
  const { saved, skipped } = await saveAttachments([attachment('a.txt'), attachment('a.txt')], { dir, fetchImpl: fakeFetch });

  assert.equal(skipped.length, 0);
  assert.deepEqual(saved.map((f) => f.name), ['a.txt', 'a-1.txt']);
  assert.equal(await fs.readFile(saved[0].path, 'utf8'), 'body:https://cdn/a.txt');
  assert.ok(saved[0].path.startsWith(dir), '指定フォルダの中に保存する');
});

test('saveAttachments: 大きすぎるもの・多すぎるものは理由つきで飛ばす', async () => {
  const dir = await tmpDir();
  const many = Array.from({ length: 12 }, (_, i) => attachment(`f${i}.txt`));
  const { saved, skipped } = await saveAttachments([attachment('big.zip', { size: 99 }), ...many], {
    dir,
    fetchImpl: fakeFetch,
    maxBytes: 50,
    maxFiles: 3,
  });

  // 先に来た 3 件だけを見るので、その中の big.zip が外れて 2 件になる
  assert.deepEqual(saved.map((f) => f.name), ['f0.txt', 'f1.txt']);
  assert.ok(skipped.some((s) => s.name === 'big.zip' && /大きすぎます/.test(s.reason)));
  assert.ok(skipped.some((s) => /3 件まで/.test(s.reason)));
});

test('saveAttachments: 取得に失敗したものだけ飛ばし、ほかは保存する', async () => {
  const dir = await tmpDir();
  const fetchImpl = async (url) => (url.includes('ng') ? { ok: false, status: 404 } : fakeFetch(url));
  const { saved, skipped } = await saveAttachments([attachment('ng.txt'), attachment('ok.txt')], { dir, fetchImpl });

  assert.deepEqual(saved.map((f) => f.name), ['ok.txt']);
  assert.match(skipped[0].reason, /HTTP 404/);
});

test('withAttachmentNote: 保存先をプロンプトの後ろに足す', () => {
  const saved = [{ name: 'a.txt', path: 'C:\\up\\a.txt', size: 1 }];
  const text = withAttachmentNote('これ読んで', saved);
  assert.match(text, /^これ読んで/);
  assert.match(text, /C:\\up\\a\.txt/);
  assert.equal(withAttachmentNote('そのまま', []), 'そのまま', '添付が無ければ変えない');
});

test('collectOutgoing: _send の中のファイルだけを集める', async () => {
  const cwd = await tmpDir();
  const send = path.join(cwd, '_send');
  await fs.mkdir(path.join(send, '_sent'), { recursive: true });
  await fs.writeFile(path.join(send, 'b.txt'), 'bb');
  await fs.writeFile(path.join(send, 'a.txt'), 'a');
  await fs.writeFile(path.join(send, '_sent', 'old.txt'), 'old');

  const { files, skipped } = await collectOutgoing(cwd);
  assert.deepEqual(files.map((f) => f.name), ['a.txt', 'b.txt'], '名前順・サブフォルダは見ない');
  assert.equal(skipped.length, 0);
});

test('collectOutgoing: _send が無ければ空で返す', async () => {
  const { files, skipped } = await collectOutgoing(await tmpDir());
  assert.deepEqual(files, []);
  assert.deepEqual(skipped, []);
});

test('collectOutgoing: 上限を超えたものは理由つきで外す', async () => {
  const cwd = await tmpDir();
  const send = path.join(cwd, '_send');
  await fs.mkdir(send, { recursive: true });
  await fs.writeFile(path.join(send, 'big.bin'), 'x'.repeat(100));
  await fs.writeFile(path.join(send, 'ok.txt'), 'x');

  const { files, skipped } = await collectOutgoing(cwd, { maxBytes: 10 });
  assert.deepEqual(files.map((f) => f.name), ['ok.txt']);
  assert.match(skipped[0].reason, /大きすぎます/);
});

test('markSent: 送れたものを _send/_sent へ移す（消さない）', async () => {
  const cwd = await tmpDir();
  const send = path.join(cwd, '_send');
  await fs.mkdir(send, { recursive: true });
  await fs.writeFile(path.join(send, 'a.txt'), 'a');

  const { files } = await collectOutgoing(cwd);
  await markSent(files);

  assert.deepEqual(await fs.readdir(send), ['_sent']);
  assert.deepEqual(await fs.readdir(path.join(send, '_sent')), ['a.txt']);
  assert.deepEqual((await collectOutgoing(cwd)).files, [], '二度は送らない');
});

test('markSent: 同じ名前を続けて送っても上書きしない', async () => {
  const cwd = await tmpDir();
  const send = path.join(cwd, '_send');
  await fs.mkdir(send, { recursive: true });

  await fs.writeFile(path.join(send, 'a.txt'), '1回目');
  await markSent((await collectOutgoing(cwd)).files);
  await fs.writeFile(path.join(send, 'a.txt'), '2回目');
  await markSent((await collectOutgoing(cwd)).files);

  const sent = await fs.readdir(path.join(send, '_sent'));
  assert.deepEqual(sent.sort(), ['a-1.txt', 'a.txt']);
});

test('collectOutgoing: リンクが使えるなら、添付の上限を超えたものは large に分ける', async () => {
  const cwd = await tmpDir();
  const send = path.join(cwd, '_send');
  await fs.mkdir(send, { recursive: true });
  await fs.writeFile(path.join(send, 'a-small.txt'), 'x');
  await fs.writeFile(path.join(send, 'b-movie.mp4'), 'x'.repeat(50));
  await fs.writeFile(path.join(send, 'c-huge.mp4'), 'x'.repeat(500));

  const { files, large, skipped } = await collectOutgoing(cwd, { maxBytes: 10, linkMaxBytes: 100 });
  assert.deepEqual(files.map((f) => f.name), ['a-small.txt']);
  assert.deepEqual(large.map((f) => f.name), ['b-movie.mp4']);
  assert.deepEqual(skipped.map((f) => f.name), ['c-huge.mp4']);
  assert.match(skipped[0].reason, /リンク/);
});

test('collectOutgoing: リンクが使えなければ、超えたものは理由つきで外す', async () => {
  const cwd = await tmpDir();
  const send = path.join(cwd, '_send');
  await fs.mkdir(send, { recursive: true });
  await fs.writeFile(path.join(send, 'movie.mp4'), 'x'.repeat(50));
  const { large, skipped } = await collectOutgoing(cwd, { maxBytes: 10 });
  assert.deepEqual(large, []);
  assert.match(skipped[0].reason, /未設定/);
});

test('collectOutgoing: 件数の上限は添付とリンクを合わせて数える', async () => {
  const cwd = await tmpDir();
  const send = path.join(cwd, '_send');
  await fs.mkdir(send, { recursive: true });
  for (const n of ['1', '2', '3']) await fs.writeFile(path.join(send, `${n}.bin`), n === '2' ? 'x'.repeat(50) : 'x');
  const { files, large, skipped } = await collectOutgoing(cwd, { maxBytes: 10, linkMaxBytes: 100, maxFiles: 2 });
  assert.equal(files.length + large.length, 2);
  assert.deepEqual(skipped.map((s) => s.name), ['3.bin']);
});

test('markSent: 移した先（PC に残る場所）を返す', async () => {
  const cwd = await tmpDir();
  const send = path.join(cwd, '_send');
  await fs.mkdir(send, { recursive: true });
  await fs.writeFile(path.join(send, 'a.txt'), '1');
  await markSent((await collectOutgoing(cwd)).files);
  await fs.writeFile(path.join(send, 'a.txt'), '2');
  const moved = await markSent((await collectOutgoing(cwd)).files);
  assert.deepEqual(moved.map((m) => m.savedPath), [path.join(send, '_sent', 'a-1.txt')]);
  assert.equal(await fs.readFile(moved[0].savedPath, 'utf8'), '2');
});
