'use strict';

// Collector-level behaviour: what a plugin account does when its token is
// revoked but not yet expired, how a 2xx that is not a quota body is reported,
// how an outage is told apart from an allowlist refusal, how large a response
// may be, and how much work one snapshot is allowed to do.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const quota = require('../main.js');

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `quota-${name}-`));
}

function panelPi({ dataDir, settings, fetch }) {
  const merged = {
    autoDetect: false,
    demoMode: false,
    refreshSeconds: 300,
    credentials: {},
    sources: [],
    accounts: [],
    ...settings,
  };
  return {
    plugin: { getDataPath: () => dataDir, getSettings: async () => ({ ...merged }), setSettings: async () => ({}) },
    commands: { register: async () => {}, unregister: async () => {} },
    ui: { openPanel: async () => {} },
    shell: { openExternal: async () => {} },
    net: { fetch },
  };
}

function httpErrorLike(status) {
  return Object.assign(new Error(`Anthropic (Claude Pro/Max): 凭据已失效或无权访问（HTTP ${status}），请重新登录该服务`), {
    code: 'HTTP_ERROR',
    status,
  });
}

test('a 401 from a plugin account forces one refresh and one retry', async () => {
  quota.invalidateCache();
  const seen = [];
  const forced = [];
  const queue = [
    { token: 'revoked-token', source: 'plugin' },
    { token: 'fresh-token', source: 'plugin' },
  ];
  const getCredential = async (id, options = {}) => {
    forced.push(options.force === true);
    return queue.shift();
  };
  const vendor = {
    id: 'anthropic',
    name: 'Anthropic (Claude Pro/Max)',
    collect: async (_settings, _vendor, credential) => {
      seen.push(credential.token);
      if (credential.token === 'revoked-token') throw httpErrorLike(401);
      return { status: 'ok', windows: [{ usedPercent: 10 }] };
    },
  };

  const row = await quota.collectPluginAccount(vendor, {}, 'acc-1', getCredential);
  assert.deepEqual(seen, ['revoked-token', 'fresh-token'], 'the collect must be retried with the refreshed token');
  assert.deepEqual(forced, [false, true], 'exactly one forced refresh');
  assert.equal(row.status, 'ok');
});

test('an unchanged or unrefreshable credential is not retried pointlessly', async () => {
  quota.invalidateCache();
  // github-copilot has no refresh token, so a forced refresh hands back the same
  // rejected token; re-sending it would only double the requests per poll.
  const vendor = {
    id: 'github-copilot',
    name: 'GitHub Copilot',
    collect: async () => {
      throw httpErrorLike(403);
    },
  };
  const getCredential = async () => ({ token: 'device-token', source: 'plugin' });
  let calls = 0;
  await assert.rejects(
    () => quota.collectPluginAccount(vendor, {}, 'acc-1', async (...args) => {
      calls += 1;
      return getCredential(...args);
    }),
    (error) => error.code === 'HTTP_ERROR' && error.status === 403,
  );
  assert.equal(calls, 2, 'one forced lookup, no second collect');

  // A 404 is not an authentication failure, so nothing is refreshed.
  quota.invalidateCache();
  let lookups = 0;
  await assert.rejects(
    () => quota.collectPluginAccount(
      { id: 'anthropic', name: 'Anthropic', collect: async () => { throw Object.assign(new Error('x'), { code: 'HTTP_ERROR', status: 404 }); } },
      {},
      'acc-1',
      async () => {
        lookups += 1;
        return { token: 't', source: 'plugin' };
      },
    ),
    (error) => error.status === 404,
  );
  assert.equal(lookups, 1, 'only the initial credential lookup');

  // A settings-supplied token cannot be refreshed by the plugin.
  quota.invalidateCache();
  lookups = 0;
  await assert.rejects(
    () => quota.collectPluginAccount(
      { id: 'anthropic', name: 'Anthropic', collect: async () => { throw httpErrorLike(401); } },
      {},
      'acc-1',
      async () => {
        lookups += 1;
        return { token: 't', source: 'settings' };
      },
    ),
    (error) => error.status === 401,
  );
  assert.equal(lookups, 1, 'a manual token is not refreshed');
});

