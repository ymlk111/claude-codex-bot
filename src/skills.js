// Claude Code のスキル（プラグインのスラッシュコマンド）を Discord から選べるようにする。
// `claude -p` はプロンプト先頭の `/スキル名` をそのまま解釈するので、前に付けて渡すだけでよい。
import fs from 'node:fs';
import path from 'node:path';

/**
 * `.env` の CLAUDE_SKILLS を書かなかったときに選択肢へ出す候補。
 * このうち PC に入っているものだけを出す。
 */
export const DEFAULT_SKILLS = [
  'design-taste-frontend', // サイト・LP を作り込む。完了時にブラウザで品質チェックする
  'frontend-design:frontend-design', // 配色・タイポ・レイアウトの方向づけ
  'figma:figma-design-to-code', // Figma のデザインをコードにする
  'figma:figma-generate-design', // Figma にデザインを起こす
  'figma:figma-implement-motion', // Figma のモーションを実装する
  'dataviz', // グラフ・ダッシュボード
];

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * PC に入っているスキルの名前を集める。
 * - 個人のスキル: ~/.claude/skills/<名前>/SKILL.md → `名前`
 * - プラグインのスキル: ~/.claude/plugins/cache/<マーケット>/<プラグイン>/<版>/skills/<名前>/SKILL.md → `プラグイン:名前`
 */
export function findInstalledSkills({ homeDir, readdir = safeReaddir, exists = fs.existsSync }) {
  const found = new Set();
  const userSkills = path.join(homeDir, '.claude', 'skills');
  for (const name of readdir(userSkills)) {
    if (exists(path.join(userSkills, name, 'SKILL.md'))) found.add(name);
  }
  const cache = path.join(homeDir, '.claude', 'plugins', 'cache');
  for (const market of readdir(cache)) {
    for (const plugin of readdir(path.join(cache, market))) {
      for (const version of readdir(path.join(cache, market, plugin))) {
        const dir = path.join(cache, market, plugin, version, 'skills');
        for (const skill of readdir(dir)) {
          if (exists(path.join(dir, skill, 'SKILL.md'))) found.add(`${plugin}:${skill}`);
        }
      }
    }
  }
  return found;
}

/** スキルを使うときは、プロンプトの先頭に `/スキル名` を付ける */
export function withSkill(prompt, skill) {
  return skill ? `/${skill} ${prompt}` : prompt;
}
