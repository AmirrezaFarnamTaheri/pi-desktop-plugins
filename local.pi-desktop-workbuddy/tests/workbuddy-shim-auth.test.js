'use strict';

/**
 * Authentication of the loopback endpoint.
 *
 * The endpoint proxies chat with the user's own WorkBuddy token, so the only
 * caller that may reach any route but `/healthz` is one that knows this run's
 * secret. A bearer nobody minted here must get a bare 401 — no body, no hint —
 * and a run that produced no secret must refuse everything rather than accept
 * anything.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');

const { createWorkBuddyShim } = require('../lib/shim.js');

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

/** Start one shim on an ephemeral port and collect everything it logs. */
async function startShim() {
  const logs = [];
  const record = (...args) => logs.push(args.map((value) => String(value)).join(' '));
  const shim = createWorkBuddyShim({
    ...fakes(),
    port: 0,
    logger: { info: record, warn: record, error: record },
  });
  await shim.ready;
  return { shim, logs, port: shim.port() };
}

/** One HTTP round trip; resolves the status, the body text and the headers. */
function request(port, path, options) {
  const opts = options || {};
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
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
 * One raw HTTP/1.1 GET, so a header value keeps the exact bytes it was given.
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

test('this run’s secret is accepted', async () => {
  const { shim, port } = await startShim();
  try {
    assert.ok(shim.token().length > 0);
    const res = await request(port, '/v1/models', { headers: { authorization: 'Bearer ' + shim.token() } });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).data[0].id, 'glm-5.3');
  } finally {
    await shim.close();
  }
});

test('a chat request that passes the bearer check reaches the pool', async () => {
  const { shim, port } = await startShim();
  try {
    const res = await request(port, '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + shim.token(), 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [] }),
    });
    // No account is signed in in this fixture, so the shim answers from its
    // own path - with a body. That is how an accepted request looks, and it is
    // what a refused one must not look like.
    assert.equal(res.status, 401);
    assert.equal(JSON.parse(res.body).error.code, 'not_signed_in');
  } finally {
    await shim.close();
  }
});

test('wrong, missing, empty, forged and mis-schemed bearers get a bare 401', async () => {
  const { shim, port } = await startShim();
  const token = shim.token();
  try {
    const cases = [
      ['wrong token', { authorization: 'Bearer totally-wrong-token' }],
      ['missing header', {}],
      ['empty bearer', { authorization: 'Bearer ' }],
      ['whitespace-only bearer', { authorization: 'Bearer     ' }],
      ['the host key-less sentinel', { authorization: 'Bearer pi-desktop-no-auth' }],
      ['another scheme', { authorization: 'Basic ' + token }],
      ['the secret with one character dropped', { authorization: 'Bearer ' + token.slice(0, -1) }],
      ['the secret with one character added', { authorization: 'Bearer ' + token + 'x' }],
      ['the bare secret, no scheme', { authorization: token }],
    ];
    for (const [name, headers] of cases) {
      const res = await request(port, '/v1/models', { headers });
      assert.equal(res.status, 401, name + ' must be refused');
      assert.equal(res.body, '', name + ' must get no body');
      assert.equal(res.headers['content-length'], '0', name + ' must declare an empty body');
    }
  } finally {
    await shim.close();
  }
});

test('a chat POST with a forged bearer is refused before it can spend quota', async () => {
  const { shim, port } = await startShim();
  try {
    for (const headers of [
      { authorization: 'Bearer totally-wrong-token', 'content-type': 'application/json' },
      { 'content-type': 'application/json' },
    ]) {
      const res = await request(port, '/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 401);
      assert.equal(res.body, '');
    }
  } finally {
    await shim.close();
  }
});

test('an empty bearer value, byte for byte, is refused', async () => {
  const { shim, port } = await startShim();
  try {
    const empty = await rawGet(port, ['Authorization: Bearer ']);
    assert.equal(empty.status, 401);
    assert.equal(empty.body, '');

    const none = await rawGet(port, []);
    assert.equal(none.status, 401);
    assert.equal(none.body, '');

    const accepted = await rawGet(port, ['Authorization: Bearer ' + shim.token()]);
    assert.equal(accepted.status, 200);
  } finally {
    await shim.close();
  }
});

test('a token minted by an earlier run is refused', async () => {
  const first = await startShim();
  const stale = first.shim.token();
  await first.shim.close();

  const second = await startShim();
  try {
    assert.notEqual(stale, second.shim.token());
    const refused = await request(second.port, '/v1/models', { headers: { authorization: 'Bearer ' + stale } });
    assert.equal(refused.status, 401);
    assert.equal(refused.body, '');

    const accepted = await request(second.port, '/v1/models', {
      headers: { authorization: 'Bearer ' + second.shim.token() },
    });
    assert.equal(accepted.status, 200);
  } finally {
    await second.shim.close();
  }
});

test('a run that generated no secret refuses every authenticated route', async () => {
  const realRandomBytes = crypto.randomBytes;
  let shim;
  try {
    // A process with no entropy source is the one shape that can produce an
    // empty secret: it must refuse callers, never fall back to "accept all".
    crypto.randomBytes = () => Buffer.alloc(0);
    shim = createWorkBuddyShim({ ...fakes(), port: 0 });
    await shim.ready;
    assert.equal(shim.token(), '');

    for (const authorization of ['Bearer ', 'Bearer anything', 'Bearer pi-desktop-no-auth']) {
      const res = await request(shim.port(), '/v1/models', { headers: { authorization } });
      assert.equal(res.status, 401, 'an empty secret must refuse ' + JSON.stringify(authorization));
      assert.equal(res.body, '');
    }
  } finally {
    crypto.randomBytes = realRandomBytes;
    if (shim) await shim.close();
  }
});

test('/healthz answers unauthenticated with liveness only', async () => {
  const { shim, port } = await startShim();
  try {
    for (const headers of [{}, { authorization: 'Bearer totally-wrong-token' }, { authorization: 'Bearer ' + shim.token() }]) {
      const res = await request(port, '/healthz', { headers });
      assert.equal(res.status, 200);
      // Liveness and nothing else: no pool state, no account labels, no models.
      assert.deepEqual(JSON.parse(res.body), { ok: true });
    }
  } finally {
    await shim.close();
  }
});

test('the secret never reaches a response body, a header or a log', async () => {
  const { shim, logs, port } = await startShim();
  const token = shim.token();
  const bodies = [];
  const headers = [];
  try {
    const calls = [
      request(port, '/healthz', {}),
      request(port, '/v1/models', { headers: { authorization: 'Bearer ' + token } }),
      request(port, '/v1/models', { headers: { authorization: 'Bearer nope' } }),
      request(port, '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5.3', messages: [] }),
      }),
      request(port, '/v1/chat/completions', {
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
    for (const line of logs) assert.equal(line.includes(token), false);
    // The credential is real, so the check above is not vacuous.
    assert.ok(token.length >= 32);
  } finally {
    await shim.close();
  }
});