test('AUTH_EXPIRED stops retrying the account until the next login', async () => {
  quota.invalidateCache();
  let lookups = 0;
  let collects = 0;
  const vendor = {
    id: 'anthropic',
    name: 'Anthropic',
    collect: async () => {
      collects += 1;
      throw httpErrorLike(401);
    },
  };
  const getCredential = async (id, options = {}) => {
    lookups += 1;
    if (options.force) throw Object.assign(new Error('授权已失效，请在插件内重新登录'), { code: 'AUTH_EXPIRED' });
    return { token: 'dead', source: 'plugin' };
  };

  await assert.rejects(() => quota.collectPluginAccount(vendor, {}, 'acc-1', getCredential), (error) => error.code === 'AUTH_EXPIRED');
  assert.equal(collects, 1, 'one attempt before the grant was known to be dead');

  await assert.rejects(() => quota.collectPluginAccount(vendor, {}, 'acc-1', getCredential), (error) => error.code === 'AUTH_EXPIRED');
  assert.equal(collects, 1, 'a known-dead grant must not be re-sent');
  assert.equal(lookups, 2, 'only the initial lookup and the one forced refresh');

  // Logging in again (which invalidates the snapshot cache) clears the marker.
  quota.invalidateCache();
  await assert.rejects(() => quota.collectPluginAccount(vendor, {}, 'acc-1', getCredential));
  assert.equal(collects, 2, 'after a fresh login the account is queried again');
  quota.invalidateCache();
});

