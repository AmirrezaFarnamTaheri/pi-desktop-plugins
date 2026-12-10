'use strict';

/**
 * One config source for both halves.
 *
 * The panel process (main.js) writes config under the HOST data directory. The
 * agent extension used to fall through to `<plugin>/data/config.json` whenever
 * `PI_SKILL_HUB_DATA_DIR` was unset — which is every production install — so a
 * toggle, a direct-injection flag or a delete never reached the agent.
 *
 * Every test here runs the extension and main.js against the SAME facade with
 * `PI_SKILL_HUB_DATA_DIR` removed, which is the configuration that shipped
 * broken. Behaviour, not implementation: a `skills.toggle` must change the
 * index the next turn injects.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-cfg-'));
const HOME = path.join(ROOT, 'home');
const HOST_DATA = path.join(ROOT, 'host-data');
const WS = path.join(ROOT, 'workspace');
const PROJECT_DIR = path.join(WS, '.agents', 'skills');
const GLOBAL_DIR = path.join(HOME, '.agents', 'skills');
for (const dir of [HOME, HOST_DATA, WS, PROJECT_DIR, GLOBAL_DIR]) fs.mkdirSync(dir, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
// The seam that hid the defect: the extension only agreed with the panel when a
// test set this variable. Production never does.
delete process.env.PI_SKILL_HUB_DATA_DIR;

const PROJECT_SKILL = path.join(PROJECT_DIR, 'demo', 'SKILL.md');
const GLOBAL_SKILL = path.join(GLOBAL_DIR, 'global-demo', 'SKILL.md');

function skillSource(name, description, bodyLine) {
  return ['---', `name: ${name}`, `description: ${description}`, '---', '', `# ${name}`, '', bodyLine, ''].join('\n');
}

const PROJECT_SOURCE = skillSource('demo', 'use when demonstrating the skill index.', 'Body text so the injection test has something to index.');
const GLOBAL_SOURCE = skillSource('global-demo', 'use when global things happen.', 'A global skill body.');

function writeSkill(file, source) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source, 'utf8');
}

function writeHostConfig(config) {
  fs.mkdirSync(HOST_DATA, { recursive: true });
  fs.writeFileSync(
    path.join(HOST_DATA, 'config.json'),
    JSON.stringify({ schemaVersion: 1, enabledSkills: {}, directInjections: {}, projectBindings: {}, sessionBindings: {}, ...config }, null, 2),
    'utf8',
  );
}

/** One facade, both halves: hooks + agent tools + the host data path. */
function facade() {
  const hooks = new Map();
  const pi = {
    on(event, handler) {
      if (!hooks.has(event)) hooks.set(event, []);
      hooks.get(event).push(handler);
    },
    agent: { async registerTool() {} },
    plugin: {
      async getDataPath() {
        return HOST_DATA;
      },
      async getSettings() {
        return {};
      },
    },
    workspace: {
      async get() {
        return { path: WS };
      },
    },
    commands: { async register() {}, async unregister() {} },
    events: { on() {} },
    services: { async register() {} },
  };
  return { pi, hooks };
}

const extension = require('../src/extension.js');
const store = require('../src/skill-store.js');
const main = require('../main.js');

function turn(hooks, sessionId) {
  return hooks.get('before_agent_start')[0](
    { systemPrompt: 'BASE PROMPT', prompt: 'demonstrate the skill index' },
    { cwd: WS, sessionId },
  );
}

test('a panel skills.toggle changes the index the agent injects', async () => {
  writeSkill(PROJECT_SKILL, PROJECT_SOURCE);
  writeSkill(GLOBAL_SKILL, GLOBAL_SOURCE);
  writeHostConfig({});
  const { pi, hooks } = facade();
  globalThis.pi = pi;
  try {
    extension(pi);
    const before = await turn(hooks, 'session-1');
    assert.ok(before && typeof before.systemPrompt === 'string', 'nothing was injected');
    assert.match(before.systemPrompt, /`demo`/, 'the project skill was not indexed');

    const res = await main.onPanelInvoke('skills.toggle', { id: 'demo', enabled: false });
    assert.equal(res.ok, true);

    const after = await turn(hooks, 'session-1');
    const prompt = (after && after.systemPrompt) || 'BASE PROMPT';
    assert.doesNotMatch(prompt, /`demo`/, 'the toggle written by the panel never reached the agent');
    assert.match(prompt, /`global-demo`/, 'the other skill must still be indexed');

    const saved = JSON.parse(fs.readFileSync(path.join(HOST_DATA, 'config.json'), 'utf8'));
    assert.equal(saved.enabledSkills.demo, false);
  } finally {
    delete globalThis.pi;
  }
});

test('session bindings force a disabled skill back into the index for that session only', async () => {
  writeSkill(PROJECT_SKILL, PROJECT_SOURCE);
  writeHostConfig({ enabledSkills: { demo: false }, sessionBindings: { 'session-bound': ['demo'] } });
  const { pi, hooks } = facade();
  globalThis.pi = pi;
  try {
    extension(pi);
    const bound = await turn(hooks, 'session-bound');
    assert.match((bound && bound.systemPrompt) || '', /`demo`/, 'a session binding did not re-enable the skill');

    const other = await turn(hooks, 'session-other');
    assert.doesNotMatch((other && other.systemPrompt) || 'BASE PROMPT', /`demo`/, 'the binding leaked into another session');
  } finally {
    delete globalThis.pi;
  }
});

