// Discord に出す文面の組み立て。
import { truncate, oneLine } from './agents/util.js';

export { truncate, oneLine };

/** Discord の1メッセージの上限は 2000 文字。余裕を持たせて既定 1900 */
export const SAFE_LIMIT = 1900;

const FENCE = /^\s*```/;

/**
 * 長文を上限以内に分割する。行単位で区切り、コードブロックの途中で切れた場合は
 * いったん閉じて次のメッセージで同じ言語指定で開き直す。
 */
export function splitMessage(text, limit = SAFE_LIMIT) {
  const src = String(text ?? '').replace(/\r\n/g, '\n');
  if (!src.trim()) return [];
  if (src.length <= limit) return [src];

  const reserve = 8; // 閉じフェンス "\n```" 用の余裕
  const pieceMax = limit - reserve - 24; // 開き直しフェンス（```lang）を付けても収まる長さ
  const pieces = [];
  for (const line of src.split('\n')) {
    if (line.length <= pieceMax) pieces.push(line);
    else for (let i = 0; i < line.length; i += pieceMax) pieces.push(line.slice(i, i + pieceMax));
  }

  const chunks = [];
  let cur = '';
  let started = false; // cur に1行以上入っているか（空行だけのケースと区別する）
  let fence = null; // 開いているコードブロックの開始行（例: "```js"）

  const flush = () => {
    chunks.push(fence ? `${cur}\n\`\`\`` : cur);
    cur = fence ?? '';
    started = Boolean(fence);
  };

  for (const line of pieces) {
    const isFence = FENCE.test(line);
    const candidate = started ? `${cur}\n${line}` : line;
    const closingFits = isFence && fence && candidate.length <= limit;
    if (candidate.length <= limit - reserve || closingFits) {
      cur = candidate;
    } else {
      flush();
      cur = started ? `${cur}\n${line}` : line;
    }
    started = true;
    if (isFence) fence = fence ? null : line.trim();
  }
  if (started && cur.trim() && cur !== fence) chunks.push(cur);
  return chunks;
}

/** 経過時間を「1分23秒」形式にする */
export function formatDuration(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分${sec % 60}秒`;
  return `${Math.floor(min / 60)}時間${min % 60}分`;
}

/** スレッド名（最大 100 文字、改行なし） */
export function threadName(label, project, prompt) {
  const head = `${label}・${project}: `;
  return truncate(head + String(prompt ?? '').replace(/\s+/g, ' ').trim(), 100);
}

const STATUS_HEAD = {
  running: (label) => `⏳ **${label}** が作業中…`,
  success: (label) => `✅ **${label}** 完了`,
  error: (label) => `❌ **${label}** エラー`,
  stopped: (label) => `⏹ **${label}** 中断しました`,
  timeout: (label, t) => `⏱ **${label}** タイムアウト（${t}分）`,
};

/**
 * 進捗メッセージの本文。直近 10 件の操作をコードブロックで表示する。
 * @param {{ label: string, activities: string[], total: number, elapsedMs: number, status: string, timeoutMinutes?: number }} p
 */
export function renderProgress({ label, activities, total, elapsedMs, status, timeoutMinutes }) {
  const head = (STATUS_HEAD[status] ?? STATUS_HEAD.running)(label, timeoutMinutes);
  const lines = [`${head}（${formatDuration(elapsedMs)}）`];
  if (total > 0) {
    const recent = activities.slice(-10).map((a) => truncate(a.replace(/```/g, "'''"), 110));
    lines.push(`操作 ${total}件${total > recent.length ? `（直近${recent.length}件）` : ''}`);
    lines.push('```', ...recent, '```');
  }
  return lines.join('\n');
}
