// .env（環境変数）と projects.json を読み込んで検証する。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS } from './agents/index.js';
import { DEFAULT_SKILLS, findInstalledSkills } from './skills.js';

export class ConfigError extends Error {}

const SNOWFLAKE = /^\d{15,25}$/;
export const MAX_PROJECTS = 25; // スラッシュコマンドの選択肢の上限

/** 「a, b, c」形式の環境変数を配列にする */
const splitList = (value) => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/**
 * claude / codex の実行ファイルの場所・既定のモデル・工数・選べるモデルを決める。
 * @returns {{ claude: object, codex: object | null, errors: string[] }}
 */
export function resolveAgentSettings({ env = process.env, homeDir = os.homedir(), exists = fs.existsSync, readdir } = {}) {
  const firstExisting = (candidates) => candidates.find((p) => p && exists(p)) ?? null;
  const claudePath =
    env.CLAUDE_PATH?.trim() || firstExisting([path.join(homeDir, '.local', 'bin', 'claude.exe')]) || 'claude';
  const codexPath =
    env.CODEX_PATH?.trim() ||
    firstExisting([env.APPDATA && path.join(env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')]);

  const errors = [];
  /** 既定の工数。エージェントが受け付けない値ならエラーにする */
  const effortOf = (key, agent) => {
    const value = env[key]?.trim() || null;
    if (value && !agent.efforts.includes(value)) {
      errors.push(`${key} には ${agent.efforts.join(' / ')} のいずれかを指定してください（今の値: ${value}）`);
      return null;
    }
    return value;
  };
  const modelsOf = (key, agent) => {
    const list = splitList(env[key]);
    return list.length ? list : agent.models;
  };

  /** コマンドの skill に出すスキル。.env で指定がなければ、既定の候補のうち PC に入っているものだけ */
  const skillsOf = () => {
    const list = splitList(env.CLAUDE_SKILLS);
    if (list.length) return list;
    const installed = findInstalledSkills({ homeDir, exists, ...(readdir ? { readdir } : {}) });
    return DEFAULT_SKILLS.filter((s) => installed.has(s));
  };

  return {
    claude: {
      path: claudePath,
      model: env.CLAUDE_MODEL?.trim() || null,
      effort: effortOf('CLAUDE_EFFORT', AGENTS.claude),
      models: modelsOf('CLAUDE_MODELS', AGENTS.claude),
      skills: skillsOf(),
      oauthToken: env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || null,
    },
    codex: codexPath
      ? {
          path: codexPath,
          model: env.CODEX_MODEL?.trim() || null,
          effort: effortOf('CODEX_EFFORT', AGENTS.codex),
          models: modelsOf('CODEX_MODELS', AGENTS.codex),
        }
      : null,
    errors,
  };
}

/** 1回の実行だけモデル・工数を差し替える（Discord で選ばれた値を優先する） */
export function withRunOptions(settings, { model, effort } = {}) {
  return { ...settings, model: model || settings.model, effort: effort || settings.effort };
}

/**
 * @param {object} p
 * @param {string} p.rootDir Bot のフォルダ
 * @param {Record<string, string | undefined>} [p.env]
 * @param {string} [p.homeDir]
 * @param {(p: string) => boolean} [p.exists]
 * @param {(p: string) => string} [p.readFile]
 */
export function loadConfig({ rootDir, env = process.env, homeDir = os.homedir(), exists = fs.existsSync, readFile = (p) => fs.readFileSync(p, 'utf8') }) {
  const errors = [];
  const warnings = [];

  const discordToken = env.DISCORD_TOKEN?.trim();
  if (!discordToken) errors.push('DISCORD_TOKEN（Bot のトークン）が未設定です');

  const guildId = env.GUILD_ID?.trim() ?? '';
  if (!SNOWFLAKE.test(guildId)) errors.push('GUILD_ID（サーバーID）が未設定か、数字のIDになっていません');

  const allowed = (env.ALLOWED_USER_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (allowed.length === 0 || !allowed.every((id) => SNOWFLAKE.test(id))) {
    errors.push('ALLOWED_USER_IDS（操作を許可する Discord ユーザーID）が未設定か、数字のIDになっていません');
  }

  const timeoutMinutes = Number(env.RUN_TIMEOUT_MINUTES?.trim() || 30);
  if (!(timeoutMinutes > 0)) errors.push('RUN_TIMEOUT_MINUTES は 1 以上の数にしてください');

  const projects = {};
  const projectsFile = path.join(rootDir, 'projects.json');
  if (!exists(projectsFile)) {
    errors.push('projects.json がありません（projects.example.json をコピーして作ってください）');
  } else {
    let raw = null;
    try {
      raw = JSON.parse(readFile(projectsFile));
    } catch (err) {
      errors.push(`projects.json の形式が正しくありません: ${err.message}`);
    }
    if (raw && (typeof raw !== 'object' || Array.isArray(raw))) {
      errors.push('projects.json は { "名前": "フォルダのパス" } の形にしてください');
    } else if (raw) {
      for (const [name, dir] of Object.entries(raw)) {
        if (!name.trim() || name.length > 100) warnings.push(`プロジェクト名「${name}」は 1〜100 文字にしてください（除外しました）`);
        else if (typeof dir !== 'string' || !dir.trim()) warnings.push(`プロジェクト「${name}」のパスが文字列ではありません（除外しました）`);
        else if (!exists(dir)) warnings.push(`プロジェクト「${name}」のフォルダが見つかりません（除外しました）: ${dir}`);
        else projects[name] = path.resolve(dir);
      }
    }
  }
  const names = Object.keys(projects);
  if (names.length > MAX_PROJECTS) {
    warnings.push(`プロジェクトは ${MAX_PROJECTS} 件までです。先頭 ${MAX_PROJECTS} 件だけ使います`);
    for (const n of names.slice(MAX_PROJECTS)) delete projects[n];
  }
  if (exists(projectsFile) && names.length === 0 && !errors.some((e) => e.startsWith('projects.json'))) {
    errors.push('projects.json に使えるプロジェクトが 1 つもありません');
  }

  // `/new` がフォルダを作る場所。未指定なら Bot のフォルダと同じ階層（例: C:\claude-codex-bot → C:\）
  const projectsRoot = path.resolve(env.PROJECTS_ROOT?.trim() || path.dirname(path.resolve(rootDir)));
  if (!exists(projectsRoot)) warnings.push(`PROJECTS_ROOT のフォルダが見つかりません（/new は使えません）: ${projectsRoot}`);

  const { errors: agentErrors, ...agents } = resolveAgentSettings({ env, homeDir, exists });
  errors.push(...agentErrors);
  if (!agents.codex) errors.push('codex が見つかりません。CODEX_PATH に codex.js（または codex.exe）のパスを設定してください');

  if (errors.length) throw new ConfigError(errors.map((e) => `- ${e}`).join('\n'));

  return {
    discordToken,
    guildId,
    allowedUserIds: new Set(allowed),
    timeoutMinutes,
    projects,
    projectsFile,
    projectsRoot,
    agents,
    warnings,
    rootDir,
    dataDir: path.join(rootDir, 'data'),
    lockPort: Number(env.BOT_LOCK_PORT) || 47831,
  };
}
