'use strict';

/**
 * The auth boundary of the loopback endpoint.
 *
 * The endpoint proxies chat with the user's own WorkBuddy token, so the only
 * caller that may reach any route but `/healthz` is one that presents the
 * persistent host token - the contents of `tokenPath`, which is the one
 * credential this endpoint accepts (the per-run secret is gone: nothing could
 * ever present it, because the host is told its key before this process
 * exists). A bearer nobody has must get a bare 401 - no body, no hint - and
 * with no usable token file nothing authenticates at all.
 *
 * The remaining guarantees pinned here: a foreign Host or Origin is refused
 * with 403, the socket only listens on 127.0.0.1, an oversized body is a 413
 * and not a 500, and the token never reaches a response or a log line.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { createWorkBuddyShim, ensureHostToken } = require('../lib/shim.js');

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

/** A throwaway directory, removed by the caller. */
function scratchDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wb-auth-'));
}

/**
 * Start one shim on an ephemeral port with a token file of its own.
 *
 * `options.tokenFile` lets a test point the shim at a file it manages; without
 * it a fresh directory with a minted token is created and cleaned up by
 * `close()`.
 */
async function startShim(options) {
  const opts = options || {};
  const logs = [];
  const record = (...args) => logs.push(args.map((value) => String(value)).join(' '));
  const dir = opts.dir || scratchDir();
  const tokenPath = opts.tokenPath === undefined ? path.join(dir, 'shim-token.txt') : opts.tokenPath;
  const shim = createWorkBuddyShim({
    ...fakes(),
    port: 0,
    tokenPath,
    logger: { info: record, warn: record, error: record },
    ...(opts.shim || {}),
  });
  await shim.ready;
  const token = tokenPath === undefined ? '' : ensureHostToken(tokenPath);
  return {
    shim,
    logs,
    token,
    dir,
    port: shim.port(),
    async close() {
      await shim.close();
      if (opts.dir === undefined) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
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

/**
 * One raw HTTP/1.1 request, so a header value keeps the exact bytes it was given.
 *
 * `Authorization: Bearer ` with a trailing space is trimmed away by Node's
 * client; the interesting case is what the server does when the empty value
 * really does arrive.
 */
function rawGet(port, headerLines) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(
        'GET /v1/models HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${port}\r\n` +
          headerLines.map((line) => line + '\r\n').join('') +
          'Connection: close\r\n\r\n',
      );
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      data += chunk;
    });
    socket.on('end', () => {
      const split = data.indexOf('\r\n\r\n');
      resolve({
        status: Number(data.slice(0, split).split(' ')[1]),
        body: split === -1 ? '' : data.slice(split + 4),
      });
    });
    socket.on('error', reject);
  });
}

test('the token from the file is the one credential that is accepted', async () => {
  const one = await startShim();
  try {
    assert.match(one.token, /^[0-9a-f]{64}$/);
    assert.equal(one.shim.hostToken(), one.token);
    assert.equal(one.shim.tokenPath(), path.join(one.dir, 'shim-token.txt'));
    // No per-run secret exists any more: nothing could present one, so accepting
    // one would only widen the attack surface.
    assert.equal(typeof one.shim.token, 'undefined', 'there is no per-run secret to present');

    const res = await request(one.port, '/v1/models', { headers: { authorization: 'Bearer ' + one.token } });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).data[0].id, 'glm-5.3');
  } finally {
    await one.close();
  }
});

test('a chat request that presents the token reaches the pool', async () => {
  const one = await startShim();
  try {
    const res = await request(one.port, '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + one.token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [] }),
    });
    // No account is signed in in this fixture, so the shim answers from its own
    // path - with a body. That is how an accepted request looks, and it is what
    // a refused one must not look like.
    assert.equal(res.status, 401);
    assert.equal(JSON.parse(res.body).error.code, 'not_signed_in');
  } finally {
    await one.close();
  }
});

