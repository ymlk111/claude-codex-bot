// 子プロセス (claude / codex) に渡す環境変数を組み立てる。

/** Bot 自身の設定。エージェントが読めると困るので渡さない */
const BOT_ONLY = /^(DISCORD_.*|GUILD_ID|ALLOWED_USER_IDS|RUN_TIMEOUT_MINUTES|BOT_LOCK_PORT)$/i;

/**
 * Claude Code のセッション内（ターミナルやデスクトップアプリ）から Bot を起動すると
 * 親セッション用の変数が引き継がれ、子の claude が親向けの認証経路を使おうとして失敗する。
 * その場合だけ除く。ユーザーが自分で設定する CLAUDE_CODE_GIT_BASH_PATH や CLAUDE_CODE_USE_* は残す。
 */
const PARENT_SESSION =
  /^(CLAUDECODE|CLAUDE_CODE_(?!GIT_BASH_PATH$|USE_|OAUTH_TOKEN$|MAX_OUTPUT_TOKENS$).*|CLAUDE_AGENT_SDK_.*|CLAUDE_PID|CLAUDE_PREVIEW_.*|ANTHROPIC_BASE_URL)$/i;

/**
 * @param {Record<string, string | undefined>} baseEnv 元の環境変数（通常は process.env）
 * @param {{ extra?: Record<string, string | null | undefined>, drop?: string[] }} [options]
 */
export function buildChildEnv(baseEnv, { extra = {}, drop = [] } = {}) {
  const insideClaudeSession = Boolean(baseEnv.CLAUDECODE || baseEnv.CLAUDE_CODE_ENTRYPOINT);
  const dropSet = new Set(drop.map((k) => k.toUpperCase()));
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (BOT_ONLY.test(key)) continue;
    if (dropSet.has(key.toUpperCase())) continue;
    if (insideClaudeSession && PARENT_SESSION.test(key)) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value) env[key] = value;
  }
  return env;
}
