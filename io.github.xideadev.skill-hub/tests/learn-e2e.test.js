'use strict';

/**
 * `learn` exercised end to end through the two documented host facades, not
 * through unit stubs:
 *
 *  - the agent sidecar facade from shared/workbench-extension-worker.cjs
 *    (`on`, `registerTool`, `registerCommand`, `sendMessage`),
 *  - the plugin-process facade from server.js
 *    (`commands.register`, `ui.showToast`, `agent.complete`, `models.list`,
 *    `workspace.get`, `plugin.getDataPath`).
 *
 * The chain a user actually walks: run /learn -> the distilled prompt reaches
 * the model -> the model calls skill_manage -> a SKILL.md lands in the global
 * skills root with a usage entry -> the next turn injects it. Each link is
 * asserted separately so a break is named instead of inferred.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// src/ reads os.homedir() and the environment at call time, so redirect first.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-learn-'));
const HOME = path.join(ROOT, 'home');
const DATA = path.join(ROOT, 'data');
const WS = path.join(ROOT, 'workspace');
for (const dir of [HOME, DATA, WS]) fs.mkdirSync(dir, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.PI_SKILL_HUB_DATA_DIR = DATA;

const extension = require('../src/extension.js');
const learningStore = require('../src/learning-store.js');
const main = require('../main.js');
const manifest = require('../manifest.json');

const GLOBAL_ROOT = path.join(HOME, '.agents', 'skills');
const DEBUG_LOG = path.join(HOME, '.pi', 'agent', 'prompt.d', '_debug.log');

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function skillDoc(name, note) {
  const body = [
    `# ${name}`,
    '',
    'One repeatable workflow, captured from a finished turn. It does not replace the',
    'repository README and it does not cover local unit-test authoring.',
    note ? `\n${note}\n` : '',
    '## When to Use',
    'Use when the user asks to deploy a service, check a rollout, or verify a health',
    'endpoint after a release. Do not use for local unit tests, dependency bumps, or',
    'documentation edits.',
    '',
    '## Procedure',
    '1. Run `npm run build` and confirm exit code 0.',
    '2. Run `node scripts/smoke.cjs --target production` and confirm the line',
    '   `smoke: ok` in stdout.',
    '3. Inspect `/healthz` and confirm HTTP 200 with JSON `{ "ok": true }`.',
    '4. Compare the published revision (`git rev-parse --short HEAD`) with the',
    '   revision reported by `/version`; they must be identical.',
    '5. Tail `journalctl -u app --since "-5 min"` and confirm there is no unhandled',
    '   rejection and no restart loop.',
    '6. Record the rollout id printed by `kubectl rollout status deploy/app` in the',
    '   task notes before closing the task.',
    '',
    '## Pitfalls',
    '- HTTP 200 carrying an HTML error page looks like success: check Content-Type.',
    '- A green build with a stale artifact: compare the published revision, not the',
    '  exit code of the upload step.',
    '',
    '## Verification',
    '`npm test` exits 0, `/healthz` returns JSON with `"ok": true`, and `/version`',
    'reports the same commit that was just built.',
    '',
  ].join('\n');
  return [
    '---',
    `name: ${name}`,
    'description: Use when deploying a service and verifying the rollout.',
    '---',
    '',
    body,
  ].join('\n');
}

/** The agent sidecar facade, as documented by the workbench extension worker. */
function agentHost({ channel = 'sendMessage', ui = true } = {}) {
  const hooks = new Map();
  const tools = new Map();
  const commands = new Map();
  const sent = [];
  const toasts = [];
  const pi = {
    on(event, handler) {
      if (!hooks.has(event)) hooks.set(event, []);
      hooks.get(event).push(handler);
    },
    agent: {
      async registerTool(tool) {
        if (tool && tool.name) tools.set(tool.name, tool);
      },
    },
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    plugin: {
      async getDataPath() {
        return DATA;
      },
      async getSettings() {
        return {};
      },
    },
  };
  if (channel) pi[channel] = (text) => sent.push(String(text));
  const ctx = { cwd: WS, sessionId: 'session-learn' };
  if (ui) ctx.ui = { notify: (message) => toasts.push(String(message)) };
  return { pi, hooks, tools, commands, sent, toasts, ctx };
}

/** The plugin-process facade, as documented by the workbench host (server.js). */
function pluginHost({ channel = null } = {}) {
  const commands = new Map();
  const sent = [];
  const toasts = [];
  const record = { commands, sent, toasts, service: null };
  const pi = {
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
        return { path: WS, name: 'workspace' };
      },
    },
    commands: {
      async register(cmd) {
        if (cmd && cmd.id) commands.set(cmd.id, cmd);
      },
      async unregister(id) {
        commands.delete(id);
      },
    },
    events: { on() {} },
    services: {
      async register(rec) {
        record.service = rec;
      },
    },
    ui: {
      async showToast(message) {
        toasts.push(String(message));
      },
    },
  };
  if (channel) pi[channel] = (text) => sent.push(String(text));
  record.pi = pi;
  return record;
}

