import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkProjectName, createProject, ProjectError } from '../src/newProject.js';

/** 一時フォルダに「プロジェクトを置く親フォルダ」と projects.json を用意する */
function setup(projects = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'newproject-'));
  const parentDir = path.join(base, 'parent');
  fs.mkdirSync(parentDir);
  const projectsFile = path.join(base, 'projects.json');
  fs.writeFileSync(projectsFile, `${JSON.stringify(projects, null, 2)}\n`);
  const gitCalls = [];
  const runGit = async (cwd) => {
    gitCalls.push(cwd);
    return { ok: true };
  };
  return {
    base,
    parentDir,
    projectsFile,
    gitCalls,
    runGit,
    readProjects: () => JSON.parse(fs.readFileSync(projectsFile, 'utf8')),
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

test('checkProjectName: 使える名前は null を返す', () => {
  for (const name of ['my-app', '勤務表ツール', 'app_2', 'a.b']) assert.equal(checkProjectName(name), null, name);
});

test('checkProjectName: フォルダ名に使えない・危ない名前を断る', () => {
  const bad = [
    '',
    '   ',
    'a/b',
    'a\\b',
    '..',
    '.',
    'C:',
    'a:b',
    'a*b',
    'a?b',
    'a"b',
    'a<b',
    'a>b',
    'a|b',
    'with space',
    'tab\there',
    'trailing.',
    'CON',
    'nul',
    'com1',
    'LPT9',
    'aux.txt',
    'x'.repeat(101),
  ];
  for (const name of bad) assert.equal(typeof checkProjectName(name), 'string', JSON.stringify(name));
});

test('フォルダを作り、git init し、projects.json に追記する', async () => {
  const s = setup({ existing: 'C:\\existing' });
  try {
    const r = await createProject({
      name: 'new-app',
      parentDir: s.parentDir,
      projectsFile: s.projectsFile,
      projects: { existing: 'C:\\existing' },
      runGit: s.runGit,
    });
    const dir = path.join(s.parentDir, 'new-app');
    assert.equal(r.dir, dir);
    assert.equal(r.git, 'initialized');
    assert.ok(fs.statSync(dir).isDirectory());
    assert.deepEqual(s.gitCalls, [dir]);
    // 既存の行を残したまま、末尾に足す
    assert.deepEqual(s.readProjects(), { existing: 'C:\\existing', 'new-app': dir });
    assert.ok(fs.readFileSync(s.projectsFile, 'utf8').endsWith('}\n'));
    assert.equal(fs.existsSync(`${s.projectsFile}.tmp`), false, '一時ファイルを残さない');
  } finally {
    s.cleanup();
  }
});

test('起動時に除外された行（フォルダが無いもの）も projects.json から消さない', async () => {
  const s = setup({ ghost: 'C:\\nope', existing: 'C:\\existing' });
  try {
    await createProject({
      name: 'new-app',
      parentDir: s.parentDir,
      projectsFile: s.projectsFile,
      projects: { existing: 'C:\\existing' },
      runGit: s.runGit,
    });
    assert.deepEqual(Object.keys(s.readProjects()), ['ghost', 'existing', 'new-app']);
  } finally {
    s.cleanup();
  }
});

test('git: false なら git init しない', async () => {
  const s = setup();
  try {
    const r = await createProject({ name: 'plain', parentDir: s.parentDir, projectsFile: s.projectsFile, projects: {}, git: false, runGit: s.runGit });
    assert.equal(r.git, 'skipped');
    assert.deepEqual(s.gitCalls, []);
  } finally {
    s.cleanup();
  }
});

test('git init に失敗してもプロジェクトは作り、理由を返す', async () => {
  const s = setup();
  try {
    const r = await createProject({
      name: 'nogit',
      parentDir: s.parentDir,
      projectsFile: s.projectsFile,
      projects: {},
      runGit: async () => ({ ok: false, error: 'git が見つかりません' }),
    });
    assert.equal(r.git, 'failed');
    assert.equal(r.gitError, 'git が見つかりません');
    assert.ok(fs.existsSync(r.dir));
    assert.ok('nogit' in s.readProjects());
  } finally {
    s.cleanup();
  }
});

test('同じフォルダがすでにあれば、触らずに断る', async () => {
  const s = setup();
  try {
    const dir = path.join(s.parentDir, 'taken');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'x');
    await assert.rejects(
      createProject({ name: 'taken', parentDir: s.parentDir, projectsFile: s.projectsFile, projects: {}, runGit: s.runGit }),
      (err) => err instanceof ProjectError && /すでにあります/.test(err.message),
    );
    assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'x');
    assert.deepEqual(s.readProjects(), {});
    assert.deepEqual(s.gitCalls, []);
  } finally {
    s.cleanup();
  }
});

