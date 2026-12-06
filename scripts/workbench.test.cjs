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
