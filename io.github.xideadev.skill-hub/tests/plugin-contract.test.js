'use strict';

/**
 * Regression tests for the defects a real-host pass found in 0.3.0:
 * a turn that threw instead of injecting, tool registration that never reached
 * the agent facade, config written into the install directory, the workspace
 * resolved from the wrong field, and `skills.organize` rewriting frontmatter
 * without saying so.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Everything under src/ reads os.homedir() and process.env at call time, so the
// redirect has to be in place before the modules are loaded.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-contract-'));
const HOME = path.join(ROOT, 'home');
const DATA = path.join(ROOT, 'data');
const WS = path.join(ROOT, 'workspace');
for (const dir of [HOME, DATA, WS]) fs.mkdirSync(dir, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.PI_SKILL_HUB_DATA_DIR = DATA;

const SKILL_DIR = path.join(WS, '.agents', 'skills', 'demo');
const SKILL_FILE = path.join(SKILL_DIR, 'SKILL.md');
const SKILL_SOURCE = [
  '---',
  'name: demo',
  'description: use when demonstrating the skill index.',
  '---',
  '',
  '# Demo',
  '',
  'Body text so the injection test has something to index.',
  '',
].join('\n');

const PLUGIN_DATA_CONFIG = path.join(__dirname, '..', 'data', 'config.json');
const PLUGIN_DATA_BEFORE = fs.existsSync(PLUGIN_DATA_CONFIG)
  ? fs.readFileSync(PLUGIN_DATA_CONFIG, 'utf8')
  : null;

const extension = require('../src/extension.js');
const store = require('../src/skill-store.js');
const main = require('../main.js');

after(() => {
  if (PLUGIN_DATA_BEFORE === null) {
    fs.rmSync(PLUGIN_DATA_CONFIG, { force: true });
  } else if (fs.readFileSync(PLUGIN_DATA_CONFIG, 'utf8') !== PLUGIN_DATA_BEFORE) {
    fs.writeFileSync(PLUGIN_DATA_CONFIG, PLUGIN_DATA_BEFORE, 'utf8');
  }
  fs.rmSync(ROOT, { recursive: true, force: true });
});

function resetConfig() {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(
    path.join(DATA, 'config.json'),
    JSON.stringify(
      { schemaVersion: 1, enabledSkills: {}, directInjections: {}, projectBindings: {}, sessionBindings: {} },
      null,
      2,
    ),
    'utf8',
  );
}

function writeSkill(content) {
  fs.mkdirSync(SKILL_DIR, { recursive: true });
  fs.writeFileSync(SKILL_FILE, content, 'utf8');
}

/** An extension context shaped like the host's: hooks only, tools on `agent`. */
function extensionFacade() {
  const hooks = new Map();
  const tools = [];
  const pi = {
    on(event, handler) {
      if (!hooks.has(event)) hooks.set(event, []);
      hooks.get(event).push(handler);
    },
    agent: {
      async registerTool(tool) {
        tools.push(tool);
      },
    },
  };
  return { pi, hooks, tools };
}

function hostFacade(workspaceRecord) {
  return {
    plugin: {
      async getDataPath() {
        return DATA;
      },
      async getSettings() {
        return {};
      },
    },
    workspace: {
      async get() {
        return workspaceRecord;
      },
    },
    commands: {
      async register() {},
      async unregister() {},
    },
    events: { on() {} },
    services: {
      async register(record) {
        this.record = record;
      },
    },
  };
}

test('agent facade with only agent.registerTool still registers both tools', async () => {
  resetConfig();
  const { pi, tools } = extensionFacade();
  extension(pi);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['skill_manage', 'skill_trial']);
  for (const tool of tools) assert.equal(typeof tool.execute, 'function');
});

test('older hosts that expose registerTool on the context keep working', async () => {
  resetConfig();
  const registered = [];
  extension({
    on() {},
    registerTool(tool) {
      registered.push(tool.name);
    },
  });
  assert.deepEqual(registered.sort(), ['skill_manage', 'skill_trial']);
});

