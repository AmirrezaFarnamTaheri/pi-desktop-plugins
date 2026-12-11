'use strict';

/**
 * The persistent host token.
 *
 * PI-Desktop declares this provider with an API-key `authKind`, so the only
 * credential the host can send is the value the operator pasted into the
 * provider's API-key field, which is `<dataPath>/shim-token.txt`: minted once
 * (when the file is absent), reused by every later run, and never deleted on
 * unload. It is created with mode 0600 where POSIX modes exist; on Windows NTFS
 * maps `mode` onto the read-only bit only, so there the file's privacy is
 * exactly the ACL of the plugin's data directory - which is what the manifest
 * and the README say, rather than a guarantee the platform does not provide.
 * These tests pin the parts the strict bearer check depends on, so the endpoint
 * cannot drift back into "the host gets a 401 and there is no way to fix it".
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { createWorkBuddyShim, ensureHostToken } = require('../lib/shim.js');
const wb = require('../main.js');

/** Stand-ins for the pool, upstream client and catalog the shim reads. */
function fakes() {
  return {
    pool: {
      status: () => ({ count: 0, cooling: 0 }),
      acquire: async () => undefined,
      refreshAccount: async () => {},
      penalize: () => {},
    },
    client: {
      prepareChatBody: (raw) => ({ body: raw }),
      chatStream: async () => ({ ok: false, kind: 'server', status: 503, message: 'stub' }),
    },
    catalog: {
      visible: () => [{ id: 'glm-5.3', name: 'GLM-5.3' }],
      current: () => [{ id: 'glm-5.3', name: 'GLM-5.3' }],
    },
  };
}

/** A throwaway directory, removed when the test finishes. */
function scratchDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wb-token-'));
}

/** Start one shim on an ephemeral port and collect everything it logs. */
async function startShim(options) {
  const logs = [];
  const record = (...args) => logs.push(args.map((value) => String(value)).join(' '));
  const shim = createWorkBuddyShim({
    ...fakes(),
    port: 0,
    logger: { info: record, warn: record, error: record },
    ...(options || {}),
  });
  await shim.ready;
  return { shim, logs, port: shim.port() };
}

/** One HTTP round trip; resolves the status, the body text and the headers. */
function request(port, route, options) {
  const opts = options || {};
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method: opts.method || 'GET',
        headers: opts.headers || {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
          headers: res.headers,
        }));
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

