'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wb = require('../main.js');

test('preferredPort uses isolated CN and Global loopback ports', () => {
  assert.equal(wb.preferredPort('cn'), 41831);
  assert.equal(wb.preferredPort('global'), 41841);
});

test('thinkingLevelsFor and modelDisplayName handle empty and declared model configs cleanly', () => {
  assert.deepEqual(wb.thinkingLevelsFor({ id: 'plain' }), ['off']);
  assert.deepEqual(
    wb.thinkingLevelsFor({
      id: 'reasoning',
      supportedEfforts: ['low', 'high', 'medium'],
      canDisableThinking: true,
    }),
    ['off', 'low', 'medium', 'high']
  );
  assert.equal(wb.modelDisplayName({ id: 'glm-5.3', name: 'GLM-5.3', multiplier: 0.5 }), 'GLM-5.3 · x0.50');
  assert.equal(wb.modelDisplayName({ id: 'custom', name: 'Custom' }), 'Custom');
});

test('onLoad registers provider-host service and responds to xd.status and xd.doctor', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-'));
  const prevPi = globalThis.pi;
  const commands = new Map();
  const services = new Map();
  let currentSettings = { enabled: false, distribution: 'priority' };

  globalThis.pi = {
    plugin: {
      getDataPath: () => dataDir,
      getManifest: () => ({ id: 'local.pi-desktop-workbuddy', version: '0.1.0' }),
      getSettings: async () => ({ ...currentSettings }),
      setSettings: async (next) => {
        Object.assign(currentSettings, next);
        return { ...currentSettings };
      },
    },
    commands: {
      register: async (c) => commands.set(c.id, c),
      unregister: async (id) => commands.delete(id),
    },
    services: {
      register: async (s) => services.set(s.id, s),
      unregister: async (id) => services.delete(id),
    },
    events: { on() {}, off() {}, emit() {} },
    ui: { showToast: async () => {}, openPanel: async () => {} },
  };

  try {
    await wb.onLoad();
    assert.ok(services.has('provider-host'));
    assert.ok(commands.has('xdpool.doctor'));

    const status = await wb.onPanelInvoke('xd.status');
    assert.equal(status.pluginVersion, '0.1.0');
    assert.deepEqual(status.regions, ['cn', 'global']);

    const doc = await wb.onPanelInvoke('xd.doctor');
    assert.equal(typeof doc.ok, 'boolean');
    assert.ok(Array.isArray(doc.findings));

    await wb.onUnload();
    assert.equal(commands.size, 0);
  } finally {
    globalThis.pi = prevPi;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
