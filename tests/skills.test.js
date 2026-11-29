import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DEFAULT_SKILLS, findInstalledSkills, withSkill } from '../src/skills.js';

const HOME = 'C:\\Users\\me';
const j = (...p) => path.join(HOME, ...p);

/** フォルダ構成を { フォルダ: [中身] } で表したフェイク */
function fakeFs(tree, files) {
  return {
    readdir: (dir) => tree[dir] ?? [],
    exists: (p) => files.has(p),
  };
}

test('個人のスキルとプラグインのスキルを見つける', () => {
  const cache = j('.claude', 'plugins', 'cache');
  const tree = {
    [j('.claude', 'skills')]: ['design-taste-frontend', 'README.md'],
    [cache]: ['claude-plugins-official'],
    [path.join(cache, 'claude-plugins-official')]: ['frontend-design', 'figma'],
    [path.join(cache, 'claude-plugins-official', 'frontend-design')]: ['1.1.1'],
    [path.join(cache, 'claude-plugins-official', 'frontend-design', '1.1.1', 'skills')]: ['frontend-design'],
    [path.join(cache, 'claude-plugins-official', 'figma')]: ['2.2.157'],
    [path.join(cache, 'claude-plugins-official', 'figma', '2.2.157', 'skills')]: ['figma-design-to-code'],
  };
  const files = new Set([
    j('.claude', 'skills', 'design-taste-frontend', 'SKILL.md'),
    path.join(cache, 'claude-plugins-official', 'frontend-design', '1.1.1', 'skills', 'frontend-design', 'SKILL.md'),
    path.join(cache, 'claude-plugins-official', 'figma', '2.2.157', 'skills', 'figma-design-to-code', 'SKILL.md'),
  ]);

  const found = findInstalledSkills({ homeDir: HOME, ...fakeFs(tree, files) });
  assert.deepEqual([...found].sort(), ['design-taste-frontend', 'figma:figma-design-to-code', 'frontend-design:frontend-design']);
  assert.ok(!found.has('README.md'), 'SKILL.md の無いものは数えない');
});

test('何も入っていなければ空', () => {
  assert.equal(findInstalledSkills({ homeDir: HOME, readdir: () => [], exists: () => false }).size, 0);
});

test('既定の候補はデザイン系', () => {
  assert.ok(DEFAULT_SKILLS.includes('design-taste-frontend'));
  assert.ok(DEFAULT_SKILLS.includes('frontend-design:frontend-design'));
});

test('withSkill: スキルを選んだときだけ先頭に /スキル名 を付ける', () => {
  assert.equal(withSkill('LPを作って', 'design-taste-frontend'), '/design-taste-frontend LPを作って');
  assert.equal(withSkill('LPを作って', null), 'LPを作って');
});
