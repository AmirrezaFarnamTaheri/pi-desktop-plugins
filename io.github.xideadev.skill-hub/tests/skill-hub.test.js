'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const skillStore = require('../src/skill-store.js');
const learningStore = require('../src/learning-store.js');
const reviewApply = require('../src/review-apply.js');
const extension = require('../src/extension.js');

test('deleteSkill rejects path traversal IDs', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-ws-'));
  try {
    assert.throws(() => skillStore.deleteSkill('../../etc/passwd', 'project', ws), /Invalid skill id/);
    assert.throws(() => skillStore.deleteSkill('foo/bar', 'project', ws), /Invalid skill id/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('saveSkill and deleteSkill manage project skills cleanly', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-crud-'));
  try {
    const saved = skillStore.saveSkill(
      {
        id: 'sample-workflow',
        scope: 'project',
        desc: 'Use when running sample verification.',
        triggers: ['verify', 'test'],
        content: '# Sample\n\n## When to Use\nTest\n',
      },
      ws,
    );
    assert.equal(saved.id, 'sample-workflow');
    assert.equal(saved.scope, 'project');
    assert.ok(fs.existsSync(saved.path));

    const deleted = skillStore.deleteSkill('sample-workflow', 'project', ws);
    assert.equal(deleted, true);
    assert.equal(fs.existsSync(saved.path), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('learningStore enforces full section quality and supports create/patch/archive/restore', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-learn-'));
  try {
    assert.throws(
      () => learningStore.createSkill(root, { name: 'too-thin', content: '---\nname: too-thin\ndescription: Short.\n---\nHi\n' }),
      /skill too thin/,
    );

    const longBody = [
      '---',
      'name: deploy-check',
      'description: Verify production deployment checks cleanly.',
      '---',
      '',
      '# Deploy Check',
      'Runs repeatable verification steps before and after deploying services to production environments.',
      '',
      '## When to Use',
      'Use when deploying a service, checking rollout status, or verifying health endpoints. Do not use for local unit tests.',
      '',
      '## Procedure',
      '1. Run `npm run build` and verify exit code 0.',
      '2. Inspect `/healthz` for HTTP 200 JSON `{ "ok": true }`.',
      '3. Run `npm test` and archive test artifacts cleanly.',
      '4. Repeat smoke checks across all active endpoints with deterministic headers and payloads to ensure zero regressions.',
      '5. Confirm database migrations applied and server logs report zero unhandled rejections during startup and warmup.',
      '',
      '## Pitfalls',
      '- HTTP 200 HTML error pages masquerading as JSON responses; always validate Content-Type.',
      '',
      '## Verification',
      'Confirm `npm test` exits 0 and `/healthz` returns JSON.',
      '',
      'Additional deterministic checklist notes for repeatable deployment verification across environments and CI runners.',
    ].join('\n');

    const created = learningStore.createSkill(root, { name: 'deploy-check', content: longBody, createdBy: 'agent' });
    assert.equal(created.ok, true);

    const patched = learningStore.patchSkill(root, {
      name: 'deploy-check',
      oldString: 'Confirm `npm test` exits 0',
      newString: 'Confirm `npm test` exits 0 with zero failures',
    });
    assert.equal(patched.ok, true);

    const archived = learningStore.archiveSkill(root, 'deploy-check');
    assert.equal(archived.ok, true);

    const restored = learningStore.restoreSkill(root, 'deploy-check');
    assert.equal(restored.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reviewApply extracts JSON from fenced LLM responses and skips empty ops', () => {
  const parsed = reviewApply.extractJson('```json\n{"decision":"update","reason":"empty","ops":[]}\n```');
  const norm = reviewApply.normalizeReview(parsed);
  assert.equal(norm.decision, 'skip');
  assert.deepEqual(norm.ops, []);
});

test('unified extension registers skill_manage, /learn, before_agent_start, and tool_call guard', () => {
  const hooks = new Map();
  const tools = [];
  const commands = [];
  extension({
    on(evt, fn) {
      if (!hooks.has(evt)) hooks.set(evt, []);
      hooks.get(evt).push(fn);
    },
    registerTool(t) {
      tools.push(t.name);
    },
    registerCommand(name) {
      commands.push(name);
    },
  });

  assert.ok(tools.includes('skill_manage'));
  assert.ok(commands.includes('learn'));
  assert.ok(hooks.has('before_agent_start'));
  assert.ok(hooks.has('tool_call'));
  assert.ok(hooks.has('agent_end'));

  const guard = hooks.get('tool_call')[0];
  const blocked = guard({ toolName: 'write', input: { path: '~/.agents/skills/demo/SKILL.md' } });
  assert.equal(blocked?.block, true);
});