function resetLearned() {
  fs.rmSync(GLOBAL_ROOT, { recursive: true, force: true });
}

test('/learn on the agent facade reaches the model, writes the file, and is injected next turn', async () => {
  resetLearned();
  const host = agentHost();
  extension(host.pi);

  assert.ok(host.commands.has('learn'), '/learn was never registered on the agent facade');
  const command = host.commands.get('learn');
  assert.equal(typeof command.handler, 'function', '/learn was registered without a handler');

  // 1. the user runs `/learn distill the deploy checklist we just ran`
  await command.handler('distill the deploy checklist we just ran', host.ctx);

  assert.equal(host.sent.length, 1, 'the /learn handler never sent anything to the model');
  assert.match(host.sent[0], /\[skill-learning \/learn\]/);
  assert.match(host.sent[0], /distill the deploy checklist we just ran/);
  assert.match(String(host.toasts.at(-1)), /Queued \/learn/);

  // 2. the model answers by calling skill_manage
  const manage = host.tools.get('skill_manage');
  assert.ok(manage, 'skill_manage was not registered, so /learn has nothing to write with');
  const result = await manage.execute(
    { action: 'create', name: 'deploy-checklist', content: skillDoc('deploy-checklist') },
    host.ctx,
  );
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, true, `skill_manage refused the create: ${payload.error}`);

  // 3. a file exists where Skill Hub and the Skills UI look
  const file = path.join(GLOBAL_ROOT, 'deploy-checklist', 'SKILL.md');
  assert.ok(fs.existsSync(file), `no SKILL.md under ${GLOBAL_ROOT}`);

  // 4. the usage index knows the skill
  const usage = JSON.parse(
    fs.readFileSync(path.join(GLOBAL_ROOT, '.skill-learning', 'usage.json'), 'utf8'),
  );
  assert.equal(usage['deploy-checklist'] && usage['deploy-checklist'].created_by, 'agent');
  assert.ok(
    learningStore.listSkills(GLOBAL_ROOT).some((s) => s.name === 'deploy-checklist'),
    'the learned skill is not in the managed catalog',
  );

  // 5. the next turn injects it
  const next = await host.hooks.get('before_agent_start')[0](
    { systemPrompt: 'BASE PROMPT', prompt: 'deploy the service to production' },
    host.ctx,
  );
  assert.ok(next && typeof next.systemPrompt === 'string', 'the next turn got no system prompt back');
  assert.match(next.systemPrompt, /deploy-checklist/);
});

test('/learn says something actionable on a host with no message channel', async () => {
  resetLearned();
  const host = agentHost({ channel: null, ui: true });
  extension(host.pi);
  await host.commands.get('learn').handler('distill something', host.ctx);

  assert.equal(host.sent.length, 0);
  assert.equal(host.toasts.length, 1, '/learn failed without saying anything');
  assert.match(
    host.toasts[0],
    /skill_manage/,
    `the message names no way forward: ${host.toasts[0]}`,
  );
});

test('/learn with no message channel and no UI leaves a trace instead of failing silently', async () => {
  resetLearned();
  const host = agentHost({ channel: null, ui: false });
  extension(host.pi);
  await assert.rejects(
    async () => host.commands.get('learn').handler('distill something', host.ctx),
    /skill_manage|sendMessage/,
    'the command returned quietly, so the user sees a dead slash command',
  );
  assert.ok(fs.existsSync(DEBUG_LOG), 'nothing was written to the shared debug log');
  assert.match(fs.readFileSync(DEBUG_LOG, 'utf8'), /learn-no-channel/);
});

test('/learn whose send fails on a UI-less host errors instead of looking queued', async () => {
  resetLearned();
  const host = agentHost({ channel: 'sendMessage', ui: false });
  host.pi.sendMessage = () => {
    throw new Error('session is not accepting messages');
  };
  extension(host.pi);
  await assert.rejects(
    async () => host.commands.get('learn').handler('distill something', host.ctx),
    /session is not accepting messages/,
    'the send failure was swallowed and the command looked successful',
  );
  assert.match(fs.readFileSync(DEBUG_LOG, 'utf8'), /learn-send-fail session is not accepting messages/);
});
test('every command the manifest advertises is registered by the plugin process', async () => {
  const host = pluginHost();
  globalThis.pi = host.pi;
  try {
    await main.onLoad();
    const declared = (manifest.contributes.commands || []).map((c) => c.id);
    const missing = declared.filter((id) => !host.commands.has(id));
    assert.deepEqual(
      missing,
      [],
      `manifest commands the plugin never registers (selecting one is a 404): ${missing.join(', ')}`,
    );
  } finally {
    await main.onUnload();
    delete globalThis.pi;
  }
});