test('wrong, missing, empty, forged and mis-schemed bearers get a bare 401', async () => {
  const one = await startShim();
  try {
    const cases = [
      ['wrong token', { authorization: 'Bearer totally-wrong-token' }],
      ['missing header', {}],
      ['empty bearer', { authorization: 'Bearer ' }],
      ['whitespace-only bearer', { authorization: 'Bearer     ' }],
      ['the host key-less sentinel', { authorization: 'Bearer pi-desktop-no-auth' }],
      ['another scheme', { authorization: 'Basic ' + one.token }],
      ['the token with one character dropped', { authorization: 'Bearer ' + one.token.slice(0, -1) }],
      ['the token with one character added', { authorization: 'Bearer ' + one.token + 'x' }],
      ['the bare token, no scheme', { authorization: one.token }],
    ];
    for (const [name, headers] of cases) {
      const res = await request(one.port, '/v1/models', { headers });
      assert.equal(res.status, 401, name + ' must be refused');
      assert.equal(res.body, '', name + ' must get no body');
      assert.equal(res.headers['content-length'], '0', name + ' must declare an empty body');
    }
  } finally {
    await one.close();
  }
});

test('a chat POST with a forged bearer is refused before it can spend quota', async () => {
  const one = await startShim();
  try {
    for (const headers of [
      { authorization: 'Bearer totally-wrong-token', 'content-type': 'application/json' },
      { 'content-type': 'application/json' },
    ]) {
      const res = await request(one.port, '/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 401);
      assert.equal(res.body, '');
    }
  } finally {
    await one.close();
  }
});

test('an empty bearer value, byte for byte, is refused', async () => {
  const one = await startShim();
  try {
    const empty = await rawGet(one.port, ['Authorization: Bearer ']);
    assert.equal(empty.status, 401);
    assert.equal(empty.body, '');

    const none = await rawGet(one.port, []);
    assert.equal(none.status, 401);
    assert.equal(none.body, '');

    const accepted = await rawGet(one.port, ['Authorization: Bearer ' + one.token]);
    assert.equal(accepted.status, 200);
  } finally {
    await one.close();
  }
});

test('a token replaced on disk takes effect on the very next request', async () => {
  const dir = scratchDir();
  const file = path.join(dir, 'shim-token.txt');
  ensureHostToken(file);
  const one = await startShim({ tokenPath: file, dir });
  try {
    const before = one.shim.hostToken();
    assert.match(before, /^[0-9a-f]{64}$/);

    // What the "Rotate Host Token" action (and an operator editing the file)
    // does. The shim must not be reading a value captured at construction: that
    // is what left the panel and the live endpoint disagreeing.
    const replacement = 'f'.repeat(64);
    fs.writeFileSync(file, replacement, { mode: 0o600 });

    const stale = await request(one.port, '/v1/models', { headers: { authorization: 'Bearer ' + before } });
    assert.equal(stale.status, 401, 'the previous token must stop working on the next request');
    assert.equal(stale.body, '');

    const fresh = await request(one.port, '/v1/models', { headers: { authorization: 'Bearer ' + replacement } });
    assert.equal(fresh.status, 200, 'the new token must be accepted without a reload');
    assert.equal(one.shim.hostToken(), replacement);
  } finally {
    await one.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a foreign Host or Origin is refused before the bearer is even looked at', async () => {
  const one = await startShim();
  try {
    const foreignHost = await request(one.port, '/v1/models', {
      headers: { host: 'evil.example', authorization: 'Bearer ' + one.token },
    });
    assert.equal(foreignHost.status, 403, 'a DNS-rebinding Host must be refused');
    assert.equal(JSON.parse(foreignHost.body).error.code, 'host_not_allowed');

    const foreignOrigin = await request(one.port, '/v1/models', {
      headers: { origin: 'https://evil.example', authorization: 'Bearer ' + one.token },
    });
    assert.equal(foreignOrigin.status, 403, 'a browser page that is not loopback must be refused');
    assert.equal(JSON.parse(foreignOrigin.body).error.code, 'origin_not_allowed');

    const loopbackOrigin = await request(one.port, '/v1/models', {
      headers: { origin: 'http://127.0.0.1:7600', authorization: 'Bearer ' + one.token },
    });
    assert.equal(loopbackOrigin.status, 200, 'a loopback origin with the token is allowed');
  } finally {
    await one.close();
  }
});

test('the socket is bound to loopback only', async () => {
  const one = await startShim();
  try {
    assert.match(one.shim.baseUrl(), /^http:\/\/127\.0\.0\.1:\d+$/u, 'the endpoint advertises loopback');
    // A second, non-loopback address on this machine must not answer: the bind
    // is 127.0.0.1, not 0.0.0.0.
    const external = Object.values(os.networkInterfaces())
      .flat()
      .filter((entry) => entry && entry.family === 'IPv4' && entry.internal === false)
      .map((entry) => entry.address);
    for (const address of external.slice(0, 3)) {
      const reachable = await new Promise((resolve) => {
        const socket = net.connect({ host: address, port: one.port });
        socket.setTimeout(1000);
        socket.once('connect', () => {
          socket.destroy();
          resolve(true);
        });
        socket.once('error', () => resolve(false));
        socket.once('timeout', () => {
          socket.destroy();
          resolve(false);
        });
      });
      assert.equal(reachable, false, 'nothing may answer on ' + address);
    }
  } finally {
    await one.close();
  }
});

test('a body over the cap is a 413, never a 500', async () => {
  const one = await startShim();
  try {
    // The declared length alone is enough: the check happens before a byte of
    // the body is buffered, so this request sends none.
    const res = await request(one.port, '/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + one.token,
        'content-type': 'application/json',
        'content-length': String(64 * 1024 * 1024 + 1),
      },
    });
    assert.equal(res.status, 413, 'an oversized body must be refused as too large');
    assert.equal(JSON.parse(res.body).error.code, 'payload_too_large');
  } finally {
    await one.close();
  }
});

