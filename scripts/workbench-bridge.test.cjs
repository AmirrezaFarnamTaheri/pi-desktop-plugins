'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function bridgeHarness({ clipboard, popup } = {}) {
  const handlers = {}, toasts = [], opens = [];
  const parent = { postMessage: (message, origin) => toasts.push({ message, origin }) };
  const window = {
    parent, location: { href: 'http://127.0.0.1:3000/plugin/view.html', origin: 'http://127.0.0.1:3000' },
    addEventListener: (name, fn) => { handlers[name] = fn; },
    open: (...args) => { opens.push(args); return popup; },
  };
  const document = { currentScript: { src: 'http://127.0.0.1:3000/__pi-bridge.js?pluginId=demo' }, documentElement: { style: { setProperty() {} } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/__pi-bridge.js'), 'utf8'), {
    window, document, navigator: { clipboard }, URL, console,
  });
  return { bridge: window.pluginBridge, parent, handlers, toasts, opens };
}

test('clipboard denial rejects rather than pretending text was copied', async () => {
  const { bridge, toasts } = bridgeHarness({ clipboard: { writeText: async () => { throw new Error('denied'); } } });
  await assert.rejects(() => bridge.invoke('clipboard.writeText', { text: 'not copied' }), /clipboard/i);
  assert.equal(toasts.some(({ message }) => /copied/i.test(message.message)), false);
});

test('clipboard success requires an actual successful write', async () => {
  const writes = [];
  const { bridge } = bridgeHarness({ clipboard: { writeText: async (value) => writes.push(value) } });
  assert.equal((await bridge.invoke('clipboard.writeText', { text: 'real copy' })).ok, true);
  assert.deepEqual(writes, ['real copy']);
});

test('external links require HTTP(S) and a real browser popup', async () => {
  const opened = [];
  const popup = { opener: {}, location: { replace: (url) => opened.push(url) }, close() {} };
  const { bridge, opens } = bridgeHarness({ popup });
  await assert.rejects(() => bridge.invoke('shell.openExternal', { url: 'javascript:alert(1)' }), /HTTP|URL/i);
  assert.equal(opens.length, 0);
  assert.equal((await bridge.invoke('shell.openExternal', { url: 'https://example.test/' })).ok, true);
  assert.equal(popup.opener, null);
  assert.deepEqual(opened, ['https://example.test/']);
  const denied = bridgeHarness();
  await assert.rejects(() => denied.bridge.invoke('shell.openExternal', { url: 'https://example.test/' }), /blocked|popup/i);
});

test('host messages require both the real parent and exact same origin', () => {
  const { bridge, parent, handlers } = bridgeHarness();
  const events = [];
  bridge.on('session:activated', (payload) => events.push(payload.sessionId));
  const data = { __piHostEvent: true, event: 'session:activated', payload: { sessionId: 'target' } };
  handlers.message({ source: parent, origin: 'https://untrusted.test', data });
  handlers.message({ source: {}, origin: 'http://127.0.0.1:3000', data });
  assert.deepEqual(events, []);
  handlers.message({ source: parent, origin: 'http://127.0.0.1:3000', data });
  assert.deepEqual(events, ['target']);
});
