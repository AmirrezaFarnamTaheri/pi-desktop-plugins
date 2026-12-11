'use strict';

/**
 * A service stop followed by a start must leave both gateways listening again.
 *
 * 1.0.7's symptom was the reverse: `stop` closed the shim but kept the runtime,
 * so `start` saw an entry it considered live and never built a listener, and the
 * address the declaration publishes answered nothing. This drives the real
 * lifecycle and checks a socket answers after each start.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const wb = require('../main.js');

/** Ports the plugin prefers; the test holds them so every shim binds port 0. */
const PREFERRED_PORTS = [41831, 41841];

/** Hold the preferred ports so each gateway has to ask for an ephemeral one. */
function occupyPreferredPorts() {
  return Promise.all(
    PREFERRED_PORTS.map(
      (port) =>
        new Promise((resolve) => {
          const server = net.createServer();
          server.once('error', () => resolve(null)); // already held, which is fine
          server.listen(port, '127.0.0.1', () => resolve(server));
        }),
    ),
  );
}

function releasePorts(servers) {
  return Promise.all(
    servers.filter((server) => server !== null).map((server) => new Promise((resolve) => server.close(resolve))),
  );
}

/** One `GET /healthz` against the port a gateway reports. */
function probe(port) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/healthz', method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** True when nothing accepts a TCP connection on the port any more. */
function isClosed(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(2000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(true));
    socket.once('timeout', () => {
      socket.destroy();
      resolve(true);
    });
  });
}

/** The live loopback port of one gateway, or 0 when it is not listening. */
function livePort(region) {
  const info = wb.shimInfo(region);
  if (info.running !== true) return 0;
  return Number(new URL(info.baseUrl).port);
}

function mockPi(dataDir) {
  const commands = new Map();
  const services = new Map();
  const settings = {
    enabled: true,
    distribution: 'priority',
    // Point discovery at an empty directory: this test is about sockets, and a
    // real sign-in would make the run fetch a catalogue and republish the
    // declaration.
    authFile: path.join(dataDir, 'no-accounts', 'workbuddy.info'),
  };
  return {
    commands,
    services,
    pi: {
      plugin: {
        getDataPath: () => dataDir,
        getManifest: () => ({ id: 'local.pi-desktop-workbuddy', version: '1.0.7' }),
        getSettings: async () => ({ ...settings }),
        setSettings: async (next) => Object.assign(settings, next),
      },
      commands: {
        register: async (command) => commands.set(command.id, command),
        unregister: async (id) => commands.delete(id),
      },
      services: {
        register: async (service) => services.set(service.id, service),
        unregister: async (id) => services.delete(id),
      },
      events: { on() {}, off() {}, emit() {} },
      ui: { showToast: async () => {}, openPanel: async () => {} },
    },
  };
}

test('a service stop then start leaves a listening socket both times', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-restart-'));
  const previous = globalThis.pi;
  const mock = mockPi(dataDir);
  globalThis.pi = mock.pi;
  const held = await occupyPreferredPorts();

  try {
    await wb.onLoad();
    const service = mock.services.get('provider-host');
    assert.ok(service, 'the provider-host service is registered at load');

    await service.start();
    const firstPorts = { cn: livePort('cn'), global: livePort('global') };
    for (const region of ['cn', 'global']) {
      assert.notEqual(firstPorts[region], 0, region + ' must listen after start');
      const res = await probe(firstPorts[region]);
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.body), { ok: true });
    }

    await service.stop();
    for (const region of ['cn', 'global']) {
      assert.equal(wb.shimInfo(region).running, false, region + ' must not report a live endpoint after stop');
      assert.equal(await isClosed(firstPorts[region]), true, region + ' must release its socket on stop');
    }

    // The defect: this start found the closed runtime still in the map and
    // built nothing, so both ports stayed dead.
    await service.start();
    for (const region of ['cn', 'global']) {
      const port = livePort(region);
      assert.notEqual(port, 0, region + ' must listen again after stop then start');
      const res = await probe(port);
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.body), { ok: true });
    }
  } finally {
    await wb.onUnload();
    await releasePorts(held);
    globalThis.pi = previous;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a refresh that lands after a stop cannot re-arm the retired interval', async () => {
  // A gateway that is still live arms one interval, and arming again reuses it
  // instead of stacking a second one.
  const live = { region: 'global', retired: false, timer: null, shim: null };
  const armed = wb.startRefreshTimer(live);
  assert.notEqual(armed, null, 'a live gateway gets a refresh interval');
  assert.equal(live.timer, armed);
  assert.equal(wb.startRefreshTimer(live), armed, 'arming twice must not stack intervals');

  try {
    // stopRuntime is what a service stop and an unload run. It has to retire the
    // runtime before anything it awaits, so a fetch that is already in flight
    // cannot arm an interval afterwards - the runtime is gone from the map by
    // then, and no later stop or unload could ever clear it.
    await wb.stopRuntime(live);
    assert.equal(live.retired, true, 'a stopped gateway is retired');
    assert.equal(live.timer, null, 'the stop clears the interval it held');

    const late = wb.startRefreshTimer(live);
    assert.equal(late, null, 'a late refresh must not arm an interval on a retired gateway');
    assert.equal(live.timer, null);
  } finally {
    if (live.timer !== null) clearInterval(live.timer);
  }
});

test('a port taken between the reservation and the bind does not kill the gateway', async () => {
  // `reservePort` binds a probe socket and closes it; the shim then binds the
  // same port. Anything on this machine can take the port in that gap - on
  // Windows a released port is immediately available - and the bind then fails
  // with EADDRINUSE. Holding the port here reproduces exactly that state.
  const holder = await new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  const stolen = holder.address().port;
  const runtime = { region: 'cn', portFallback: false, shim: null, catalog: { visible: () => [], current: () => [] } };
  let shim;
  try {
    shim = await wb.bindShim('cn', runtime, stolen);
    assert.equal(runtime.portFallback, true, 'the moved address must be recorded, not hidden');
    assert.notEqual(shim.port(), stolen, 'it cannot be serving on the port it lost');
    assert.notEqual(shim.port(), 0, 'the gateway has to be listening somewhere');
    const res = await probe(shim.port());
    assert.equal(res.status, 200, 'the gateway still serves this session');
  } finally {
    if (shim) await shim.close();
    await releasePorts([holder]);
  }
});

test('a free preferred port is bound as-is and is not reported as a fallback', async () => {
  const reserved = await new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  const port = reserved.address().port;
  await releasePorts([reserved]);
  const runtime = { region: 'global', portFallback: false, shim: null, catalog: { visible: () => [], current: () => [] } };
  let shim;
  try {
    shim = await wb.bindShim('global', runtime, port);
    assert.equal(runtime.portFallback, false, 'a run that got its port has not fallen back');
    assert.equal(shim.port(), port, 'the reserved port is the one bound');
  } finally {
    if (shim) await shim.close();
  }
});