test('no usable token file means nothing authenticates', async () => {
  const one = await startShim({ tokenPath: '' });
  try {
    // No file at all: the run has no expectation to match. It must refuse
    // everything rather than degrade into "accept any bearer".
    assert.equal(one.shim.hostToken(), '');
    for (const authorization of ['Bearer ', 'Bearer anything', 'Bearer pi-desktop-no-auth']) {
      const res = await request(one.port, '/v1/models', { headers: { authorization } });
      assert.equal(res.status, 401, 'no usable token must refuse ' + JSON.stringify(authorization));
      assert.equal(res.body, '');
    }
  } finally {
    await one.close();
  }
});


test('/healthz answers unauthenticated with liveness only', async () => {
  const one = await startShim();
  try {
    for (const headers of [
      {},
      { authorization: 'Bearer totally-wrong-token' },
      { authorization: 'Bearer ' + one.token },
    ]) {
      const res = await request(one.port, '/healthz', { headers });
      assert.equal(res.status, 200);
      // Liveness and nothing else: no pool state, no account labels, no models.
      assert.deepEqual(JSON.parse(res.body), { ok: true });
    }
  } finally {
    await one.close();
  }
});

test('the token never reaches a response body, a header or a log', async () => {
  const one = await startShim();
  const token = one.token;
  const bodies = [];
  const headers = [];
  try {
    const calls = [
      request(one.port, '/healthz', {}),
      request(one.port, '/v1/models', { headers: { authorization: 'Bearer ' + token } }),
      request(one.port, '/v1/models', { headers: { authorization: 'Bearer nope' } }),
      request(one.port, '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5.3', messages: [] }),
      }),
      request(one.port, '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer nope', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5.3', messages: [] }),
      }),
    ];
    for (const res of await Promise.all(calls)) {
      bodies.push(res.body);
      headers.push(JSON.stringify(res.headers));
    }
    for (const body of bodies) assert.equal(body.includes(token), false);
    for (const header of headers) assert.equal(header.includes(token), false);
    for (const line of one.logs) assert.equal(line.includes(token), false);
    // The credential is real, so the checks above are not vacuous.
    assert.ok(token.length >= 32);
  } finally {
    await one.close();
  }
});
