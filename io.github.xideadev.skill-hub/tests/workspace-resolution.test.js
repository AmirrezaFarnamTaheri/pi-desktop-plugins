'use strict';

/**
 * The panel must ask the host which workspace is open, not read the host's own
 * SQLite database. main.js opened `~/.pi-desktop/pi.sqlite` (a private,
 * undeclared implementation detail) with `node:sqlite` and guessed a workspace
 * from the newest row; `pi.workspace.get()` is the declared facade.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-ws-'));
const HOME = path.join(ROOT, 'home');
const STALE_WS = path.join(ROOT, 'stale-workspace');
const REAL_WS = path.join(ROOT, 'real-workspace');
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(STALE_WS, { recursive: true });
fs.mkdirSync(REAL_WS, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.PI_SKILL_HUB_DATA_DIR;

const main = require('../main.js');
const DB_FILE = path.join(HOME, '.pi-desktop', 'pi.sqlite');

let dbAvailable = true;
try {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  const db = new DatabaseSync(DB_FILE);
  db.exec('CREATE TABLE projects (path TEXT)');
  db.prepare('INSERT INTO projects (path) VALUES (?)').run(STALE_WS);
  db.close();
} catch {
  dbAvailable = false;
}

function host(workspaceGet) {
  return {
    plugin: {
      async getDataPath() {
        return path.join(ROOT, 'data');
      },
      async getSettings() {
        return {};
      },
    },
    workspace: { get: workspaceGet },
    commands: { async register() {}, async unregister() {} },
    events: { on() {} },
    services: { async register() {} },
  };
}

test('a failed pi.workspace.get falls back to cwd, never to the host database', async (t) => {
  if (!dbAvailable) {
    t.skip('node:sqlite is unavailable on this Node build');
    return;
  }
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  assert.ok(fs.existsSync(DB_FILE), 'the fixture database was not created');

  globalThis.pi = host(async () => {
    throw new Error('not implemented');
  });
  try {
    const res = await main.onPanelInvoke('skills.list', {});
    assert.equal(res.ok, true, res.error);
    assert.notEqual(
      path.resolve(res.currentWorkspace),
      path.resolve(STALE_WS),
      'the workspace was guessed by reading the host sqlite file',
    );
    assert.equal(path.resolve(res.currentWorkspace), path.resolve(process.cwd()));
  } finally {
    delete globalThis.pi;
  }
});

test('the workspace the host reports still wins', async () => {
  globalThis.pi = host(async () => ({ path: REAL_WS }));
  try {
    const res = await main.onPanelInvoke('skills.list', {});
    assert.equal(res.ok, true, res.error);
    assert.equal(path.resolve(res.currentWorkspace), path.resolve(REAL_WS));
  } finally {
    delete globalThis.pi;
  }
});