test('the persistent token authenticates with no per-run secret involved', async () => {
  const dir = scratchDir();
  const file = path.join(dir, 'shim-token.txt');
  const minted = ensureHostToken(file);
  assert.match(minted, /^[0-9a-f]{64}$/, 'the token is 32 random bytes as hex');

  const realRandomBytes = crypto.randomBytes;
  let shim;
  try {
    // No per-run secret may be involved: with no entropy source available at
    // all, the only way this request can be accepted is the token read from the
    // file.
    crypto.randomBytes = () => Buffer.alloc(0);
    shim = createWorkBuddyShim({ ...fakes(), port: 0, tokenPath: file });
    await shim.ready;
    assert.equal(typeof shim.token, 'undefined', 'there is no per-run secret to present');
    assert.equal(shim.hostToken(), minted);
    assert.equal(shim.tokenPath(), file);

    const res = await request(shim.port(), '/v1/models', { headers: { authorization: 'Bearer ' + minted } });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).data[0].id, 'glm-5.3');
  } finally {
    crypto.randomBytes = realRandomBytes;
    if (shim) await shim.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a wrong, truncated, extended or mis-schemed token still gets a bare 401', async () => {
  const dir = scratchDir();
  const file = path.join(dir, 'shim-token.txt');
  const token = ensureHostToken(file);
  const { shim, port } = await startShim({ tokenPath: file });
  try {
    // A single flipped character, so the value is the right length and still wrong.
    const flipped = (token[0] === 'a' ? 'b' : 'a') + token.slice(1);
    const cases = [
      ['truncated', 'Bearer ' + token.slice(0, -1)],
      ['extended', 'Bearer ' + token + 'z'],
      ['one character changed', 'Bearer ' + flipped],
      ['all zeroes, right length', 'Bearer ' + '0'.repeat(token.length)],
      ['the host key-less sentinel', 'Bearer pi-desktop-no-auth'],
      ['empty bearer', 'Bearer '],
      ['the bare token, no scheme', token],
    ];
    for (const [name, authorization] of cases) {
      const res = await request(port, '/v1/models', { headers: { authorization } });
      assert.equal(res.status, 401, name + ' must be refused');
      assert.equal(res.body, '', name + ' must get no body');
      assert.equal(res.headers['content-length'], '0', name + ' must declare an empty body');
    }

    const missing = await request(port, '/v1/models', {});
    assert.equal(missing.status, 401, 'a missing header must be refused');
    assert.equal(missing.body, '');

    const accepted = await request(port, '/v1/models', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(accepted.status, 200, 'the file token itself must work');
  } finally {
    await shim.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the file is created once and reused across two loads', async () => {
  const dir = scratchDir();
  const file = path.join(dir, 'shim-token.txt');
  try {
    const first = ensureHostToken(file);
    assert.match(first, /^[0-9a-f]{64}$/);
    const stat = fs.statSync(file);
    if (process.platform !== 'win32') {
      // Node on Windows maps `mode` onto the read-only bit only, so the POSIX
      // permission can only be asserted where the platform implements it. On
      // Windows the privacy claim is the data-directory ACL, nothing more -
      // asserting 0600 there would be asserting a control NTFS does not have.
      assert.equal(stat.mode & 0o777, 0o600, 'the token file must be private to its owner');
    } else {
      // 0600 and 0666 are indistinguishable through `mode` on NTFS, so this
      // platform gets no permission assertion at all - the docs state it.
      assert.ok(fs.existsSync(file));
    }

    // Second load: same token, same file, no rewrite.
    assert.equal(ensureHostToken(file), first);
    assert.equal(ensureHostToken(file), first);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), first);

    const one = await startShim({ tokenPath: file });
    try {
      assert.equal(one.shim.hostToken(), first);
      const res = await request(one.port, '/v1/models', { headers: { authorization: 'Bearer ' + first } });
      assert.equal(res.status, 200);
    } finally {
      await one.shim.close();
    }

    const two = await startShim({ tokenPath: file });
    try {
      assert.equal(two.shim.hostToken(), first, 'a second load must reuse the first token');
      const res = await request(two.port, '/v1/models', { headers: { authorization: 'Bearer ' + first } });
      assert.equal(res.status, 200);
    } finally {
      await two.shim.close();
    }
    // close() is not a revoke: the file is the host's credential.
    assert.equal(fs.readFileSync(file, 'utf8').trim(), first);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the token never reaches a response body, a header or a log line', async () => {
  const dir = scratchDir();
  const file = path.join(dir, 'shim-token.txt');
  const token = ensureHostToken(file);
  const { shim, logs, port } = await startShim({ tokenPath: file });
  const bodies = [];
  const headers = [];
  try {
    const calls = [
      request(port, '/healthz', {}),
      request(port, '/v1/models', { headers: { authorization: 'Bearer ' + token } }),
      request(port, '/v1/models', { headers: { authorization: 'Bearer ' + token.slice(0, -1) } }),
      request(port, '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5.3', messages: [] }),
      }),
      request(port, '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer pi-desktop-no-auth', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5.3', messages: [] }),
      }),
    ];
    for (const res of await Promise.all(calls)) {
      bodies.push(res.body);
      headers.push(JSON.stringify(res.headers));
    }
    for (const body of bodies) assert.equal(body.includes(token), false, 'no response body may carry the token');
    for (const header of headers) assert.equal(header.includes(token), false, 'no response header may carry the token');
    for (const line of logs) assert.equal(line.includes(token), false, 'no log line may carry the token');
  } finally {
    await shim.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the provider is declared with an API-key authKind so the host sends the key', () => {
  // With `authKind: "none"` the host deletes the credential before sending, so a
  // strict shim could never be reached from PI-Desktop.
  for (const region of ['cn', 'global']) {
    const descriptor = wb.descriptorFor(region);
    assert.equal(descriptor.authKind, 'api_key');
    // The model list comes from the live catalog, which only exists after
    // onLoad; what matters here is that the declaration asks for a key at all.
  }
});

