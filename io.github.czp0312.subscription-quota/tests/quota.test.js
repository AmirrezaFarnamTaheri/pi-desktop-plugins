'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { recommendAccounts } = require('../lib/recommendations.js');
const quota = require('../main.js');

test('recommendAccounts flags highest-priority available plugin account and marks exhausted accounts', () => {
  const now = Date.now();
  const future = new Date(now + 3600_000).toISOString();
  const accounts = [
    {
      id: 'exhausted',
      provider: 'anthropic',
      source: 'plugin',
      priority: 1,
      status: 'ok',
      windows: [{ period: 'session', usedPercent: 100, remainingPercent: 0, resetsAt: future }],
    },
    {
      id: 'backup',
      provider: 'anthropic',
      source: 'plugin',
      priority: 5,
      status: 'ok',
      windows: [{ period: 'session', usedPercent: 40, remainingPercent: 60, resetsAt: future }],
    },
    {
      id: 'primary',
      provider: 'anthropic',
      source: 'plugin',
      priority: 2,
      status: 'ok',
      windows: [{ period: 'session', usedPercent: 20, remainingPercent: 80, resetsAt: future }],
    },
  ];
  const annotated = recommendAccounts(accounts, now);
  assert.equal(annotated[0].availability, 'exhausted');
  assert.equal(annotated[0].recommended, false);
  assert.equal(annotated[1].availability, 'available');
  assert.equal(annotated[1].recommended, false);
  assert.equal(annotated[2].availability, 'available');
  assert.equal(annotated[2].recommended, true);
});

test('quota.setDemo and quota.snapshot return deterministic demo accounts and invalidate stale cache', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-test-'));
  const prevPi = globalThis.pi;
  const settings = { autoDetect: false, demoMode: false, refreshSeconds: 300 };

  globalThis.pi = {
    plugin: {
      getDataPath: () => dataDir,
      getSettings: async () => ({ ...settings }),
      setSettings: async (next) => {
        Object.assign(settings, next);
        return { ...settings };
      },
    },
    commands: { register: async () => {}, unregister: async () => {} },
    ui: { openPanel: async () => {} },
    shell: { openExternal: async () => {} },
    net: { fetch: async () => ({ status: 500, headers: {}, bodyText: '{}' }) },
  };

  try {
    await quota.onLoad();
    const initial = await quota.onPanelInvoke('quota.snapshot', { force: false });
    assert.equal(initial.demo, false);

    // Flip setting directly to confirm cache invalidation detects demoMode change
    settings.demoMode = true;
    const demoSnap = await quota.onPanelInvoke('quota.snapshot', { force: false });
    assert.equal(demoSnap.demo, true);
    assert.equal(demoSnap.accounts.length, 4);

    const offSnap = await quota.onPanelInvoke('quota.setDemo', { enabled: false });
    assert.equal(offSnap.demo, false);
    assert.equal(settings.demoMode, false);

    await quota.onUnload();
  } finally {
    globalThis.pi = prevPi;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a custom source can POST a body and read a remaining fraction as used percent', async () => {
  const prevPi = globalThis.pi;
  let captured = null;
  globalThis.pi = {
    net: {
      fetch: async (request) => {
        captured = request;
        return {
          status: 200,
          bodyText: JSON.stringify({
            userStatus: {
              cascades: [
                { label: 'Gemini 3 Pro', quotaInfo: { remainingFraction: 0.25, resetTime: '2031-01-01T00:00:00Z' } },
                { label: 'Gemini 3 Flash', quotaInfo: { remainingFraction: 1 } },
              ],
            },
          }),
        };
      },
    },
  };
  try {
    const settings = {
      sources: [{
        vendor: 'antigravity',
        label: 'Antigravity (language server)',
        url: 'http://127.0.0.1:9123/exa.language_server_pb.LanguageServerService/GetUserStatus',
        method: 'POST',
        headers: { 'X-Codeium-Csrf-Token': 'csrf', 'Connect-Protocol-Version': '1' },
        body: { wrapper_data: {} },
        windows: [{
          path: 'userStatus.cascades',
          remainingField: 'quotaInfo.remainingFraction',
          resetField: 'quotaInfo.resetTime',
          period: 'session',
        }],
      }],
    };
    const account = await quota.collectGeneric(settings, { id: 'antigravity', name: 'Antigravity' });
    assert.equal(captured.method, 'POST');
    assert.equal(captured.body, '{"wrapper_data":{}}');
    assert.equal(captured.headers['X-Codeium-Csrf-Token'], 'csrf');
    assert.equal(captured.headers['content-type'], 'application/json');
    assert.equal(account.status, 'ok');
    // 0.25 remaining is 75 used; 1 remaining is 0 used. Reading the fraction as
    // "used" would have produced 25 and 100 instead.
    assert.equal(account.windows.some((w) => Math.round(w.usedPercent) === 75), true);
    assert.equal(account.windows.every((w) => Math.round(w.usedPercent) !== 25), true);
  } finally {
    globalThis.pi = prevPi;
  }
});

