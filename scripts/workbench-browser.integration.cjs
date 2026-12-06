'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright');
const { createCompletionAdapter, createBrowserAdapter, createSessionPromptQueue } = require('../shared/workbench-adapters.cjs');
const { createSessionStore } = require('../shared/workbench-sessions.cjs');
const ROOT = path.resolve(__dirname, '..');

async function fixture(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startWorkbench(data) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: '0', PI_WORKBENCH_HOST: '127.0.0.1',
      PI_WORKBENCH_DATA_DIR: data, PI_THEME: 'light', PI_LOCALE: 'en',
      PI_WORKBENCH_LLM_URL: '', PI_WORKBENCH_LLM_MODEL: '', PI_WORKBENCH_LLM_API_KEY: '',
      PI_WORKBENCH_BROWSER: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const ended = once(child, 'exit');
  let url;
  try {
    url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Workbench startup timed out: ' + log)), 20000);
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('exit', (code) => { clearTimeout(timer); reject(new Error('Workbench exited (' + code + '): ' + log)); });
      child.stderr.on('data', chunk => { log += chunk; });
      child.stdout.on('data', chunk => {
        log += chunk;
        const match = log.match(/Workbench listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
  } catch (error) {
    child.kill();
    await ended.catch(() => {});
    throw error;
  }
  return {
    url,
    async close() { if (child.exitCode === null && child.signalCode === null) child.kill(); await ended; },
    async json(route, body) {
      const response = await fetch(url + route, body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
      const value = await response.json();
      assert.ok(response.ok, 'HTTP ' + response.status + ': ' + JSON.stringify(value));
      return value;
    },
  };
}

test('real HTTP model transport and ordered session replies on localhost', { timeout: 30000 }, async () => {
  const requests = [];
  const local = await fixture(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()), auth: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: 'fixture reply ' + requests.length } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }));
  });
  try {
    const completion = createCompletionAdapter({
      PI_WORKBENCH_LLM_URL: local.url + '/v1/chat/completions',
      PI_WORKBENCH_LLM_MODEL: 'fixture', PI_WORKBENCH_LLM_API_KEY: 'test-only',
    });
    const store = createSessionStore([{ sessionId: 'session', createdAt: 1, updatedAt: 1 }], {});
    const turns = [];
    const submit = createSessionPromptQueue({ store, completion, onTurn: (turn) => turns.push(turn) });
    await Promise.all([submit({ sessionId: 'session', content: 'first' }), submit({ sessionId: 'session', content: 'second' })]);
    assert.deepEqual(requests.map(r => r.path), ['/v1/chat/completions', '/v1/chat/completions']);
    assert.equal(requests[0].auth, 'Bearer test-only');
    assert.deepEqual(requests[1].body.messages.map(m => m.content), ['first', 'fixture reply 1', 'second']);
    assert.deepEqual(store.listMessages({ sessionId: 'session' }).items.map(m => m.content), ['first', 'fixture reply 1', 'second', 'fixture reply 2']);
    assert.equal(turns[1].usage.outputTokens, 3);
  } finally { await local.close(); }
});

test('real Chromium CDP adapter interacts with a local form', { timeout: 60000 }, async () => {
  const local = await fixture((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><title>Local CDP fixture</title><input id="field"><button id="submit" onclick="document.body.dataset.value=document.querySelector(\'#field\').value">Apply</button>');
  });
  const adapter = createBrowserAdapter({ enabled: true });
  const evaluate = async (expression) => (await adapter.cdp({ method: 'Runtime.evaluate', params: { expression, returnByValue: true } })).result.value;
  try {
    assert.equal((await adapter.navigate({ url: local.url })).ok, true);
    assert.equal(await evaluate('document.title'), 'Local CDP fixture');
    await evaluate('document.querySelector("#field").focus(); true');
    await adapter.cdp({ method: 'Input.insertText', params: { text: 'CDP fixture value' } });
    assert.equal(await evaluate('document.querySelector("#field").value'), 'CDP fixture value');
    await evaluate('document.querySelector("#submit").click(); true');
    assert.equal(await evaluate('document.body.dataset.value'), 'CDP fixture value');
    await assert.rejects(() => adapter.cdp({ method: 'Browser.getCookies' }), /Unsupported CDP/);
  } finally { await adapter.close(); await local.close(); }
});

