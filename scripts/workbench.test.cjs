'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { AsyncLocalStorage } = require('node:async_hooks');
const { resolveInside, rewriteBridgeCsp, emitScoped } = require('../shared/workbench-runtime.cjs');

test('absolute and relative workspace paths resolve identically, including new files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-'));
  try {
    const target = path.join(root, 'nested', 'new.txt');
    assert.equal(resolveInside(root, target), target);
    assert.equal(resolveInside(root, 'nested/new.txt'), target);
    assert.throws(() => resolveInside(root, path.join(root, '..', 'outside.txt')), { code: 'EACCES' });
    assert.throws(() => resolveInside(root, '../outside.txt'), { code: 'EACCES' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('workspace containment rejects symlink escapes for reads and new writes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-outside-'));
  try {
    fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => resolveInside(root, 'escape/new.txt'), { code: 'EACCES' });
    assert.throws(() => resolveInside(root, 'escape'), { code: 'EACCES' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('CSP enables same-origin bridge connectivity and preserves other directives', () => {
  const html = "<meta content=\"default-src 'none'; script-src 'self'; img-src data:\" http-equiv=\"Content-Security-Policy\">";
  assert.equal(rewriteBridgeCsp(html), "<meta content=\"default-src 'none'; script-src 'self'; img-src data:; connect-src 'self'\" http-equiv=\"Content-Security-Policy\">");
  assert.equal(rewriteBridgeCsp("<meta http-equiv=\"Content-Security-Policy\" content=\"connect-src 'none'; script-src 'none'\">"), "<meta http-equiv=\"Content-Security-Policy\" content=\"connect-src 'self'; script-src 'none'\">");
  assert.match(rewriteBridgeCsp("<meta http-equiv='Content-Security-Policy' content='default-src &#39;none&#39;'>"), /connect-src &#39;self&#39;/);
  assert.equal(rewriteBridgeCsp("<p>connect-src 'none'</p>"), "<p>connect-src 'none'</p>");
});

test('host events isolate plugin context and contain rejected listeners', async () => {
  const storage = new AsyncLocalStorage();
  const first = { pi: { id: 'first' }, events: new EventEmitter() };
  const second = { pi: { id: 'second' }, events: new EventEmitter() };
  const seen = [], errors = [];
  first.events.once('appearance:changed', async () => {
    await Promise.resolve();
    seen.push(storage.getStore().id);
    throw new Error('listener failure');
  });
  second.events.on('appearance:changed', () => seen.push(storage.getStore().id));
  await Promise.all([
    emitScoped(first, storage, 'appearance:changed', {}, (error) => errors.push(error.message)),
    emitScoped(second, storage, 'appearance:changed', {}, (error) => errors.push(error.message)),
  ]);
  assert.deepEqual(seen.sort(), ['first', 'second']);
  assert.deepEqual(errors, ['listener failure']);
  assert.equal(first.events.listenerCount('appearance:changed'), 0);
});


test('sample sessions activate, paginate, and expose an isolated log with a change stamp', () => {
  const { createSessionStore } = require('../shared/workbench-sessions.cjs');
  const store = createSessionStore([
    { sessionId: 'one', title: 'One', createdAt: 1000, updatedAt: 2000 },
    { sessionId: 'two', title: 'Two', createdAt: 1000, updatedAt: 2000 },
  ], { one: [{ id: 'm', role: 'assistant', content: 'demo', createdAt: 1500 }] });
  assert.equal(store.getActive().sessionId, 'one');
  assert.equal(store.activate('two').changed, true);
  assert.equal(store.activate('two').changed, false);
  assert.throws(() => store.activate('unknown'), { code: 'NOT_FOUND' });
  assert.equal(store.getActive().sessionId, 'two');
  assert.equal(store.get('one').sample, true);
  const old = store.getLogStamp('one');
  store.append('one', { role: 'user', content: 'real prompt' });
  assert.ok(store.getLogStamp('one').mtimeMs > old.mtimeMs);
  const page = store.listMessages({ sessionId: 'one', limit: 1 });
  assert.equal(page.nextCursor, '1');
  assert.equal(store.listMessages({ sessionId: 'one', cursor: page.nextCursor }).items[0].content, 'real prompt');
  assert.equal(store.getLog('one').entries[0].sample, true);
  assert.equal(store.getLog('one').entries[1].sample, false);
  assert.equal(store.getLog('two').entries.length, 0);
});


test('extension dry runs isolate module state, HOME, and workspace fixtures between requests', async () => {
  const { runExtensionSimulation } = require('../shared/workbench-extension-simulator.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'extension-fixture-'));
  const extension = path.join(root, 'extension.cjs');
  fs.writeFileSync(extension, [
    'const fs = require("node:fs"), path = require("node:path"), os = require("node:os");',
    'let count = 0;',
    'module.exports = (pi) => pi.on("tool_call", (event, ctx) => {',
    '  fs.writeFileSync(path.join(os.homedir(), "marker"), "written");',
    '  return { count: ++count, fixture: fs.readFileSync(path.join(ctx.cwd, "fixture.txt"), "utf8"), home: os.homedir() };',
    '});',
  ].join('\n'));
  try {
    const [a, b] = await Promise.all(['one', 'two'].map((value) =>
      runExtensionSimulation(extension, { hook: 'tool_call', fixtures: { 'fixture.txt': value } })));
    assert.equal(a.toolCallResult.decisions[0].count, 1);
    assert.equal(b.toolCallResult.decisions[0].count, 1);
    assert.equal(a.toolCallResult.decisions[0].fixture, 'one');
    assert.equal(b.toolCallResult.decisions[0].fixture, 'two');
    assert.notEqual(a.toolCallResult.decisions[0].home, b.toolCallResult.decisions[0].home);
    assert.equal(fs.existsSync(a.toolCallResult.decisions[0].home), false);
    assert.throws(() => runExtensionSimulation(extension, { fixtures: { '../escape': 'no' } }), { code: 'EACCES' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test('completion adapter reports no fake models and rejects unconfigured or mismatched model calls', async () => {
  const { createCompletionAdapter } = require('../shared/workbench-adapters.cjs');
  const disabled = createCompletionAdapter({});
  assert.deepEqual(disabled.models(), []);
  await assert.rejects(() => disabled.complete({}), /Configure/);
  const insecure = createCompletionAdapter({ PI_WORKBENCH_LLM_URL: 'http://remote.test/api', PI_WORKBENCH_LLM_MODEL: 'test' });
  assert.equal(insecure.enabled, false);
  const configured = createCompletionAdapter({ PI_WORKBENCH_LLM_URL: 'http://localhost:9000/v1/chat/completions', PI_WORKBENCH_LLM_MODEL: 'test' });
  await assert.rejects(() => configured.complete({ modelKey: 'other/model' }), /not configured/);
});

test('completion adapter uses only configured endpoint and returns real response text and usage', async () => {
  const { createCompletionAdapter } = require('../shared/workbench-adapters.cjs');
  const adapter = createCompletionAdapter({
    PI_WORKBENCH_LLM_URL: 'http://localhost:9000/v1/chat/completions', PI_WORKBENCH_LLM_MODEL: 'test', PI_WORKBENCH_LLM_API_KEY: 'test-token',
  }, async (url, opts) => {
    assert.equal(url, 'http://localhost:9000/v1/chat/completions');
    assert.equal(opts.headers.Authorization, 'Bearer test-token');
    assert.equal(opts.redirect, 'error');
    assert.deepEqual(JSON.parse(opts.body).messages, [{ role: 'system', content: 'system' }, { role: 'user', content: 'hello' }]);
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'response' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } }) };
  });
  const result = await adapter.complete({ modelKey: 'workbench/test', system: 'system', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(result.text, 'response');
  assert.equal(result.usage.inputTokens, 4);
  assert.equal(result.usage.outputTokens, 2);
});

test('prompt delivery waits for real model output and serializes same-session prompts', async () => {
  const { createCompletionAdapter, createSessionPromptQueue } = require('../shared/workbench-adapters.cjs');
  const { createSessionStore } = require('../shared/workbench-sessions.cjs');
  const store = createSessionStore([{ sessionId: 'one', createdAt: 1, updatedAt: 1 }], {});
  let call = 0;
  const completion = createCompletionAdapter({
    PI_WORKBENCH_LLM_URL: 'http://localhost:9000/completion', PI_WORKBENCH_LLM_MODEL: 'test',
  }, async (_, request) => {
    const index = ++call;
    const history = JSON.parse(request.body).messages;
    assert.equal(history.length, index === 1 ? 1 : 3);
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'reply ' + index } }] }) };
  });
  const prompt = createSessionPromptQueue({ store, completion });
  await Promise.all([prompt({ sessionId: 'one', content: 'first' }), prompt({ sessionId: 'one', content: 'second' })]);
  assert.deepEqual(store.listMessages({ sessionId: 'one' }).items.map((m) => m.content), ['first', 'reply 1', 'second', 'reply 2']);
  const noModel = createSessionPromptQueue({ store, completion: createCompletionAdapter({}) });
  await assert.rejects(() => noModel({ sessionId: 'one', content: 'not sent' }), /No workbench completion/);
  assert.equal(store.listMessages({ sessionId: 'one' }).items.length, 4);
});

test('browser adapter rejects disabled operations, forbidden protocols and non-allowlisted CDP', async () => {
  const { createBrowserAdapter } = require('../shared/workbench-adapters.cjs');
  const browser = createBrowserAdapter();
  await assert.rejects(() => browser.navigate({ url: 'https://example.com' }), /disabled/);
  await assert.rejects(() => browser.navigate({ url: 'file:///etc/passwd' }), /Only HTTP/);
  await assert.rejects(() => browser.cdp({ method: 'Browser.getCookies' }), /Unsupported CDP/);
});


test('shared appearance subscribers receive locale and theme changes without treating equal-length CSS as unchanged', () => {
  const vm = require('node:vm');
  const listeners = {};
  const root = { dataset: {}, getAttribute: () => null };
  const ctx = { window: { localStorage: { setItem() {} } }, document: { documentElement: root, hidden: false, addEventListener() {} }, setInterval: () => 1 };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../shared/appearance.js'), 'utf8'), ctx);
  const api = ctx.window.__appearance;
  const seen = [];
  api.onAppearanceChange((value) => seen.push(value));
  api.init({ invoke: async () => ({ base: 'light', locale: 'zh-CN' }), on: (event, handler) => { listeners[event] = handler; } });
  listeners['appearance:changed']({ base: 'dark', locale: 'zh-CN', pluginThemeCss: 'abc' });
  listeners['appearance:changed']({ base: 'dark', locale: 'zh-CN', pluginThemeCss: 'def' });
  listeners['appearance:changed']({ base: 'light' });
  assert.equal(seen.length, 3);
  assert.equal(seen[1].raw.pluginThemeCss, 'def');
  assert.equal(seen[2].locale, 'zh-CN');
});


test('modified workbench and plugin renderer scripts parse without syntax errors', () => {
  const vm = require('node:vm');
  const root = path.join(__dirname, '..');
  for (const relative of [
    'public/index.html',
    'local.pi.graph-dock/views/index.html',
    'io.github.czp0312.subscription-quota/views/quota.html',
  ]) {
    const html = fs.readFileSync(path.join(root, relative), 'utf8');
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (!/\bsrc\s*=/.test(match[1])) new vm.Script(match[2], { filename: relative });
    }
  }
  for (const relative of ['io.github.muzimu217.usage-dashboard/renderer/panel.js', 'shared/appearance.js', 'public/__pi-bridge.js']) {
    new vm.Script(fs.readFileSync(path.join(root, relative), 'utf8'), { filename: relative });
  }
});


test('fractional session limits produce reusable integer cursors', () => {
  const { createSessionStore } = require('../shared/workbench-sessions.cjs');
  const store = createSessionStore([{ sessionId: 's', createdAt: 1, updatedAt: 1 }], {});
  for (const content of ['a','b','c']) store.append('s', { role: 'user', content });
  const first = store.listMessages({ sessionId: 's', limit: 1.5 });
  assert.equal(first.nextCursor, '1');
  assert.equal(store.listMessages({ sessionId: 's', cursor: first.nextCursor }).items[0].content, 'b');
});

test('same-session prompt requested by turn listener cannot deadlock the queue', { timeout: 3000 }, async () => {
  const { createSessionStore } = require('../shared/workbench-sessions.cjs');
  const { createSessionPromptQueue } = require('../shared/workbench-adapters.cjs');
  const store = createSessionStore([{ sessionId: 's', createdAt: 1, updatedAt: 1 }], {});
  let finish;
  const completed = new Promise(resolve => { finish = resolve; });
  let prompt;
  prompt = createSessionPromptQueue({ store, completion: {
    enabled: true, models: () => [{ id: 'test' }],
    complete: async () => ({ text: 'reply', usage: {} }),
  }, onTurn: async ({ user }) => {
    if (user.content === 'first') { await prompt({ sessionId: 's', content: 'followup' }); finish(); }
  } });
  await prompt({ sessionId: 's', content: 'first' });
  await completed;
  assert.deepEqual(store.listMessages({ sessionId: 's' }).items.map(m => m.content), ['first', 'reply', 'followup', 'reply']);
});

test('appearance preserves cached locale and host palette across overrides and ignores stale reads', async () => {
  const vm = require('node:vm');
  const root = { dataset: { theme: 'dark' }, lang: 'zh-CN', getAttribute: () => 'dark' };
  const ctx = { window: { localStorage: { setItem() {} }, __appearanceBoot: {
    cached: { base: 'dark', locale: 'zh-CN' },
    resolveLocale: x => String(x).startsWith('zh') ? 'zh-CN' : 'en',
    applyAppearance: x => x,
  } }, document: { documentElement: root, hidden: false, addEventListener() {} }, setInterval: () => 1 };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../shared/appearance.js'), 'utf8'), ctx);
  const api = ctx.window.__appearance;
  let push, resolveRead;
  api.init({ invoke: () => new Promise(resolve => { resolveRead = resolve; }), on: (_, fn) => { push = fn; } });
  push({ base: 'dark' });
  assert.equal(api.current().locale, 'zh-CN');
  api.setThemeOverride('light');
  push({ locale: 'en' });
  api.setThemeOverride(null);
  assert.equal(api.current().base, 'dark');
  push({ base: 'light', locale: 'zh-CN' });
  resolveRead({ base: 'dark', locale: 'en' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.current().base, 'light');
  assert.equal(api.current().locale, 'zh-CN');
});

test('extension tool_result preserves simulated failure state', async () => {
  const { runExtensionSimulation } = require('../shared/workbench-extension-simulator.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-result-'));
  try {
    const entry = path.join(root, 'extension.cjs');
    fs.writeFileSync(entry, 'module.exports = api => api.on("tool_result", event => ({ isError: event.isError === true }));');
    const result = await runExtensionSimulation(entry, { hook: 'tool_call', calls: [{ toolName: 'example', result: 'failed', isError: true }] });
    assert.equal(result.toolCallHistory[0].resultDecisions[0].isError, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Git reports changes through a symlinked workspace path', () => {
  const { execFileSync } = require('node:child_process');
  const { workspaceChanges } = require('../shared/git-runner.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-git-link-'));
  try {
    const repo = path.join(root, 'repo'), link = path.join(root, 'link');
    fs.mkdirSync(repo);
    execFileSync('git', ['init', repo], { stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'changed.txt'), 'new');
    fs.symlinkSync(repo, link, process.platform === 'win32' ? 'junction' : 'dir');
    const actual = workspaceChanges(link);
    assert.equal(actual.repo, true, JSON.stringify(actual));
    assert.equal(actual.changes['changed.txt'], 'untracked', JSON.stringify(actual));
    fs.mkdirSync(path.join(repo, 'nested'));
    fs.writeFileSync(path.join(repo, 'nested', 'inside.txt'), 'new');
    const nested = workspaceChanges(path.join(link, 'nested'));
    assert.equal(nested.repo, true, JSON.stringify(nested));
    assert.deepEqual({ ...nested.changes }, { 'inside.txt': 'untracked' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
