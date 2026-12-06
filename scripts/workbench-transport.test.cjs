'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createPluginBus, matchesTopic, fetchForPlugin } = require('../shared/workbench-transport.cjs');
const record = (id, permissions, extra = {}) => ({ id, manifest: { permissions, ...extra } });
const flush = () => new Promise(resolve => setImmediate(resolve));

test('bus respects declared topic patterns, excludes self, isolates payloads and delivers in subscriber context', async () => {
  const storage = new AsyncLocalStorage(), errors = [], seen = [];
  const bus = createPluginBus({ run: (rec, fn) => storage.run(rec.id, fn), onError: error => errors.push(error.message) });
  const a = record('a', ['bus.publish', 'bus.subscribe'], { contributes: { bus: { publish: ['notes.**'], subscribe: ['notes.**'] } } });
  const b = record('b', ['bus.subscribe'], { contributes: { bus: { subscribe: ['notes.*'] } } });
  const c = record('c', ['bus.subscribe'], { contributes: { bus: { subscribe: ['notes.*'] } } });
  await bus.subscribe(a, 'notes.**', () => seen.push('self'));
  const unsubscribe = await bus.subscribe(b, 'notes.*', message => {
    seen.push([storage.getStore(), message.from, message.payload.count]); message.payload.count = 99; throw new Error('contained');
  });
  await bus.subscribe(c, 'notes.ready', message => seen.push([storage.getStore(), message.from, message.payload.count]));
  await assert.rejects(() => bus.subscribe(c, 'notes.**', () => {}), { code: 'PERMISSION_DENIED' });
  assert.equal((await bus.publish(a, 'notes.ready', { count: 1 })).delivered, 2);
  await flush();
  assert.deepEqual(seen, [['b', 'a', 1], ['c', 'a', 1]]);
  assert.deepEqual(errors, ['contained']);
  await unsubscribe();
  await bus.publish(a, 'notes.ready', { count: 2 });
  await flush();
  assert.deepEqual(seen.at(-1), ['c', 'a', 2]);
  assert.equal(matchesTopic('notes.*', 'notes.one.two'), false);
  assert.equal(matchesTopic('notes.**', 'notes'), false);
  assert.equal(matchesTopic('notes.**', 'notes.one.two'), true);
  await assert.rejects(() => bus.publish(a, 'other.ready', {}), { code: 'PERMISSION_DENIED' });
});

test('bus caps subscriber count, payload size and publisher rate', async () => {
  const a = record('a', ['bus.publish', 'bus.subscribe'], { contributes: { bus: { publish: ['events.*'], subscribe: ['events.*'] } } });
  let now = 1000;
  const bus = createPluginBus({ now: () => now });
  for (let i = 0; i < 16; i++) await bus.subscribe(a, 'events.*', () => {});
  await assert.rejects(() => bus.subscribe(a, 'events.*', () => {}), { code: 'LIMIT_EXCEEDED' });
  await assert.rejects(() => bus.publish(a, 'events.tick', 'x'.repeat(65537)), { code: 'INVALID_ARGUMENT' });
  for (let i = 0; i < 100; i++) await bus.publish(a, 'events.tick');
  await assert.rejects(() => bus.publish(a, 'events.tick'), { code: 'RATE_LIMITED' });
  now += 10000;
  await bus.publish(a, 'events.tick');
});

test('network allowlist blocks undeclared domains and redirect destinations before making requests', async () => {
  const p = record('p', ['net.fetch'], { net: { domains: ['api.example.test', '*.allowed.test'] } });
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push({ url, opts });
    return new Response('', { status: 302, headers: { location: 'https://forbidden.test/secret' } });
  };
  await assert.rejects(() => fetchForPlugin(p, { url: 'https://forbidden.test' }, undefined, fetch), { code: 'PERMISSION_DENIED' });
  await assert.rejects(() => fetchForPlugin(p, { url: 'https://allowed.test' }, undefined, fetch), { code: 'PERMISSION_DENIED' });
  await assert.rejects(() => fetchForPlugin(p, { url: 'file:///tmp/test' }, undefined, fetch), { code: 'INVALID_ARGUMENT' });
  assert.equal(calls.length, 0);
  await assert.rejects(() => fetchForPlugin(p, { url: 'https://api.example.test' }, undefined, fetch), { code: 'PERMISSION_DENIED' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.redirect, 'manual');
  const unauthorized = record('q', [], { net: { domains: ['api.example.test'] } });
  await assert.rejects(() => fetchForPlugin(unauthorized, { url: 'https://api.example.test' }, undefined, fetch), { code: 'PERMISSION_DENIED' });
});

test('allowed redirects drop cross-origin credentials and return native-style bounded text and binary results', async () => {
  const p = record('p', ['net.fetch'], { net: { domains: ['api.example.test', '*.allowed.test'] } });
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push({ url, authorization: opts.headers.get('authorization'), key: opts.headers.get('x-api-key') });
    return calls.length === 1 ? new Response('', { status: 302, headers: { location: 'https://sub.allowed.test/' } }) :
      new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  const result = await fetchForPlugin(p, { url: 'https://api.example.test', headers: { Authorization: 'test-secret', 'X-API-Key': 'test-key' } }, undefined, fetch);
  assert.equal(result.bodyText, 'hello');
  assert.equal(calls[0].authorization, 'test-secret');
  assert.equal(calls[1].authorization, null);
  assert.equal(calls[1].key, null);
  const binary = await fetchForPlugin(p, { url: 'https://api.example.test', responseType: 'base64', maxResponseBytes: 4 }, undefined, async () => new Response(Uint8Array.from([1, 2, 3])));
  assert.equal(binary.bodyBase64, 'AQID');
  await assert.rejects(() => fetchForPlugin(p, { url: 'https://api.example.test', maxResponseBytes: 2 }, undefined, async () => new Response('too large')), { code: 'RESPONSE_TOO_LARGE' });
});


test('URL/init fetch enforces the explicit response byte limit', async () => {
  const p = record('p', ['net.fetch'], { net: { domains: ['api.example.test'] } });
  await assert.rejects(() => fetchForPlugin(p, 'https://api.example.test', { maxResponseBytes: 2 },
    async () => new Response('123')), { code: 'RESPONSE_TOO_LARGE' });
  const result = await fetchForPlugin(p, 'https://api.example.test', { maxResponseBytes: 3 },
    async () => new Response('123', { headers: { 'content-type': 'text/plain' } }));
  assert.ok(result instanceof Response);
  assert.equal(await result.text(), '123');
});
