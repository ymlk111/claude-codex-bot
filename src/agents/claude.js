// Claude Code (`claude -p --output-format stream-json`) の起動方法と出力の読み方。
import { DISCORD_HINT, oneLine, shortPath } from './util.js';

function describeTool(name, input = {}, cwd) {
  const p = (f) => shortPath(f, cwd);
  switch (name) {
    case 'Read':
      return `📖 ${p(input.file_path)}`;
    case 'Edit':
    case 'MultiEdit':
      return `✏️ ${p(input.file_path)}`;
    case 'NotebookEdit':
      return `✏️ ${p(input.notebook_path)}`;
    case 'Write':
      return `📝 ${p(input.file_path)}`;
    case 'Bash':
    case 'PowerShell':
      return `▶ ${oneLine(input.command)}`;
    case 'Grep':
    case 'Glob':
      return `🔍 ${oneLine(input.pattern)}`;
    case 'WebFetch':
      return `🌐 ${oneLine(input.url)}`;
    case 'WebSearch':
      return `🌐 ${oneLine(input.query)}`;
    case 'Task':
    case 'Agent':
      return `🤖 ${oneLine(input.description || 'サブエージェント')}`;
    case 'TodoWrite':
    case 'TaskCreate':
    case 'TaskUpdate':
      return '📋 TODO更新';
    default:
      return `🔧 ${name}`;
  }
}

function createParser({ cwd } = {}) {
  return {
    /** stream-json の1行（パース済み）を正規化イベントの配列にする */
    parse(obj) {
      if (!obj || typeof obj !== 'object') return [];
      if (obj.type === 'system' && obj.subtype === 'init' && obj.session_id) {
        return [{ type: 'session', id: obj.session_id }];
      }
      if (obj.type === 'assistant' && !obj.parent_tool_use_id) {
        const events = [];
        for (const block of obj.message?.content ?? []) {
          if (block.type === 'text' && block.text?.trim()) events.push({ type: 'message', text: block.text });
          else if (block.type === 'tool_use') events.push({ type: 'activity', text: describeTool(block.name, block.input, cwd) });
        }
        return events;
      }
      if (obj.type === 'result') {
        const events = [];
        if (obj.session_id) events.push({ type: 'session', id: obj.session_id });
        const failed = Boolean(obj.is_error) || (obj.subtype && obj.subtype !== 'success');
        const text = typeof obj.result === 'string' && obj.result ? obj.result : failed ? `(${obj.subtype ?? 'error'})` : '';
        events.push({ type: 'final', text, isError: failed });
        return events;
      }
      return [];
    },
  };
}

function buildCommand({ prompt, resumeId, cwd, settings }) {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'bypassPermissions',
    '--append-system-prompt', DISCORD_HINT,
  ];
  if (settings.model) args.push('--model', settings.model);
  if (settings.effort) args.push('--effort', settings.effort);
  if (resumeId) args.push('--resume', resumeId);
  return {
    command: settings.path,
    args,
    cwd,
    stdin: prompt,
    envOptions: { extra: { CLAUDE_CODE_OAUTH_TOKEN: settings.oauthToken } },
  };
}

/** コマンドの選択肢に出すモデル（`.env` の CLAUDE_MODELS で差し替え可） */
const MODELS = ['opus', 'sonnet', 'fable', 'haiku'];
/** `claude --effort` が受け付ける値 */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export const claude = { name: 'claude', label: 'Claude', models: MODELS, efforts: EFFORTS, buildCommand, createParser };