test('before_agent_start injects the skill index instead of throwing', async () => {
  resetConfig();
  writeSkill(SKILL_SOURCE);
  const { pi, hooks } = extensionFacade();
  extension(pi);
  // Nothing in the harness catches this: before the fix the bare
  // refreshRankerMode() call outside the try threw ReferenceError on every turn.
  const first = await hooks.get('before_agent_start')[0](
    { systemPrompt: 'BASE PROMPT', prompt: 'demonstrate the skill index' },
    { cwd: WS, sessionId: 'session-1' },
  );
  assert.ok(first && typeof first.systemPrompt === 'string', 'no systemPrompt was returned');
  assert.match(first.systemPrompt, /# Available Skills \(Skill Hub\)/);
  assert.match(first.systemPrompt, /`demo`/);

  const second = await hooks.get('before_agent_start')[0](
    { systemPrompt: first.systemPrompt },
    { cwd: WS, sessionId: 'session-1' },
  );
  assert.equal(second, undefined, 'an already-injected index must not be added twice');
});

test('config is read and written under the host data directory', async () => {
  resetConfig();
  globalThis.pi = hostFacade({ path: WS });
  const before = fs.readFileSync(PLUGIN_DATA_CONFIG, 'utf8');
  try {
    const res = await main.onPanelInvoke('skills.toggle', { id: 'other', enabled: false });
    assert.equal(res.ok, true);

    const hostConfig = path.join(DATA, 'config.json');
    assert.ok(fs.existsSync(hostConfig), 'config.json was not written to the host data directory');
    const saved = JSON.parse(fs.readFileSync(hostConfig, 'utf8'));
    assert.equal(saved.enabledSkills.other, false);
    assert.equal(
      fs.readFileSync(PLUGIN_DATA_CONFIG, 'utf8'),
      before,
      'the install-directory config must not be touched',
    );
  } finally {
    delete globalThis.pi;
  }
});

test('workspace root is found from ws.path and from ws.root', async () => {
  resetConfig();
  writeSkill(SKILL_SOURCE);
  try {
    for (const key of ['path', 'root']) {
      globalThis.pi = hostFacade({ [key]: WS, name: 'workspace' });
      const res = await main.onPanelInvoke('skills.list', {});
      assert.equal(res.ok, true, `skills.list failed for ws.${key}: ${res.error}`);
      assert.equal(
        path.resolve(res.currentWorkspace),
        path.resolve(WS),
        `ws.${key} was not used as the current workspace`,
      );
      assert.ok(
        res.skills.some((skill) => skill.id === 'demo'),
        `the project skill was not listed for ws.${key}`,
      );
    }
  } finally {
    delete globalThis.pi;
  }
});

test('skills.organize reports every change and writes nothing without { apply: true }', async () => {
  resetConfig();
  writeSkill(SKILL_SOURCE);
  globalThis.pi = hostFacade({ path: WS });
  try {
    const preview = await main.onPanelInvoke('skills.organize', {});
    assert.equal(preview.ok, true);
    assert.equal(preview.apply, false);
    assert.ok(Array.isArray(preview.changes), 'the proposed changes must be reported');
    const proposal = preview.changes.find((entry) => entry.id === 'demo');
    assert.ok(proposal, 'the demo skill was not reported');
    assert.equal(proposal.path, SKILL_FILE);
    assert.equal(proposal.before, 'use when demonstrating the skill index.');
    assert.equal(proposal.after, 'Use when demonstrating the skill index.');
    assert.equal(proposal.applied, false);
    assert.equal(preview.updatedCount, 0);
    assert.equal(fs.readFileSync(SKILL_FILE, 'utf8'), SKILL_SOURCE, 'frontmatter was rewritten without apply');

    const applied = await main.onPanelInvoke('skills.organize', { apply: true });
    assert.equal(applied.ok, true);
    assert.equal(applied.apply, true);
    const written = applied.changes.find((entry) => entry.id === 'demo');
    assert.ok(written && written.applied === true, 'the applied change was not reported as applied');
    assert.equal(applied.updatedCount, 1);
    assert.match(fs.readFileSync(SKILL_FILE, 'utf8'), /description: "Use when demonstrating the skill index\."/);
  } finally {
    writeSkill(SKILL_SOURCE);
    delete globalThis.pi;
  }
});

test('the description preview is the text the writer actually writes', async () => {
  resetConfig();
  const quoted = [
    '---',
    'name: demo',
    'description: use when the tool says "done" and stops.',
    '---',
    '',
    '# Demo',
    '',
    'Body text so the file parses.',
    '',
  ].join('\n');
  writeSkill(quoted);
  globalThis.pi = hostFacade({ path: WS });
  try {
    const preview = await main.onPanelInvoke('skills.organize', {});
    const proposal = preview.changes.find((entry) => entry.id === 'demo');
    assert.ok(proposal, 'the demo skill was not reported');
    assert.doesNotMatch(
      proposal.after,
      /"/,
      'the preview promised an internal double quote the writer rewrites to an apostrophe',
    );
    assert.equal(proposal.applied, false, 'the preview must not write');

    const applied = await main.onPanelInvoke('skills.organize', { apply: true });
    const written = applied.changes.find((entry) => entry.id === 'demo');
    assert.equal(written.applied, true, 'the change was not written');
    const parsed = store.parseSkillFile(SKILL_FILE, 'demo', 'project');
    assert.equal(written.after, parsed.desc, 'the preview text and the text on disk disagree');
    assert.equal(written.after, proposal.after, 'preview and apply disagree');
  } finally {
    writeSkill(SKILL_SOURCE);
    delete globalThis.pi;
  }
});

test('the agent facade calls skill_manage as execute(args, context)', async () => {
  resetConfig();
  const { pi, tools } = extensionFacade();
  extension(pi);
  const tool = tools.find((entry) => entry.name === 'skill_manage');
  assert.ok(tool, 'skill_manage was not registered on the agent facade');

  const body = [
    '---',
    'name: args-first',
    'description: Verify production deployment checks cleanly.',
    '---',
    '',
    '# Args First',
    'Runs repeatable verification steps before and after deploying services to production environments.',
    '',
    '## When to Use',
    'Use when deploying a service, checking rollout status, or verifying health endpoints. Do not use for local unit tests.',
    '',
    '## Procedure',
    '1. Run `npm run build` and verify exit code 0.',
    '2. Inspect `/healthz` for HTTP 200 JSON `{ "ok": true }`.',
    '3. Run `npm test` and archive test artifacts cleanly.',
    '4. Repeat smoke checks across all active endpoints with deterministic headers and payloads.',
    '5. Confirm database migrations applied and server logs report zero unhandled rejections during startup and warmup.',
    '',
    '## Pitfalls',
    '- HTTP 200 HTML error pages masquerading as JSON responses; always validate Content-Type.',
    '- A green build with a stale deployment artifact: check the published revision, not just the exit code.',
    '',
    '## Verification',
    'Confirm `npm test` exits 0 and `/healthz` returns JSON.',
    '',
  ].join('\n');

  const result = await tool.execute(
    { action: 'create', name: 'args-first', content: body },
    { cwd: WS, sessionId: 'session-1' },
  );
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, true, `skill_manage read its action from the context object: ${payload.error}`);

  const bad = await tool.execute({ action: 'nonsense', name: 'args-first' }, { cwd: WS });
  const badPayload = JSON.parse(bad.content[0].text);
  assert.equal(badPayload.ok, false);
  assert.match(badPayload.error, /unknown action "nonsense"/);
});