test('登録済みの名前は断る（projects.json にだけある名前も）', async () => {
  const s = setup({ ghost: 'C:\\nope' });
  try {
    for (const [name, projects] of [
      ['dup', { dup: 'C:\\dup' }],
      ['ghost', {}],
    ]) {
      await assert.rejects(
        createProject({ name, parentDir: s.parentDir, projectsFile: s.projectsFile, projects, runGit: s.runGit }),
        (err) => err instanceof ProjectError && /登録されています/.test(err.message),
        name,
      );
    }
    assert.equal(fs.readdirSync(s.parentDir).length, 0);
  } finally {
    s.cleanup();
  }
});

test('名前の大文字小文字だけが違う登録も断る（Windows では同じフォルダになる）', async () => {
  const s = setup();
  try {
    await assert.rejects(
      createProject({ name: 'MyApp', parentDir: s.parentDir, projectsFile: s.projectsFile, projects: { myapp: 'C:\\myapp' }, runGit: s.runGit }),
      (err) => err instanceof ProjectError,
    );
  } finally {
    s.cleanup();
  }
});

test('上限の件数に達していれば断る', async () => {
  const s = setup();
  try {
    const projects = Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`p${i}`, `C:\\p${i}`]));
    await assert.rejects(
      createProject({ name: 'one-more', parentDir: s.parentDir, projectsFile: s.projectsFile, projects, maxProjects: 3, runGit: s.runGit }),
      (err) => err instanceof ProjectError && /3 件/.test(err.message),
    );
    assert.equal(fs.readdirSync(s.parentDir).length, 0);
  } finally {
    s.cleanup();
  }
});

test('使えない名前は、何も作らずに断る', async () => {
  const s = setup();
  try {
    await assert.rejects(
      createProject({ name: '..', parentDir: s.parentDir, projectsFile: s.projectsFile, projects: {}, runGit: s.runGit }),
      ProjectError,
    );
    assert.equal(fs.readdirSync(s.parentDir).length, 0);
  } finally {
    s.cleanup();
  }
});

test('親フォルダが無ければ断る', async () => {
  const s = setup();
  try {
    await assert.rejects(
      createProject({ name: 'x', parentDir: path.join(s.base, 'missing'), projectsFile: s.projectsFile, projects: {}, runGit: s.runGit }),
      (err) => err instanceof ProjectError && /見つかりません/.test(err.message),
    );
  } finally {
    s.cleanup();
  }
});

test('projects.json が壊れていれば、フォルダを作らずに断る', async () => {
  const s = setup();
  try {
    fs.writeFileSync(s.projectsFile, '{ broken');
    await assert.rejects(
      createProject({ name: 'x', parentDir: s.parentDir, projectsFile: s.projectsFile, projects: {}, runGit: s.runGit }),
      (err) => err instanceof ProjectError && /projects\.json/.test(err.message),
    );
    assert.equal(fs.readdirSync(s.parentDir).length, 0);
    assert.equal(fs.readFileSync(s.projectsFile, 'utf8'), '{ broken', '壊れたファイルを上書きしない');
  } finally {
    s.cleanup();
  }
});

test('projects.json に書けなければ、作ったフォルダを消して元に戻す', async () => {
  const s = setup();
  try {
    await assert.rejects(
      createProject({
        name: 'rollback',
        parentDir: s.parentDir,
        projectsFile: s.projectsFile,
        projects: {},
        runGit: s.runGit,
        writeFile: () => {
          throw new Error('disk full');
        },
      }),
      (err) => err instanceof ProjectError && /disk full/.test(err.message),
    );
    assert.equal(fs.existsSync(path.join(s.parentDir, 'rollback')), false);
    assert.deepEqual(s.readProjects(), {});
  } finally {
    s.cleanup();
  }
});

test('gitInit: 実物の git で空のリポジトリを作る', async (t) => {
  const { gitInit } = await import('../src/newProject.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitinit-'));
  try {
    const r = await gitInit(dir);
    if (!r.ok && r.error === 'git が見つかりません') return t.skip('git が無い環境');
    assert.deepEqual(r, { ok: true });
    assert.ok(fs.existsSync(path.join(dir, '.git')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