test('project bindings force a disabled skill back into the index for that workspace only', async () => {
  writeSkill(PROJECT_SKILL, PROJECT_SOURCE);
  writeHostConfig({ enabledSkills: { demo: false }, projectBindings: { [WS]: ['demo'] } });
  const { pi, hooks } = facade();
  globalThis.pi = pi;
  try {
    extension(pi);
    const bound = await turn(hooks, 'session-1');
    assert.match((bound && bound.systemPrompt) || '', /`demo`/, 'a project binding did not re-enable the skill');

    const elsewhere = hooks.get('before_agent_start')[0](
      { systemPrompt: 'BASE PROMPT', prompt: 'demonstrate the skill index' },
      { cwd: path.join(ROOT, 'other-workspace'), sessionId: 'session-2' },
    );
    const prompt = await elsewhere;
    assert.doesNotMatch((prompt && prompt.systemPrompt) || 'BASE PROMPT', /`demo`/, 'the binding leaked into another workspace');
  } finally {
    delete globalThis.pi;
  }
});

test('skills.list sends metadata only and skills.read returns the body', async () => {
  writeSkill(PROJECT_SKILL, PROJECT_SOURCE);
  writeHostConfig({});
  globalThis.pi = facade().pi;
  try {
    const list = await main.onPanelInvoke('skills.list', {});
    assert.equal(list.ok, true);
    const demo = list.skills.find((entry) => entry.id === 'demo');
    assert.ok(demo, 'the project skill was not listed');
    assert.equal('content' in demo, false, 'skills.list shipped the whole skill body over IPC');
    assert.ok(demo.contentBytes > 0, 'the list should report the body size');

    const read = await main.onPanelInvoke('skills.read', { id: 'demo', scope: 'project' });
    assert.equal(read.ok, true, `skills.read failed: ${read.error}`);
    assert.match(read.content, /Body text so the injection test/, 'the body was not returned');

    const missing = await main.onPanelInvoke('skills.read', { id: 'nope', scope: 'project' });
    assert.equal(missing.ok, false);
  } finally {
    delete globalThis.pi;
  }
});

test('skills.toggle and skills.delete reject ids that are not skill ids', async () => {
  writeHostConfig({});
  globalThis.pi = facade().pi;
  try {
    const toggle = await main.onPanelInvoke('skills.toggle', { id: '../../evil', enabled: false });
    assert.equal(toggle.ok, false, 'an arbitrary key was accepted');
    const config = JSON.parse(fs.readFileSync(path.join(HOST_DATA, 'config.json'), 'utf8'));
    assert.deepEqual(Object.keys(config.enabledSkills), [], 'an unvalidated key persisted in config.json');

    const longId = 'a'.repeat(400);
    const longToggle = await main.onPanelInvoke('skills.toggle', { id: longId, enabled: false });
    assert.equal(longToggle.ok, false, 'an oversized id was accepted');

    const del = await main.onPanelInvoke('skills.delete', { id: '../whatever', scope: 'project' });
    assert.equal(del.ok, false);

    assert.equal(store.isValidSkillId('demo'), true);
    assert.equal(store.isValidSkillId('../evil'), false);
  } finally {
    delete globalThis.pi;
  }
});

test('skills.organize only rewrites the scope the caller asked for', async () => {
  writeSkill(PROJECT_SKILL, PROJECT_SOURCE);
  writeSkill(GLOBAL_SKILL, GLOBAL_SOURCE);
  writeHostConfig({});
  globalThis.pi = facade().pi;
  try {
    const preview = await main.onPanelInvoke('skills.organize', {});
    assert.equal(preview.ok, true);
    assert.equal(preview.apply, false);
    assert.ok(
      preview.changes.some((entry) => entry.applied === false),
      'a preview must not claim to have written anything',
    );
    assert.equal(fs.readFileSync(GLOBAL_SKILL, 'utf8'), GLOBAL_SOURCE, 'a preview wrote to disk');

    // Default apply is the workspace scope the plugin can prove it owns.
    const projectOnly = await main.onPanelInvoke('skills.organize', { apply: true });
    const projectEntry = projectOnly.changes.find((entry) => entry.id === 'demo');
    const globalEntry = projectOnly.changes.find((entry) => entry.id === 'global-demo');
    assert.equal(projectEntry.applied, true, 'the project scope was not rewritten');
    assert.equal(globalEntry.applied, false, 'a global skill this plugin never created was rewritten unasked');
    assert.equal(fs.readFileSync(GLOBAL_SKILL, 'utf8'), GLOBAL_SOURCE, 'the global skill file was rewritten without a global confirmation');

    const explicit = await main.onPanelInvoke('skills.organize', { apply: true, scope: 'global' });
    assert.equal(explicit.applyScope, 'global');
    assert.equal(explicit.changes.find((entry) => entry.id === 'global-demo').applied, true);
    assert.match(fs.readFileSync(GLOBAL_SKILL, 'utf8'), /description: "Use when global things happen\."/);
  } finally {
    writeSkill(GLOBAL_SKILL, GLOBAL_SOURCE);
    writeSkill(PROJECT_SKILL, PROJECT_SOURCE);
    delete globalThis.pi;
  }
});