test('panel RPC failures come back as { ok: false, error } instead of rejecting', async () => {
  resetConfig();
  globalThis.pi = hostFacade({ path: WS });
  try {
    const invalid = await main.onPanelInvoke('skills.save', {});
    assert.equal(invalid.ok, false);
    assert.equal(typeof invalid.error, 'string');

    const nullPayload = await main.onPanelInvoke('skills.list', null);
    assert.equal(nullPayload.ok, true);

    const unknown = await main.onPanelInvoke('no.such.channel', null);
    assert.equal(unknown.ok, false);
    assert.match(unknown.error, /unknown channel/);
  } finally {
    delete globalThis.pi;
  }
});

test('unload stops the registered service even when the host cannot unregister it', async () => {
  resetConfig();
  const pi = hostFacade({ path: WS });
  globalThis.pi = pi;
  let stops = 0;
  try {
    await main.onLoad();
    const record = pi.services.record;
    assert.ok(record, 'the skill-reviewer service was not registered');
    assert.equal(record.id, 'skill-reviewer');
    const realStop = record.stop;
    record.stop = () => {
      stops += 1;
      realStop();
    };
    record.start();
    await main.onUnload();
    assert.equal(stops, 1, 'unload did not stop the service it registered');
  } finally {
    if (pi.services.record && typeof pi.services.record.stop === 'function') {
      try {
        pi.services.record.stop();
      } catch {}
    }
    delete globalThis.pi;
  }
});

test('the shared prompt debug log is capped and rotated once', async () => {
  resetConfig();
  const promptDir = path.join(HOME, '.pi', 'agent', 'prompt.d');
  fs.mkdirSync(promptDir, { recursive: true });
  const live = path.join(promptDir, '_debug.log');
  const oversized = `${'x'.repeat(300 * 1024)}\n`;
  fs.writeFileSync(live, oversized, 'utf8');

  const { pi } = extensionFacade();
  extension(pi);

  const rotated = `${live}.1`;
  assert.ok(fs.existsSync(rotated), 'the oversized debug log was not rotated');
  assert.equal(fs.readFileSync(rotated, 'utf8'), oversized);
  const liveSize = fs.existsSync(live) ? fs.statSync(live).size : 0;
  assert.ok(liveSize < 8192, `the live debug log was not capped (${liveSize} bytes)`);
});