test('workbench HTTP settings survive restart, and Chromium follows sessions and Graph Dock appearance', { timeout: 120000 }, async () => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-http-'));
  let workbench, browser;
  const plugin = 'local.pi-trajectory';
  const graph = 'local.pi.graph-dock';
  const invoke = (id, channel, payload = {}) => workbench.json('/api/plugins/' + id + '/invoke', { channel, payload });
  try {
    workbench = await startWorkbench(data);
    const list = await workbench.json('/api/plugins');
    assert.equal(list.capabilities.completion, false);
    assert.equal(list.capabilities.browser, false);
    assert.equal(list.capabilities.nativeDesktop, false);
    assert.ok(list.plugins.some(p => p.id === plugin));
    assert.ok(list.sessions.length >= 2);
    const [first, second] = list.sessions;
    await workbench.json('/api/plugins/' + plugin + '/settings', { integrationMarker: 'persisted' });
    await workbench.close();
    workbench = await startWorkbench(data);
    const persisted = await invoke(plugin, 'plugin.getSettings');
    assert.equal(persisted.integrationMarker, 'persisted');
    const snapshot = await invoke(plugin, 'traj.snapshot', { sessionId: first.sessionId });
    assert.equal(snapshot.header.sessionId, first.sessionId);
    assert.ok(snapshot.records.length > 0);
    const stamp = await invoke(plugin, 'traj.stamp', { sessionId: first.sessionId });
    assert.ok(stamp.stamp.size > 0);
    const failedCopy = await fetch(workbench.url + '/api/plugins/' + plugin + '/invoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'clipboard.writeText', payload: { text: 'fixture' } }) });
    assert.equal(failedCopy.status, 501);
    assert.equal((await failedCopy.json()).ok, false);

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    const screenshots = path.join(ROOT, 'workbench-test-artifacts');
    await fs.mkdir(screenshots, { recursive: true });
    await page.goto(workbench.url);
    const panel = page.frameLocator('#stage iframe');
    const choose = id => page.locator('#pluginList .plugin-item').filter({ hasText: id }).click();
    await choose(plugin);
    await panel.locator('#title').filter({ hasText: first.title }).waitFor({ timeout: 20000 });
    await page.locator('#sessionSelect').selectOption(second.sessionId);
    await panel.locator('#title').filter({ hasText: second.title }).waitFor({ timeout: 20000 });
    assert.equal((await invoke(plugin, 'session.getActive')).sessionId, second.sessionId);
    await page.screenshot({ path: path.join(screenshots, 'trajectory.png') });

    await choose(graph);
    await panel.locator('#canvas svg .node').first().waitFor({ timeout: 30000 });
    await page.screenshot({ path: path.join(screenshots, 'graph-light.png') });
    // API-driven changes must reach an existing browser view, including other clients.
    await workbench.json('/api/appearance', { theme: 'dark', locale: 'zh-CN' });
    await page.locator('html[data-theme="dark"]').waitFor({ timeout: 20000 });
    await panel.locator('html[data-theme="dark"]').waitFor({ timeout: 20000 });
    await panel.locator('h1').filter({ hasText: '依赖关系' }).waitFor({ timeout: 20000 });
    await page.screenshot({ path: path.join(screenshots, 'graph-dark-zh.png') });
    await page.setViewportSize({ width: 900, height: 750 });
    await panel.locator('#canvas svg .node').first().waitFor();
    await page.screenshot({ path: path.join(screenshots, 'graph-narrow.png') });
  } finally {
    if (browser) await browser.close();
    if (workbench) await workbench.close();
    await fs.rm(data, { recursive: true, force: true });
  }
});
