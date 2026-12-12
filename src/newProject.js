// `/new` で、新しいフォルダを作ってプロジェクトとして登録する。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_PROJECTS } from './config.js';

/** 利用者に見せてよい理由を持つエラー（Discord にそのまま返す） */
export class ProjectError extends Error {}

const NAME_MAX = 100; // config.js の検証と同じ上限
/** Windows のフォルダ名に使えない文字と、空白・制御文字 */
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[<>:"/\\|?*\s\x00-\x1f]/;
/** Windows が予約している名前（拡張子が付いていても使えない） */
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const GIT_TIMEOUT_MS = 30_000;

/**
 * プロジェクト名（= フォルダ名）として使えるか確かめる。
 * @returns {string | null} 使えないときは理由、使えるときは null
 */
export function checkProjectName(name) {
  if (typeof name !== 'string' || !name.trim()) return '名前が空です。';
  if (name.length > NAME_MAX) return `名前は ${NAME_MAX} 文字までにしてください。`;
  if (FORBIDDEN.test(name)) return '名前に空白や `< > : " / \\ | ? *` は使えません。';
  if (name === '.' || name === '..') return '`.` や `..` は名前にできません。';
  if (name.endsWith('.')) return '名前の最後を `.` にはできません。';
  if (RESERVED.test(name)) return `\`${name}\` は Windows が予約している名前なので使えません。`;
  return null;
}

/**
 * フォルダで `git init` を実行する。例外は投げず、結果を返す。
 * @param {string} cwd
 * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
 */
export function gitInit(cwd) {
  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const child = spawn('git', ['init'], { cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill();
      done({ ok: false, error: '時間内に終わりませんでした' });
    }, GIT_TIMEOUT_MS);
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-500);
    });
    child.on('error', (err) =>
      done({ ok: false, error: err.code === 'ENOENT' ? 'git が見つかりません' : err.message }),
    );
    child.on('close', (code) =>
      done(code === 0 ? { ok: true } : { ok: false, error: stderr.trim() || `終了コード ${code}` }),
    );
  });
}

/** 一時ファイルに書いてから置き換える（途中で落ちても projects.json が半端にならない） */
function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * 新しいフォルダを作り、projects.json に追記する。
 *
 * 何かを作る前に確かめられることはすべて先に確かめる。projects.json に書けなかったときは、
 * 今作ったフォルダを消して元に戻す（**すでにあったフォルダには一切触らない**）。
 *
 * @param {object} p
 * @param {string} p.name プロジェクト名。フォルダ名にもなる
 * @param {string} p.parentDir フォルダを作る場所
 * @param {string} p.projectsFile projects.json のパス
 * @param {Record<string, string>} p.projects 今使えるプロジェクト（起動時に検証済みのもの）
 * @param {boolean} [p.git] `git init` するか
 * @param {number} [p.maxProjects]
 * @param {typeof gitInit} [p.runGit]
 * @param {(file: string, text: string) => void} [p.writeFile]
 * @returns {Promise<{ dir: string, git: 'initialized' | 'skipped' | 'failed', gitError?: string }>}
 */
export async function createProject({
  name,
  parentDir,
  projectsFile,
  projects,
  git = true,
  maxProjects = MAX_PROJECTS,
  runGit = gitInit,
  writeFile = writeAtomic,
}) {
  const invalid = checkProjectName(name);
  if (invalid) throw new ProjectError(invalid);

  // 起動時に除外された行（フォルダが消えたものなど）も残すため、ファイルを読み直して追記する
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(projectsFile, 'utf8'));
  } catch (err) {
    throw new ProjectError(`projects.json を読めませんでした: ${err.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProjectError('projects.json が { "名前": "フォルダのパス" } の形になっていません。');
  }

  const lower = name.toLowerCase();
  const taken = [...Object.keys(projects), ...Object.keys(raw)].find((n) => n.toLowerCase() === lower);
  if (taken) throw new ProjectError(`\`${taken}\` はすでに登録されています。`);

  if (Object.keys(projects).length >= maxProjects) {
    throw new ProjectError(`プロジェクトは ${maxProjects} 件までです。projects.json から使わないものを外してください。`);
  }

  const parent = path.resolve(parentDir);
  if (!fs.existsSync(parent)) throw new ProjectError(`フォルダを作る場所が見つかりません: ${parent}`);
  const dir = path.join(parent, name);
  // 名前の検証で防いでいるが、親フォルダの外を指していないことを念のため確かめる
  if (path.dirname(dir) !== parent) throw new ProjectError('その名前ではフォルダを作れません。');
  if (fs.existsSync(dir)) {
    throw new ProjectError(`フォルダ \`${dir}\` はすでにあります。別の名前にするか、projects.json に手で登録してください。`);
  }

  try {
    fs.mkdirSync(dir);
  } catch (err) {
    throw new ProjectError(`フォルダを作れませんでした: ${err.message}`);
  }

  let gitResult = 'skipped';
  let gitError;
  if (git) {
    const r = await runGit(dir);
    gitResult = r.ok ? 'initialized' : 'failed';
    if (!r.ok) gitError = r.error;
  }

  try {
    writeFile(projectsFile, `${JSON.stringify({ ...raw, [name]: dir }, null, 2)}\n`);
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new ProjectError(`projects.json に書けなかったので、作ったフォルダを消しました: ${err.message}`);
  }

  return { dir, git: gitResult, ...(gitError ? { gitError } : {}) };
}
