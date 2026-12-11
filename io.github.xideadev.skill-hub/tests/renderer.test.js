'use strict';

/**
 * Renderer regressions from the PR review.
 *
 * The panel script lives inside renderer/index.html, so these tests run the real
 * script against a minimal DOM stub: the renderer must treat a resolved
 * `{ ok: false }` as a failure (a rejected save used to close the editor and
 * report "Saved"), and the rewrite report must name the skill it changed — a
 * global and a project skill can share an id — and must outlive the 2.4 s toast.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');

function elementStub(tag) {
  const children = [];
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    children,
    dataset: {},
    attrs: {},
    listeners: new Map(),
    queries: new Map(),
    value: '',
    textContent: '',
    title: '',
    id: '',
    className: '',
    type: '',
    checked: false,
    disabled: false,
    hidden: false,
    readOnly: false,
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() {
        return false;
      },
    },
  };
  node.setAttribute = (name, value) => {
    node.attrs[name] = String(value);
  };
  node.getAttribute = (name) =>
    Object.prototype.hasOwnProperty.call(node.attrs, name) ? node.attrs[name] : null;
  node.removeAttribute = (name) => {
    delete node.attrs[name];
  };
  node.append = (...nodes) => {
    children.push(...nodes);
  };
  node.querySelector = (selector) => {
    if (!node.queries.has(selector)) node.queries.set(selector, elementStub('span'));
    return node.queries.get(selector);
  };
  node.querySelectorAll = () => [];
  node.addEventListener = (type, handler) => {
    if (!node.listeners.has(type)) node.listeners.set(type, []);
    node.listeners.get(type).push(handler);
  };
  node.dispatch = (type, event) => {
    for (const handler of node.listeners.get(type) || []) handler(event || {});
  };
  node.focus = () => {};
  node.scrollIntoView = () => {};
  node.closest = () => null;
  return node;
}

function createDocument() {
  const byId = new Map();
  return {
    byId,
    addEventListener() {},
    createElement: (tag) => elementStub(tag),
    getElementById(id) {
      if (!byId.has(id)) {
        const node = elementStub('div');
        node.id = id;
        byId.set(id, node);
      }
      return byId.get(id);
    },
  };
}

function createTimers() {
  const queue = [];
  return {
    queue,
    setTimeout(fn, ms) {
      queue.push({ fn, ms, cancelled: false });
      return queue.length;
    },
    clearTimeout(id) {
      const timer = queue[id - 1];
      if (timer) timer.cancelled = true;
    },
    runAll() {
      for (const timer of queue) if (!timer.cancelled) timer.fn();
      queue.length = 0;
    },
  };
}

/** Run the panel script the way the host runs it: one inline `<script>`, no modules. */
function loadRenderer({ invoke }) {
  const start = HTML.indexOf('<script>');
  const end = HTML.lastIndexOf('</script>');
  assert.ok(start !== -1 && end > start, 'renderer/index.html has no inline script');
  const script = HTML.slice(start + '<script>'.length, end);

  const document = createDocument();
  const timers = createTimers();
  const sandbox = {
    document,
    console,
    confirm: () => true,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    HTMLInputElement: class HTMLInputElement {},
    Element: class Element {},
    window: { pluginBridge: { invoke }, setTimeout: timers.setTimeout },
  };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(script, context, { filename: 'renderer/index.html' });
  return { context, document, timers };
}

function fillEditor(document, { id, desc }) {
  document.getElementById('formId').value = id;
  document.getElementById('formScope').value = 'project';
  document.getElementById('formDesc').value = desc;
  document.getElementById('formTriggers').value = '';
  document.getElementById('formContent').value = '# Demo';
  document.getElementById('formInjectionType').value = 'index';
  document.getElementById('editorSection').hidden = false;
}

test('a rejected save keeps the editor open and never reports "Saved"', async () => {
  const { context, document } = loadRenderer({
    invoke: async (channel) =>
      channel === 'skills.list'
        ? { ok: true, skills: [] }
        : { ok: false, error: 'Skill id must be lowercase letters, digits or hyphens' },
  });

  // The panel accepts a dot in an id; the plugin does not. The id clears the
  // client-side checks and comes back rejected, which is the case that used to
  // close the editor and claim the skill was saved.
  fillEditor(document, { id: 'demo.one', desc: 'Use when demonstrating.' });
  await context.saveSkill();

  assert.equal(
    document.getElementById('editorSection').hidden,
    false,
    'a rejected save closed the editor and threw the edits away',
  );
  const message = document.getElementById('hubToast').textContent;
  assert.doesNotMatch(message, /^Saved/, 'a rejected save was reported as saved');
  assert.match(message, /Could not save/);
  assert.match(message, /lowercase letters/, 'the plugin reason was not shown to the user');
});

test('an accepted save still closes the editor and names the skill', async () => {
  const { context, document } = loadRenderer({
    invoke: async (channel) =>
      channel === 'skills.list'
        ? { ok: true, skills: [] }
        : { ok: true, skill: { id: 'demo' } },
  });

  fillEditor(document, { id: 'demo', desc: 'Use when demonstrating.' });
  await context.saveSkill();

  assert.equal(document.getElementById('editorSection').hidden, true);
  assert.equal(document.getElementById('hubToast').textContent, 'Saved demo');
});
test('the rewrite report names scope and path and outlives the toast', async () => {
  const changes = [
    {
      id: 'demo',
      scope: 'global',
      path: path.join('/home', 'user', '.agents', 'skills', 'demo', 'SKILL.md'),
      before: 'old global',
      after: 'new global',
      applied: true,
    },
    {
      id: 'demo',
      scope: 'project',
      path: path.join('/ws', '.agents', 'skills', 'demo', 'SKILL.md'),
      before: 'old project',
      after: 'new project',
      applied: true,
    },
  ];
  const { context, document, timers } = loadRenderer({
    invoke: async (channel) =>
      channel === 'skills.organize'
        ? { ok: true, apply: true, total: 2, updatedCount: 2, changes }
        : { ok: true, skills: [] },
  });

  await context.normalizeDescriptions();

  const report = document.getElementById('normalizeReport');
  assert.ok(report, 'the renderer has no persistent rewrite report');
  assert.equal(report.hidden, false, 'the rewrite report was not shown');

  const rows = document.getElementById('normalizeReportList').children.map((node) => node.textContent);
  const text = rows.join('\n');
  for (const change of changes) {
    assert.ok(text.includes(change.path), `no row naming ${change.path}`);
    assert.ok(text.includes(change.scope), `no scope for ${change.path}`);
  }

  // The toast is transient; the report has to survive it.
  timers.runAll();
  assert.equal(
    document.getElementById('normalizeReport').hidden,
    false,
    'the rewrite report vanished with the toast',
  );
  assert.equal(document.getElementById('normalizeReportList').children.length, changes.length);

  document.getElementById('dismissReportBtn').dispatch('click');
  assert.equal(document.getElementById('normalizeReport').hidden, true, 'the report cannot be dismissed');
});
