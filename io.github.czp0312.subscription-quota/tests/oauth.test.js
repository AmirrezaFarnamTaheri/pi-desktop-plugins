'use strict';

// `lib/oauth.js` and `lib/auth-store.js` had no tests at all: the refresh path,
// the token endpoint's failure modes and the encrypted store were only ever
// verified by hand. Each case below is one of those behaviours.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAuth } = require('../lib/oauth.js');
const { createAuthStore } = require('../lib/auth-store.js');

const EXPIRED = Date.now() - 60_000;

function account(overrides = {}) {
  return {
    id: 'acc-1',
    vendor: 'anthropic',
    label: 'anthropic 1',
    credential: { access: 'old-access', refresh: 'old-refresh', expires: EXPIRED },
    ...overrides,
  };
}

function memoryStore(accounts) {
  let saved = { version: 2, accounts: JSON.parse(JSON.stringify(accounts)) };
  const store = {
    saves: 0,
    async load() {
      return JSON.parse(JSON.stringify(saved));
    },
    async save(value) {
      store.saves += 1;
      saved = JSON.parse(JSON.stringify(value));
    },
    current() {
      return saved;
    },
  };
  return store;
}

function fakePi(dataDir, fetch, calls) {
  return {
    plugin: { getDataPath: async () => dataDir },
    net: {
      fetch: async (request) => {
        calls.push(request);
        return fetch(request, calls.length);
      },
    },
    shell: { openExternal: async () => {} },
  };
}

function makeAuth({ accounts = [account()], fetch, dataDir, now } = {}) {
  const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'quota-oauth-'));
  const store = memoryStore(accounts);
  const calls = [];
  const auth = createAuth(fakePi(dir, fetch, calls), { store, ...(now ? { now } : {}) });
  return { auth, store, calls, dataDir: dir };
}

function tokenResponse(overrides = {}) {
  return {
    status: 200,
    headers: {},
    bodyText: JSON.stringify({
      access_token: 'fresh-access',
      refresh_token: 'fresh-refresh',
      expires_in: 3600,
      ...overrides,
    }),
  };
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('three concurrent refresh calls share one token request', async () => {
  const { auth, store, calls, dataDir } = makeAuth({ fetch: async () => tokenResponse() });
  try {
    const tokens = await Promise.all([
      auth.credential('acc-1'),
      auth.credential('acc-1'),
      auth.credential('acc-1'),
    ]);
    assert.deepEqual(
      tokens.map((token) => token.token),
      ['fresh-access', 'fresh-access', 'fresh-access'],
    );
    assert.equal(calls.length, 1, 'a concurrent refresh must be deduped to one POST');
    assert.equal(store.saves, 1, 'the refreshed credential must be persisted once');
    assert.equal(store.current().accounts[0].credential.access, 'fresh-access');
  } finally {
    cleanup(dataDir);
  }
});

test('the 60 s margin refreshes at the boundary and keeps a token with more time left', async () => {
  const now = 1_800_000_000_000;
  const boundary = makeAuth({
    accounts: [account({ credential: { access: 'old', refresh: 'r', expires: now + 60_000 } })],
    fetch: async () => tokenResponse(),
    now: () => now,
  });
  try {
    assert.equal((await boundary.auth.credential('acc-1')).token, 'fresh-access');
    assert.equal(boundary.calls.length, 1, 'a token expiring exactly at the margin is refreshed');
  } finally {
    cleanup(boundary.dataDir);
  }

  const later = makeAuth({
    accounts: [account({ credential: { access: 'old', refresh: 'r', expires: now + 60_001 } })],
    fetch: async () => tokenResponse(),
    now: () => now,
  });
  try {
    assert.equal((await later.auth.credential('acc-1')).token, 'old');
    assert.equal(later.calls.length, 0, '1 ms past the margin is not refreshed');
  } finally {
    cleanup(later.dataDir);
  }
});

test('an HTML body with a 200 from the token endpoint is an invalid response', async () => {
  const { auth, dataDir } = makeAuth({
    fetch: async () => ({ status: 200, headers: {}, bodyText: '<html>401 from the edge</html>' }),
  });
  try {
    await assert.rejects(
      () => auth.credential('acc-1'),
      (error) => {
        assert.equal(error.code, 'AUTH_INVALID_RESPONSE');
        return true;
      },
    );
  } finally {
    cleanup(dataDir);
  }
});

test('an oversized token response is rejected before it is parsed', async () => {
  const huge = JSON.stringify({
    access_token: 'fresh-access',
    refresh_token: 'fresh',
    expires_in: 3600,
    padding: 'x'.repeat(1_200_000),
  });
  const { auth, dataDir } = makeAuth({
    fetch: async () => ({ status: 200, headers: {}, bodyText: huge }),
  });
  try {
    await assert.rejects(() => auth.credential('acc-1'), (error) => error.code === 'AUTH_INVALID_RESPONSE');
  } finally {
    cleanup(dataDir);
  }
});

test('a 429 on the token endpoint honours retry-after instead of re-POSTing', async () => {
  const { auth, calls, dataDir } = makeAuth({
    fetch: async () => ({
      status: 429,
      headers: { 'retry-after': '120' },
      bodyText: '{"error":"rate_limited"}',
    }),
  });
  const start = Date.now();
  try {
    await assert.rejects(() => auth.credential('acc-1'), (error) => error.code === 'AUTH_HTTP');
    await assert.rejects(
      () => auth.credential('acc-1'),
      (error) => {
        assert.equal(error.code, 'AUTH_HTTP');
        assert.ok(error.retryAt >= start + 120_000, `retryAt ${error.retryAt}`);
        return true;
      },
    );
    assert.equal(calls.length, 1, 'the retried refresh must not reach the provider again');

    // The deadline is persisted, so a restart must not refresh either.
    const restarted = makeAuth({ dataDir, fetch: async () => tokenResponse() });
    await assert.rejects(
      () => restarted.auth.credential('acc-1'),
      (error) => error.code === 'AUTH_HTTP' && error.retryAt >= start + 120_000,
    );
    assert.equal(restarted.calls.length, 0, 'a persisted cooldown survives a restart');
  } finally {
    cleanup(dataDir);
  }
});

test('invalid_grant from the token endpoint is an expired grant, not a retryable error', async () => {
  const { auth, calls, dataDir } = makeAuth({
    fetch: async () => ({
      status: 400,
      headers: {},
      bodyText: '{"error":"invalid_grant","error_description":"Refresh token revoked"}',
    }),
  });
  try {
    await assert.rejects(() => auth.credential('acc-1'), (error) => error.code === 'AUTH_EXPIRED');
    assert.equal(calls.length, 1);
  } finally {
    cleanup(dataDir);
  }
});

test('a logout during a refresh cancels it and never resurrects the token', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { auth, store, dataDir } = makeAuth({
    fetch: async () => {
      await gate;
      return tokenResponse();
    },
  });
  try {
    const pending = auth.credential('acc-1');
    await new Promise((resolve) => setTimeout(resolve, 10));
    await auth.logout('acc-1');
    release();
    await assert.rejects(pending, (error) => error.code === 'AUTH_CANCELLED');
    assert.deepEqual(await auth.listAccounts(), []);
    assert.deepEqual(store.current().accounts, []);
    assert.equal(await auth.credential('acc-1'), null);
  } finally {
    cleanup(dataDir);
  }
});

