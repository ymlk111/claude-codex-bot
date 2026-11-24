// Discord を使わずに、エージェントを1回動かして出力イベントを確認するスクリプト。
// 使い方: npm run try -- <claude|codex> <フォルダ> "<指示>" [再開するセッションID]
import path from 'node:path';
import { AGENTS } from '../src/agents/index.js';
import { resolveAgentSettings } from '../src/config.js';
import { runAgent } from '../src/runner.js';

const [agentName, dir, prompt, resumeId] = process.argv.slice(2);
const agent = AGENTS[agentName];
if (!agent || !dir || !prompt) {
  console.error('使い方: npm run try -- <claude|codex> <フォルダ> "<指示>" [再開するセッションID]');
  process.exit(1);
}
const settings = resolveAgentSettings()[agentName];
if (!settings) {
  console.error(`${agentName} の実行ファイルが見つかりません（CODEX_PATH / CLAUDE_PATH を設定してください）`);
  process.exit(1);
}

console.log(`▶ ${agent.label} を ${path.resolve(dir)} で実行します（${settings.path}）`);
const { done } = runAgent({
  agent,
  prompt,
  cwd: path.resolve(dir),
  resumeId: resumeId ?? null,
  settings,
  timeoutMs: 10 * 60_000,
  onEvent: (ev) => console.log(`  [${ev.type}]`, ev.type === 'session' ? ev.id : ev.text),
});
const result = await done;
console.log('\n=== 結果 ===');
console.log(`status   : ${result.status}`);
console.log(`exitCode : ${result.exitCode}`);
console.log(`session  : ${result.sessionId}`);
console.log(`時間     : ${Math.round(result.durationMs / 1000)}秒`);
console.log(`回答     :\n${result.text}`);
if (result.status !== 'success' && result.stderrTail.trim()) console.log(`stderr   :\n${result.stderrTail.trim()}`);
process.exit(result.status === 'success' ? 0 : 1);