test('a 2xx that is not a quota body is an error, not an empty account', async () => {
  const dataDir = tempDir('invalid-body');
  const prevPi = globalThis.pi;
  try {
    globalThis.pi = panelPi({
      dataDir,
      settings: {
        credentials: { openrouter: 'openrouter-token', anthropic: 'anthropic-token' },
        sources: [{ vendor: 'xai', label: 'xAI', url: 'https://api.x.ai/v1/quota' }],
      },
      // An edge or captive portal answers 200 with a page that is not JSON.
      fetch: async () => ({ status: 200, headers: {}, bodyText: '<html>401 from the edge</html>' }),
    });
    const snapshot = await quota.onPanelInvoke('quota.snapshot', { force: true });
    for (const provider of ['openrouter', 'anthropic', 'xai']) {
      const account = snapshot.accounts.find((item) => item.provider === provider);
      assert.ok(account, `${provider} should still be listed`);
      assert.equal(account.status, 'error', `${provider} must not be published as empty`);
      assert.match(account.error ?? '', /INVALID_RESPONSE/, `${provider}: ${account.error}`);
      assert.equal(account.hint, undefined, `${provider} must not assert a cause`);
    }

    // A parsed body with no windows stays a normal empty account with its hint.
    globalThis.pi = panelPi({
      dataDir,
      settings: { credentials: { anthropic: 'anthropic-token' } },
      fetch: async () => ({ status: 200, headers: {}, bodyText: JSON.stringify({ unexpected: true }) }),
    });
    const parsed = await quota.onPanelInvoke('quota.snapshot', { force: true });
    const anthropic = parsed.accounts.find((item) => item.provider === 'anthropic');
    assert.equal(anthropic.status, 'empty');
    assert.equal(anthropic.hint, '该账号未返回任何额度窗口');

    // OpenRouter's specific cause must not be asserted for an unparseable body.
    globalThis.pi = panelPi({
      dataDir,
      settings: { credentials: { openrouter: 'openrouter-token' } },
      fetch: async () => ({ status: 200, headers: {}, bodyText: 'not json' }),
    });
    const broken = await quota.onPanelInvoke('quota.snapshot', { force: true });
    const openrouter = broken.accounts.find((item) => item.provider === 'openrouter');
    assert.equal(openrouter.status, 'error');
    assert.doesNotMatch(openrouter.error ?? '', /没有设置额度上限/);
  } finally {
    globalThis.pi = prevPi;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('an outage on a declared host is a network failure, not an allowlist problem', async () => {
  const prevPi = globalThis.pi;
  try {
    for (const [url, cause] of [
      ['https://api.x.ai/v1/quota', { code: 'EACCES', message: 'connect EACCES api.x.ai:443' }],
      ['http://127.0.0.1:9123/quota', { code: 'EPERM', message: 'connect EPERM 127.0.0.1:9123' }],
    ]) {
      globalThis.pi = { net: { fetch: async () => { throw Object.assign(new Error(cause.message), { code: cause.code }); } } };
      const settings = { sources: [{ vendor: 'custom', label: 'Custom', url }] };
      await assert.rejects(
        () => quota.collectGeneric(settings, { id: 'custom', name: 'Custom' }),
        (error) => {
          assert.equal(error.code, 'NETWORK', url);
          assert.doesNotMatch(error.message, /白名单/, url);
          return true;
        },
      );
    }
    // A host that is not declared stays an allowlist problem.
    const notDeclared = quota.fetchError('https://api.domainquota.example/usage', {
      code: 'DOMAIN_NOT_ALLOWED',
      message: 'Domain api.domainquota.example is not allowed by manifest.net.domains',
    });
    assert.equal(notDeclared.code, 'DOMAIN_NOT_ALLOWED');
  } finally {
    globalThis.pi = prevPi;
  }
});

test('an oversized response body is rejected before parsing', async () => {
  const prevPi = globalThis.pi;
  try {
    const huge = JSON.stringify({ limits: [{ used_percent: 10, padding: 'x'.repeat(1_500_000) }] });
    globalThis.pi = { net: { fetch: async () => ({ status: 200, headers: {}, bodyText: huge }) } };
    const settings = { sources: [{ vendor: 'custom', label: 'Custom', url: 'https://api.x.ai/v1/quota' }] };
    await assert.rejects(
      () => quota.collectGeneric(settings, { id: 'custom', name: 'Custom' }),
      (error) => {
        assert.equal(error.code, 'RESPONSE_TOO_LARGE');
        return true;
      },
    );
  } finally {
    globalThis.pi = prevPi;
  }
});

test('the cooldown ledger is read once per snapshot, not once per request', async () => {
  const dataDir = tempDir('ledger-reads');
  const prevPi = globalThis.pi;
  const nodeFs = require('node:fs');
  const originalOpen = nodeFs.openSync;
  let ledgerOpens = 0;
  try {
    fs.writeFileSync(path.join(dataDir, 'quota-cooldowns.json'), JSON.stringify({ version: 1, entries: [] }) + '\n');
    let requests = 0;
    globalThis.pi = panelPi({
      dataDir,
      settings: {
        // A distinct URL per source, so the in-process request dedupe does not
        // collapse four identical requests into one.
        sources: ['kimi-coding', 'meta', 'radius', 'xai'].map((vendor) => ({
          vendor,
          label: vendor,
          url: `https://api.x.ai/v1/quota?vendor=${vendor}`,
        })),
      },
      fetch: async () => {
        requests += 1;
        return { status: 200, headers: {}, bodyText: JSON.stringify({ limits: [{ used_percent: 10 }] }) };
      },
    });
    nodeFs.openSync = function patched(target, ...rest) {
      if (typeof target === 'string' && target.endsWith('quota-cooldowns.json')) ledgerOpens += 1;
      return originalOpen.call(this, target, ...rest);
    };
    const snapshot = await quota.onPanelInvoke('quota.snapshot', { force: true });
    assert.equal(requests, 4, 'the sources should all have been polled');
    assert.equal(snapshot.accounts.length >= 4, true);
  } finally {
    nodeFs.openSync = originalOpen;
    globalThis.pi = prevPi;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  assert.equal(ledgerOpens, 1, `the ledger must be read once per snapshot, not ${ledgerOpens} times`);
});

test('a cached snapshot is rebuilt once one of its windows has reset', async () => {
  const dataDir = tempDir('stale-cache');
  const prevPi = globalThis.pi;
  try {
    let requests = 0;
    let resetAt = new Date(Date.now() + 400).toISOString();
    globalThis.pi = panelPi({
      dataDir,
      settings: {
        sources: [{
          vendor: 'xai',
          label: 'xAI',
          url: 'https://api.x.ai/v1/quota',
          windows: [{ path: 'limits', usedField: 'used_percent', resetField: 'resets_at' }],
        }],
        accounts: [{ id: 'manual', label: 'Manual', windows: [{ period: 'session', usedPercent: 10 }] }],
      },
      fetch: async () => {
        requests += 1;
        return { status: 200, headers: {}, bodyText: JSON.stringify({ limits: [{ used_percent: 10, resets_at: resetAt }] }) };
      },
    });
    const first = await quota.onPanelInvoke('quota.snapshot', { force: true });
    assert.equal(first.cached, undefined);
    assert.equal(requests, 1);

    // Inside the TTL and before the reset: the cache is served.
    const cached = await quota.onPanelInvoke('quota.snapshot', { force: false });
    assert.equal(cached.cached, true);
    assert.equal(requests, 1);

    // The window resets after the data was fetched, so the cached percentages
    // are obsolete and the snapshot has to be rebuilt.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const rebuilt = await quota.onPanelInvoke('quota.snapshot', { force: false });
    assert.equal(rebuilt.cached, undefined, 'a snapshot whose window already reset must not be served');
    assert.equal(requests, 2, 'the obsolete cache must be rebuilt');
  } finally {
    globalThis.pi = prevPi;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
