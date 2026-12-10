"use strict";

// Shared host fixtures for the Trajectory plugin tests. Not a test file: the
// runner is only ever pointed at `tests\<name>.test.js`, so this module is
// required, never executed on its own.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const T0 = 1770000000000;
const iso = (ms) => new Date(ms).toISOString();
const jsonlLine = (value) => `${JSON.stringify(value)}\n`;

/** A message entry as pi writes it to the session JSONL. */
function entry(id, createdAt, extra = {}) {
  return {
    type: "message",
    id,
    role: "user",
    createdAt: createdAt === undefined ? undefined : iso(createdAt),
    blocks: [{ type: "text", text: `text ${id}` }],
    meta: {},
    ...extra,
  };
}

/** A usage turn as `pi.usage.listTurns` returns it. */
function turn(turnId, startedAt, extra = {}) {
  return { turnId, startedAt, endedAt: startedAt + 1000, ...extra };
}

/**
 * Install a fake host facade, run the callback, always restore the old one.
 *
 * `options` overrides one branch of the facade, so a test only has to spell
 * out the part it is about.
 */
async function withPi(session, run, options = {}) {
  const prev = globalThis.pi;
  globalThis.pi = {
    app: { getLocale: async () => "en", ...(options.app ?? {}) },
    plugin: {
      getSettings: async () => ({ maxMessages: 500, pageSize: 100, ...(options.settings ?? {}) }),
      ...(options.plugin ?? {}),
    },
    commands: { register: async () => {}, unregister: async () => {} },
    events: { on() {}, off() {} },
    ui: { revealView: async () => {} },
    usage: { listTurns: async () => ({ turns: [], nextCursor: null }), ...(options.usage ?? {}) },
    session: {
      getActive: async () => ({ sessionId: "sess-1" }),
      get: async ({ sessionId }) => ({ sessionId, title: "fixture", messageCount: 0 }),
      listMessages: async () => ({ items: [], nextCursor: null }),
      ...session,
    },
  };
  try {
    return await run(globalThis.pi);
  } finally {
    globalThis.pi = prev;
  }
}

/** A throwaway home directory with an empty sessions folder. */
function makeHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "traj-store-"));
  const sessions = path.join(root, ".pi-desktop", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  return { root, sessions };
}

/** Point the JSONL reader at a throwaway home for the duration of `run`. */
function withHome(home, run) {
  const prevUserProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  process.env.USERPROFILE = home.root;
  process.env.HOME = home.root;
  try {
    return run();
  } finally {
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}

/** Let pending microtasks and timers settle. */
function settle(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { T0, iso, jsonlLine, entry, turn, withPi, makeHome, withHome, settle };
