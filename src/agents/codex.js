// Codex (`codex exec --json`) の起動方法と出力の読み方。
import { DISCORD_HINT, oneLine, shortPath } from './util.js';

/** PowerShell / bash の包み（`powershell.exe -Command '...'` や `bash -lc '...'`）を外す */
export function unwrapShell(command) {
  const s = String(command ?? '').trim();
  const ps = s.match(/\s-Command\s+'([\s\S]*)'\s*$/i);
  if (ps) return ps[1].replace(/''/g, "'");
  const psDouble = s.match(/\s-Command\s+"([\s\S]*)"\s*$/i);
  if (psDouble) return psDouble[1];
  const sh = s.match(/^\S*(?:bash|sh|zsh)(?:\.exe)?\s+-l?c\s+'([\s\S]*)'\s*$/i);
  if (sh) return sh[1].replace(/'\\''/g, "'");
  return s;
}

const FILE_CHANGE_ICON = { add: '📝', update: '✏️', delete: '🗑️' };

// 毎回出るだけで実害のない Codex の注意書き。進捗欄には出さない
const IGNORED_WARNINGS = [/^Skill descriptions were shortened/i];

function warning(message) {
  const text = message ?? 'error';
  return IGNORED_WARNINGS.some((re) => re.test(text)) ? [] : [{ type: 'warning', text }];
}

function createParser({ cwd } = {}) {
  let lastMessage = '';
  return {
    parse(obj) {
      if (!obj || typeof obj !== 'object') return [];
      const item = obj.item ?? {};
      switch (obj.type) {
        case 'thread.started':
          return obj.thread_id ? [{ type: 'session', id: obj.thread_id }] : [];
        case 'item.started':
          if (item.type === 'command_execution') return [{ type: 'activity', text: `▶ ${oneLine(unwrapShell(item.command))}` }];
          if (item.type === 'mcp_tool_call') return [{ type: 'activity', text: `🔧 ${[item.server, item.tool].filter(Boolean).join('.')}` }];
          if (item.type === 'web_search') return [{ type: 'activity', text: `🌐 ${oneLine(item.query)}` }];
          if (item.type === 'todo_list') return [{ type: 'activity', text: '📋 TODO更新' }];
          return [];
        case 'item.completed':
          if (item.type === 'agent_message') {
            lastMessage = item.text ?? '';
            return lastMessage.trim() ? [{ type: 'message', text: lastMessage }] : [];
          }
          if (item.type === 'file_change') {
            return (item.changes ?? []).map((c) => ({ type: 'activity', text: `${FILE_CHANGE_ICON[c.kind] ?? '✏️'} ${shortPath(c.path, cwd)}` }));
          }
          if (item.type === 'command_execution' && typeof item.exit_code === 'number' && item.exit_code !== 0) {
            return [{ type: 'activity', text: `⚠️ 終了コード ${item.exit_code}: ${oneLine(unwrapShell(item.command), 80)}` }];
          }
          if (item.type === 'error') return warning(item.message);
          return [];
        case 'turn.completed':
          return [{ type: 'final', text: lastMessage, isError: false }];
        case 'turn.failed':
          return [{ type: 'final', text: obj.error?.message ?? 'Codex の実行に失敗しました', isError: true }];
        case 'error':
          return warning(obj.message);
        default:
          return [];
      }
    },
  };
}

function buildCommand({ prompt, resumeId, cwd, settings }) {
  const execArgs = ['exec'];
  if (resumeId) execArgs.push('resume');
  execArgs.push('--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox');
  if (settings.model) execArgs.push('-m', settings.model);
  // 工数は専用フラグがないので config の上書きで渡す（値は TOML として解釈される）
  if (settings.effort) execArgs.push('-c', `model_reasoning_effort="${settings.effort}"`);
  if (resumeId) execArgs.push(resumeId);
  execArgs.push('-'); // 指示は標準入力から読ませる

  // `codex exec resume` は -C を受け付けないので、作業フォルダは子プロセスの cwd で指定する
  const viaNode = /\.(c|m)?js$/i.test(settings.path);
  return {
    command: viaNode ? process.execPath : settings.path,
    args: viaNode ? [settings.path, ...execArgs] : execArgs,
    cwd,
    stdin: resumeId ? prompt : `${DISCORD_HINT}\n\n---\n\n${prompt}`,
    envOptions: { drop: ['CLAUDE_CODE_OAUTH_TOKEN'] },
  };
}

/**
 * コマンドの選択肢に出すモデル（`.env` の CODEX_MODELS で差し替え可）。
 * 旧世代（gpt-6.2-astra / gpt-6-sol / gpt-5.6-*）も使えるが、よく使うものだけを並べている。
 */
const MODELS = [
  'gpt-6.2-sol', // 最新の主力
  'gpt-6.3-astra', // 最上位。難しい作業向け（Codex CLI 0.177 以降が必要）
  'gpt-6.1-terra', // 画像の理解やブラウザ操作が得意
  'gpt-6-luna', // 速くて安い。簡単な作業向け
];
/** `model_reasoning_effort` に指定できる値 */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export const codex = { name: 'codex', label: 'Codex', models: MODELS, efforts: EFFORTS, buildCommand, createParser };