test('a GET source that carries a body is rejected rather than sent without it', async () => {
  const prevPi = globalThis.pi;
  globalThis.pi = { net: { fetch: async () => ({ status: 200, bodyText: '{}' }) } };
  try {
    const settings = { sources: [{ vendor: 'demo', url: 'https://example.com/quota', body: { q: 1 } }] };
    await assert.rejects(
      () => quota.collectGeneric(settings, { id: 'demo', name: 'Demo' }),
      (error) => error.code === 'UNSUPPORTED',
    );
  } finally {
    globalThis.pi = prevPi;
  }
});

test('server cooldown is enforced at the request boundary and isolated by credential', async () => {
  const prevPi = globalThis.pi;
  let calls = 0;
  globalThis.pi = { net: { fetch: async () => {
    calls++;
    return { status: 429, headers: { 'Retry-After': '36000' }, bodyText: '{}' };
  } } };
  const vendor = { id: 'custom', name: 'Custom' };
  const settings = { sources: [{ vendor: 'custom', url: 'https://example.com/audit-quota' }], credentials: { custom: 'test-credential-a' } };
  try {
    const start = Date.now();
    await assert.rejects(() => quota.collectGeneric(settings, vendor), e => e.retryAt >= start + 36_000_000);
    await assert.rejects(() => quota.collectGeneric(settings, vendor), e => e.retryAt >= start + 36_000_000);
    assert.equal(calls, 1, 'manual retries must not bypass Retry-After');
    await assert.rejects(() => quota.collectGeneric({ ...settings, credentials: { custom: 'test-credential-b' } }, vendor));
    assert.equal(calls, 2, 'another credential has an independent cooldown');
  } finally { globalThis.pi = prevPi; }
});

test("an active server cooldown survives plugin restart without persisting credentials", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quota-restart-"));
  const prevPi = globalThis.pi;
  const entry = require.resolve("../main.js");
  const old = require.cache[entry];
  let calls = 0;
  globalThis.pi = {
    plugin: { getDataPath: async () => dir },
    net: { fetch: async () => {
      calls++;
      return { status: 429, headers: { "Retry-After": "600" }, bodyText: "{}" };
    } },
  };
  const vendor = { id: "restart", name: "Restart" };
  const settings = { sources: [{ vendor: "restart", url: "https://example.com/restart-quota" }], credentials: { restart: "fixture-private-credential" } };
  try {
    await assert.rejects(() => quota.collectGeneric(settings, vendor), e => e.retryAt > Date.now());
    delete require.cache[entry];
    const restarted = require("../main.js");
    await assert.rejects(() => restarted.collectGeneric(settings, vendor), e => e.retryAt > Date.now());
    assert.equal(calls, 1);
    const ledger = fs.readFileSync(path.join(dir, "quota-cooldowns.json"), "utf8");
    assert.doesNotMatch(ledger, /fixture-private-credential|example\.com/);
    fs.writeFileSync(path.join(dir, "quota-cooldowns.json"), "{ damaged");
    await assert.rejects(() => restarted.collectGeneric({ ...settings, credentials: { restart: "other-fixture" } }, vendor), /cooldown|ledger/i);
    assert.equal(calls, 1, "damaged persisted cooldowns must not be bypassed");
  } finally {
    require.cache[entry] = old;
    globalThis.pi = prevPi;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
