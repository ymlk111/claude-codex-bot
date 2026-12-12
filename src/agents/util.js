import path from 'node:path';

/** 文字数を超えたら末尾を … にする */
export function truncate(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** 最初の1行だけを取り出して短くする */
export function oneLine(text, max = 100) {
  const first = String(text ?? '').trim().split(/\r?\n/)[0] ?? '';
  return truncate(first.trim(), max);
}

/** cwd 配下のパスなら相対パスに、それ以外はそのまま */
export function shortPath(file, cwd) {
  if (!file) return '';
  if (!cwd) return String(file);
  const rel = path.relative(cwd, String(file));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return String(file);
  return rel;
}

/** エージェントに最初に伝える運用上の注意（Discord からは確認ダイアログに答えられない） */
export const DISCORD_HINT =
  'あなたはユーザーの自宅PCで動いており、ユーザーはDiscordから指示を出しています。' +
  'ユーザーは途中の確認に答えられないので、取り返しのつかない操作（大量削除、git push --force、本番環境への反映など）は実行せず、最終回答で確認を求めてください。' +
  '最終回答はDiscordで読みやすい簡潔なMarkdownで書いてください。' +
  'ユーザーにファイルを渡したいときは、作業フォルダ直下の `_send` フォルダに置いてください（作業の最後に送られます。10件まで。' +
  '10MBまではDiscordに添付、それより大きいもの（動画など。2GBまで）は1時間だけ有効なダウンロードリンクになります。' +
  '送ったファイルは `_send/_sent` に移して残ります）。';