test('the plugin mints the token at load, reports only its path, and keeps it across unload', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-plugin-token-'));
  const file = path.join(dataDir, 'shim-token.txt');
  const prevPi = globalThis.pi;
  const commands = new Map();
  const currentSettings = { enabled: false, distribution: 'priority' };

  globalThis.pi = {
    plugin: {
      getDataPath: () => dataDir,
      getManifest: () => ({ id: 'local.pi-desktop-workbuddy', version: '1.0.7' }),
      getSettings: async () => ({ ...currentSettings }),
      setSettings: async (next) => Object.assign(currentSettings, next),
    },
    commands: {
      register: async (c) => commands.set(c.id, c),
      unregister: async (id) => commands.delete(id),
    },
    services: {
      register: async (s) => new Map().set(s.id, s),
      unregister: async () => {},
    },
    events: { on() {}, off() {}, emit() {} },
    ui: { showToast: async () => {}, openPanel: async () => {} },
  };

  try {
    await wb.onLoad();
    assert.ok(fs.existsSync(file), 'the token file is created at load');
    const token = fs.readFileSync(file, 'utf8').trim();
    assert.match(token, /^[0-9a-f]{64}$/);

    const status = await wb.onPanelInvoke('xd.status');
    assert.equal(status.hostToken.path, file, 'the panel must name the exact file');
    assert.equal(status.hostToken.present, true);
    assert.equal(JSON.stringify(status).includes(token), false, 'the status document must not carry the token');

    const doc = await wb.onPanelInvoke('xd.doctor');
    const finding = doc.findings.find((entry) => entry.id === 'host-credential');
    assert.ok(finding, 'the connection check must have a host-credential row');
    assert.equal(finding.ok, true);
    assert.ok(finding.detail.includes(file), 'the row must name the exact file');
    assert.ok(finding.detail.includes('API key'), 'the row must say where the token goes');
    assert.equal(finding.detail.includes(token), false);
    assert.equal(doc.report.includes(token), false);

    await wb.onUnload();
    assert.ok(fs.existsSync(file), 'onUnload must not delete the host credential');
    assert.equal(fs.readFileSync(file, 'utf8').trim(), token);

    await wb.onLoad();
    assert.equal(fs.readFileSync(file, 'utf8').trim(), token, 'a second load reuses the same token');
    await wb.onUnload();
  } finally {
    globalThis.pi = prevPi;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

/** A minimal host mock: only what onLoad and the panel channels touch. */
function mockHost(dataDir, currentSettings) {
  return {
    plugin: {
      getDataPath: () => dataDir,
      getManifest: () => ({ id: 'local.pi-desktop-workbuddy', version: '1.0.7' }),
      getSettings: async () => ({ ...currentSettings }),
      setSettings: async (next) => Object.assign(currentSettings, next),
    },
    commands: { register: async () => {}, unregister: async () => {} },
    services: { register: async () => {}, unregister: async () => {} },
    events: { on() {}, off() {}, emit() {} },
    ui: { showToast: async () => {}, openPanel: async () => {} },
  };
}

test('a token file that holds no usable value fails the connection check', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-plugin-blank-token-'));
  const file = path.join(dataDir, 'shim-token.txt');
  // Whitespace only: the file exists and is readable, so an existence check
  // calls it present - but its trimmed value is "", which is the token the shim
  // refuses outright. That combination used to report PASS while every request
  // was answered with a bare 401.
  const blank = '   \n\t\n';
  fs.writeFileSync(file, blank, 'utf8');
  const prevPi = globalThis.pi;
  globalThis.pi = mockHost(dataDir, { enabled: false, distribution: 'priority' });

  let shim;
  try {
    await wb.onLoad();
    assert.equal(fs.readFileSync(file, 'utf8'), blank, 'reporting the file must not rewrite it');

    const status = await wb.onPanelInvoke('xd.status');
    assert.equal(status.hostToken.state, 'unusable', 'the panel must be told the file is unusable');
    assert.equal(status.hostToken.present, false, 'a blank token is not a present credential');

    const doc = await wb.onPanelInvoke('xd.doctor');
    const finding = doc.findings.find((entry) => entry.id === 'host-credential');
    assert.ok(finding, 'the connection check must have a host-credential row');
    assert.equal(finding.ok, false, 'the check must not PASS on a file the shim refuses');
    assert.equal(doc.ok, false);
    assert.equal(doc.report.includes('FAIL  host-credential'), true);
    assert.ok(finding.detail.includes(file), 'the row must name the exact file');
    assert.ok(/delete/iu.test(finding.detail), 'the row must say how to replace the file');
    assert.ok(/off and on/iu.test(finding.detail), 'the row must say what mints a fresh token');
    assert.ok(finding.detail.includes('API key'), 'the row must still say where the token goes');

    // Fail-closed is kept: the shim reads "" from that file and refuses every
    // bearer, including the blank value the file itself would send.
    shim = createWorkBuddyShim({ ...fakes(), port: 0, tokenPath: file });
    await shim.ready;
    assert.equal(shim.hostToken(), '', 'the shim has no expectation to match');
    // The blank value the file would send, once an HTTP header can carry it.
    for (const bearer of ['', '   ', blank.replace(/\s+/gu, ' ')]) {
      const res = await request(shim.port(), '/v1/models', { headers: { authorization: 'Bearer ' + bearer } });
      assert.equal(res.status, 401, 'a blank expectation must never authenticate');
      assert.equal(res.body, '', 'a 401 carries no body');
    }
  } finally {
    if (shim) await shim.close();
    await wb.onUnload();
    globalThis.pi = prevPi;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the API-key hint names the provider that was published', () => {
  const cn = wb.descriptorFor('cn').name;
  const global = wb.descriptorFor('global').name;
  assert.notEqual(cn, global, 'the two gateways are published under different names');

  // The reported case: only global accounts, so only the international provider
  // is declared - the domestic API-key field does not exist and must not be named.
  const onlyGlobal = wb.apiKeyProviderName(['global']);
  assert.equal(onlyGlobal, global);
  assert.equal(onlyGlobal.includes(cn), false);

  assert.equal(wb.apiKeyProviderName(['cn']), cn);
  assert.equal(wb.apiKeyProviderName(['cn', 'global']), cn + ' / ' + global);

  // Nothing published yet (first load): never name nothing.
  assert.equal(wb.apiKeyProviderName([]), cn);
  assert.equal(wb.hostTokenInfo().apiKeyOf, wb.apiKeyProviderName([]), 'the token report uses the same rule');
});

test('a whitespace-only file is never rewritten and never re-minted', async () => {
  const dir = scratchDir();
  const file = path.join(dir, 'shim-token.txt');
  const blank = '  \n\t\n';
  fs.writeFileSync(file, blank, 'utf8');
  try {
    // Re-minting on read would replace a credential the operator may have
    // blanked on purpose, and the minted value could never be the one the host
    // already holds - so the file is reported, not repaired.
    assert.equal(ensureHostToken(file), '', 'a blank file is not a credential');
    assert.equal(fs.readFileSync(file, 'utf8'), blank);
    assert.equal(ensureHostToken(file), '', 'still no credential');
    assert.equal(fs.readFileSync(file, 'utf8'), blank, 'the file must survive a second read untouched');

    const started = await startShim({ tokenPath: file });
    try {
      assert.equal(started.shim.hostToken(), '');
      const res = await request(started.port, '/v1/models', { headers: { authorization: 'Bearer ' + 'a'.repeat(64) } });
      assert.equal(res.status, 401, 'a blank expectation must never authenticate');
      // Reading the token on every request must not quietly repair it either.
      assert.equal(fs.readFileSync(file, 'utf8'), blank);
    } finally {
      await started.shim.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the manifest and the README state the token file’s real privacy boundary', () => {
  const root = path.join(__dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const notes = String(manifest.safetyNotes);
  // The platform this plugin targets has no POSIX mode: the honest claim is the
  // data directory's ACL, and a bare "mode 0600" would be a claim NTFS cannot
  // keep (0o600 and 0o666 are indistinguishable there).
  assert.match(notes, /ACL/u, 'the Windows privacy boundary must be named');
  assert.match(notes, /NTFS/u, 'it must say why the POSIX mode does not apply');
  assert.equal(/mode 0600(?! where)/u.test(notes), false, '0600 must be qualified as POSIX-only');
  assert.match(notes, /exactly ONE credential/u, 'the file token is the only accepted credential');
  assert.match(notes, /both gateways/iu, 'one token unlocking both gateways has to be documented');

  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /ACL/u, 'the README must state the same boundary');
  assert.equal(readme.includes('两枚凭据'), false, 'the removed per-run secret must not be documented');
});