test('the palette /learn entry either forwards the prompt or tells the user how to run it', async () => {
  const forwarded = pluginHost({ channel: 'sendMessage' });
  globalThis.pi = forwarded.pi;
  try {
    await main.onLoad();
    const cmd = forwarded.commands.get('skill-hub.learn');
    assert.ok(cmd, 'the plugin process never registered the namespaced palette command');
    assert.equal(forwarded.commands.has('learn'), false, 'the plugin palette must not shadow the agent /learn command');
    assert.equal(typeof cmd.run, 'function', 'the registered `learn` command has no run()');
    await cmd.run();
    assert.equal(forwarded.sent.length, 1, 'the palette entry never reached the model');
    assert.match(forwarded.sent[0], /\[skill-learning \/learn\]/);
  } finally {
    await main.onUnload();
    delete globalThis.pi;
  }

  // No channel on this facade: the entry must not be a dead click.
  const plain = pluginHost();
  globalThis.pi = plain.pi;
  try {
    await main.onLoad();
    await plain.commands.get('skill-hub.learn').run();
    assert.equal(plain.toasts.length, 1, 'the palette entry did nothing and said nothing');
    assert.match(plain.toasts[0], /\/learn|skill_manage/, plain.toasts[0]);
  } finally {
    await main.onUnload();
    delete globalThis.pi;
  }
});

test('a queued review drained from the panel lands as a learned skill the panel can list', async () => {
  resetLearned();
  const host = pluginHost();
  host.pi.models = {
    async list() {
      return [{ key: 'test/model' }];
    },
  };
  host.pi.agent = {
    async complete() {
      return {
        text: JSON.stringify({
          decision: 'update',
          reason: 'reusable release check',
          ops: [{ action: 'create', name: 'panel-learned', content: skillDoc('panel-learned') }],
        }),
      };
    },
  };
  globalThis.pi = host.pi;
  try {
    const qdir = learningStore.queueDir(GLOBAL_ROOT);
    fs.mkdirSync(qdir, { recursive: true });
    fs.writeFileSync(
      path.join(qdir, '0001-job.json'),
      `${JSON.stringify(
        {
          v: 1,
          id: '0001-job',
          workspace: WS,
          toolCallCount: 14,
          createdAt: new Date().toISOString(),
          learnedCatalog: [],
          skillBodies: [],
          messages: [{ role: 'user', content: 'verify the staging rollout end to end' }],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    const res = await main.onPanelInvoke('learning.reviewNow', {});
    assert.equal(res.ok, true, res.error);
    assert.equal(res.drained, 1, `the queued job was not drained: ${JSON.stringify(res)}`);
    assert.ok(
      fs.existsSync(path.join(GLOBAL_ROOT, 'panel-learned', 'SKILL.md')),
      'the review reported success but wrote no SKILL.md',
    );

    const list = await main.onPanelInvoke('learning.list', {});
    assert.equal(list.ok, true, list.error);
    assert.ok(
      list.skills.some((s) => s.name === 'panel-learned'),
      'the learned view does not list the skill the review just wrote',
    );
  } finally {
    await main.onUnload();
    delete globalThis.pi;
  }
});

test('restoreSkill refuses an archive path outside this root (defect from the audit)', () => {
  resetLearned();
  const outside = path.join(ROOT, 'outside-archive', 'deploy-checklist-1');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'SKILL.md'), skillDoc('deploy-checklist'), 'utf8');
  const meta = learningStore.metaDir(GLOBAL_ROOT);
  fs.mkdirSync(meta, { recursive: true });
  fs.writeFileSync(
    path.join(meta, 'usage.json'),
    JSON.stringify(
      {
        'deploy-checklist': {
          created_by: 'agent',
          created_at: new Date().toISOString(),
          archived_at: new Date().toISOString(),
          archive_path: outside,
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  assert.throws(() => learningStore.restoreSkill(GLOBAL_ROOT, 'deploy-checklist'), /no archive/);
  assert.ok(fs.existsSync(outside), 'the restore renamed a directory from outside the skills root');
  assert.ok(
    !fs.existsSync(path.join(GLOBAL_ROOT, 'deploy-checklist')),
    'the out-of-root archive was copied back into the skills root',
  );
});
