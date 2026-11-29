// 使えるモデルを実際に動かして確かめる（契約プランや CLI のバージョンで変わるため）。
// 使い方:
//   npm run models                                   既定の候補をまとめて確認
//   npm run models -- claude                         claude だけ
//   npm run models -- claude opus,claude-opus-5-5    モデルを指定して確認
import { AGENTS } from '../src/agents/index.js';
import { resolveAgentSettings } from '../src/config.js';
import { runAgent } from '../src/runner.js';

const PROMPT = '「ok」とだけ答えて';
const TIMEOUT_MS = 3 * 60_000;

const [onlyAgent, modelList] = process.argv.slice(2);
const agentNames = onlyAgent ? [onlyAgent] : Object.keys(AGENTS);
const settings = resolveAgentSettings();

/** モデルを1つ試す。使えれば ok、だめなら理由つきで返す */
async function probe(agent, agentSettings, model) {
  const { done } = runAgent({
    agent,
    prompt: PROMPT,
    cwd: process.cwd(),
    settings: { ...agentSettings, model, effort: null },
    timeoutMs: TIMEOUT_MS,
  });
  const result = await done;
  const reason = (result.text || result.stderrTail || result.spawnError || '').replace(/\s+/g, ' ').trim();
  return { model, ok: result.status === 'success', reason: reason.slice(0, 110) };
}

let exitCode = 0;
for (const name of agentNames) {
  const agent = AGENTS[name];
  const agentSettings = settings[name];
  if (!agent) {
    console.error(`不明なエージェント: ${name}（claude または codex）`);
    process.exit(1);
  }
  if (!agentSettings) {
    console.log(`\n■ ${agent.label}: 実行ファイルが見つからないので確認できません`);
    exitCode = 1;
    continue;
  }

  const models = (modelList ? modelList.split(',') : agentSettings.models).map((m) => m.trim()).filter(Boolean);
  console.log(`\n■ ${agent.label}（${models.length} 件を確認します。1件につき1回実行するので少し時間がかかります）`);

  const results = await Promise.all(models.map((m) => probe(agent, agentSettings, m)));
  for (const r of results) {
    console.log(`  ${r.ok ? '✓' : '✗'} ${r.model.padEnd(20)}${r.ok ? '' : ` ${r.reason}`}`);
  }

  const usable = results.filter((r) => r.ok).map((r) => r.model);
  const envKey = name === 'claude' ? 'CLAUDE_MODELS' : 'CODEX_MODELS';
  if (usable.length) console.log(`\n  .env に書くなら:\n  ${envKey}=${usable.join(',')}`);
  if (usable.length !== results.length) exitCode = 1;
}

console.log('');
process.exit(exitCode);
