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
