'use strict';

/**
 * The shipped skill inventory must describe itself.
 *
 * 23 skill files ship on disk, 22 were declared, and
 * `skills/review-animations-standards.md` had no frontmatter at all — so it was
 * still routed, with a description synthesised from line 3 of its body. Nothing
 * in the suite parsed the corpus, which is why it shipped silently.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN = path.join(__dirname, '..');
const SKILLS_DIR = path.join(PLUGIN, 'skills');
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'));
const learningStore = require('../src/learning-store.js');
const extension = require('../src/extension.js');
const main = require('../main.js');

const FILES = fs.readdirSync(SKILLS_DIR).filter((name) => name.endsWith('.md'));
const IDS = FILES.map((name) => path.basename(name, '.md')).sort();

test('manifest.contributes.skills matches skills/*.md on disk', () => {
  const declared = (manifest.contributes.skills || []).map((entry) => path.basename(entry, '.md')).sort();
  assert.deepEqual(declared, IDS, 'the manifest and the shipped corpus disagree');

  for (const entry of manifest.contributes.skills) {
    assert.ok(fs.existsSync(path.join(PLUGIN, entry)), `${entry} is declared but missing`);
  }
});

test('every shipped skill has name + description frontmatter matching its filename', () => {
  for (const file of FILES) {
    const raw = fs.readFileSync(path.join(SKILLS_DIR, file), 'utf8');
    const id = path.basename(file, '.md');
    assert.ok(raw.startsWith('---'), `${file} has no YAML frontmatter`);

    const { fm } = learningStore.parseFrontmatter(raw);
    assert.equal(fm.name, id, `${file} declares name "${fm.name}"`);
    const description = String(fm.description || '').trim();
    assert.ok(description, `${file} has no description`);
    assert.doesNotMatch(description, /^[>|][+-]?$/, `${file} description is an unparsed block scalar`);
  }
});

test('the namespaced palette command does not shadow the extension /learn command', () => {
  const ids = (manifest.contributes.commands || []).map((entry) => entry.id);
  assert.ok(ids.includes('skill-hub.learn'), 'the palette command is declared');
  assert.ok(!ids.includes('learn'), 'bare /learn belongs to the extension');
});

test('one version, read from the manifest', () => {
  assert.equal(pkg.version, manifest.version, 'package.json and manifest.json disagree');
  assert.equal(extension.PLUGIN_VERSION, manifest.version, 'the extension carries its own version');
  assert.equal(main.PLUGIN_VERSION, manifest.version, 'main.js carries its own version');
});

test('npm test runs the real suite instead of echoing ok', () => {
  assert.match(pkg.scripts.test, /node\s+--test/, 'npm test does not run the test suite');
});
