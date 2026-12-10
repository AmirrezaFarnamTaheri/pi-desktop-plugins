'use strict';

/**
 * Scan behaviour: symlinked skill dirs, ordering, case collisions, id validation.
 *
 * `scanSkillsInDir` used only `entry.isDirectory()` / `entry.isFile()`, which are
 * false for symlinks and NTFS junctions, so a dotfile-managed skill dir (a
 * junction into ~/dotfiles) was invisible to the whole plugin.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-scan-'));
const HOME = path.join(ROOT, 'home');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const store = require('../src/skill-store.js');

function source(name, description) {
  return ['---', `name: ${name}`, `description: ${description}`, '---', '', `# ${name}`, ''].join('\n');
}

/** A junction works without admin rights on Windows; symlinks are the POSIX path. */
function linkDir(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, 'junction');
    return true;
  } catch {
    try {
      fs.symlinkSync(target, linkPath, 'dir');
      return true;
    } catch {
      return false;
    }
  }
}

test('a symlinked skill directory is scanned like a real one', (t) => {
  const root = path.join(ROOT, 'root');
  const outside = path.join(ROOT, 'outside', 'linked');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'SKILL.md'), source('linked', 'use when the linked skill should load.'), 'utf8');

  if (!linkDir(outside, path.join(root, 'linked'))) {
    t.skip('this platform refuses to create a directory link');
    return;
  }

  const ids = store.scanSkillsInDir(root, 'global').map((skill) => skill.id);
  assert.deepEqual(ids, ['linked'], 'a symlinked skill directory was invisible to the scanner');
});

test('a symlinked single-file skill is scanned like a real one', (t) => {
  const root = path.join(ROOT, 'root-file');
  const outside = path.join(ROOT, 'outside-file', 'loose.md');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.dirname(outside), { recursive: true });
  fs.writeFileSync(outside, source('loose', 'use when the linked file should load.'), 'utf8');

  let linked = true;
  try {
    fs.symlinkSync(outside, path.join(root, 'loose.md'), 'file');
  } catch {
    linked = false;
  }
  if (!linked) {
    t.skip('this platform refuses to create a file symlink');
    return;
  }

  const ids = store.scanSkillsInDir(root, 'global').map((skill) => skill.id);
  assert.deepEqual(ids, ['loose'], 'a symlinked skill file was invisible to the scanner');
});

test('skills are returned in a defined order regardless of directory order', () => {
  const root = path.join(ROOT, 'ordered');
  for (const name of ['zeta', 'alpha', 'mike']) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'SKILL.md'), source(name, `use when ${name} runs.`), 'utf8');
  }
  const ids = store.scanSkillsInDir(root, 'global').map((skill) => skill.id);
  assert.deepEqual(ids, ['alpha', 'mike', 'zeta'], 'the index order is filesystem order, not a defined order');
});

test('a skill id that differs only in case is deduplicated across roots', () => {
  for (const dir of [path.join(HOME, '.agents', 'skills'), path.join(HOME, '.agent', 'skills')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(HOME, '.agents', 'skills', 'Foo.md'), source('Foo', 'use when foo runs.'), 'utf8');
  fs.writeFileSync(path.join(HOME, '.agent', 'skills', 'foo.md'), source('foo', 'use when foo runs twice.'), 'utf8');

  const skills = store.scanAllGlobalSkills();
  const foo = skills.filter((skill) => String(skill.id).toLowerCase() === 'foo');
  assert.equal(foo.length, 1, `the same skill id appeared ${foo.length} times across the five roots`);
});

test('skill ids are lowercase, dot-free at the start and validated the same way everywhere', () => {
  assert.equal(store.isValidSkillId('demo'), true);
  assert.equal(store.isValidSkillId('my.skill'), true, 'the panel allows a dot, so the store must too');
  assert.equal(store.isValidSkillId('UpperCase'), false);
  assert.equal(store.isValidSkillId('.hidden'), false, 'a leading dot would hide the skill from the scanner');
  assert.equal(store.isValidSkillId(''), false);
  assert.equal(store.isValidSkillId('a'.repeat(65)), false);

  assert.throws(() => store.saveSkill({ name: 'UpperCase', desc: 'x', content: '# x' }, ROOT), /lowercase/);
  assert.throws(() => store.saveSkill({ name: '.hidden', desc: 'x', content: '# x' }, ROOT), /lowercase|dot/);

  const saved = store.saveSkill({ name: 'my.skill', desc: 'use when the dotted skill runs.', content: '# Dotted' }, ROOT);
  assert.equal(saved.id, 'my.skill');
});

test('the two global roots agree: the learned store writes where the hub saves', () => {
  const learningStore = require('../src/learning-store.js');
  const learned = learningStore.learnedRoot({ scope: 'global' });
  const primary = store.getPrimaryGlobalDir();
  assert.equal(
    path.resolve(learned),
    path.resolve(primary),
    'learned skills and panel-saved skills land in different "global" roots',
  );
});