test('a corrupt or unrecognised stored schema is rejected instead of half-read', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-oauth-schema-'));
  const cases = [
    ['an unknown version', { version: 9, accounts: [] }],
    [
      'an unknown vendor',
      {
        version: 2,
        accounts: [{ id: 'x', vendor: 'nope', label: 'x', credential: { access: 'a', refresh: 'r', expires: 1 } }],
      },
    ],
    [
      'a credential without expiry',
      { version: 2, accounts: [{ id: 'x', vendor: 'anthropic', label: 'x', credential: { access: 'a', refresh: 'r' } }] },
    ],
    ['a legacy object with an unknown key', { legacyUnknown: {} }],
  ];
  try {
    for (const [label, saved] of cases) {
      const store = { saves: 0, load: async () => saved, save: async () => {} };
      const auth = createAuth(fakePi(dir, async () => tokenResponse(), []), { store });
      await assert.rejects(() => auth.listAccounts(), (error) => error.code === 'AUTH_STORAGE', label);
    }
    // A store that throws is a storage problem, never an empty account list.
    const throwing = {
      load: async () => {
        throw new Error('I/O');
      },
      save: async () => {},
    };
    const auth = createAuth(fakePi(dir, async () => tokenResponse(), []), { store: throwing });
    await assert.rejects(() => auth.listAccounts(), (error) => error.code === 'AUTH_STORAGE');
  } finally {
    cleanup(dir);
  }
});

test('auth-store encrypts a round-trip, rejects corrupt bytes and never replaces a key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-auth-store-'));
  try {
    const store = createAuthStore(async () => dir);
    const value = { version: 2, accounts: [{ id: 'acc-1' }] };
    assert.deepEqual(await store.load(), {}, 'no file yet');
    await store.save(value);
    assert.deepEqual(await store.load(), value);

    const cipherText = fs.readFileSync(path.join(dir, 'quota-oauth.enc'));
    assert.equal(cipherText[0], 1, 'the versioned envelope must lead with its version byte');
    assert.equal(cipherText.includes(Buffer.from('acc-1')), false, 'the ciphertext must not contain the plaintext');
    const key = fs.readFileSync(path.join(dir, 'quota-oauth.key'));
    assert.equal(key.length, 32);

    fs.writeFileSync(path.join(dir, 'quota-oauth.enc'), Buffer.from([1, 2, 3, 4, 5, 6]));
    await assert.rejects(() => store.load(), (error) => error.code === 'AUTH_STORAGE');

    // A second writer finds the existing key and must reuse it instead of
    // replacing it (which would make every stored token undecryptable).
    fs.rmSync(path.join(dir, 'quota-oauth.enc'));
    const second = createAuthStore(async () => dir);
    await second.save(value);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'quota-oauth.key')), key);
    assert.deepEqual(await second.load(), value);
  } finally {
    cleanup(dir);
  }
});
