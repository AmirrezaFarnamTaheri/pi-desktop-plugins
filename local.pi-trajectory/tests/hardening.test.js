"use strict";

// Regression tests for the real-host defects listed in the v0.2.0 report:
// unbounded paging, null session meta, whole-file JSONL re-reads, the async
// workbench data path, `"undefined"` header ids, dead host-log branches and
// epoch-0 timestamps.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../main.js");
const jsonl = require("../lib/jsonl.js");

const T0 = 1770000000000;
const iso = (ms) => new Date(ms).toISOString();

/** Install a fake host facade, run the callback, always restore the old one. */
async function withPi(session, run) {
  const prev = globalThis.pi;
  globalThis.pi = {
    app: { getLocale: async () => "en" },
    plugin: { getSettings: async () => ({ maxMessages: 500, pageSize: 100 }) },
    commands: { register: async () => {}, unregister: async () => {} },
    events: { on() {}, off() {} },
    ui: { revealView: async () => {} },
    usage: { listTurns: async () => ({ turns: [], nextCursor: null }) },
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

const jsonlLine = (value) => `${JSON.stringify(value)}\n`;

/** Message entry as pi writes it to the session JSONL. */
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

/** Count whole-file reads (`fs.readFileSync`) performed by `run`. */
function countFullReads(run) {
  const original = fs.readFileSync;
  let calls = 0;
  fs.readFileSync = function patched(...args) {
    calls += 1;
    return original.apply(this, args);
  };
  try {
    run();
  } finally {
    fs.readFileSync = original;
  }
  return calls;
}

describe("local.pi-trajectory hardening", () => {
  // -------------------------------------------------------------------------
  // P2: paging loops forever when the host repeats a cursor
  // -------------------------------------------------------------------------
  it("stops paging when the host repeats a cursor", { timeout: 10000 }, async () => {
    const state = { calls: 0 };
    await withPi(
      {
        listMessages: async () => {
          state.calls += 1;
          // Guard the test itself: the old code never stopped.
          if (state.calls > 500) throw new Error("unbounded paging loop");
          return { items: [], nextCursor: "c-next" };
        },
      },
      async () => {
        const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
        assert.ok(state.calls <= 3, `listMessages was called ${state.calls} times`);
        assert.equal(snapshot.records.length, 0);
        assert.ok(
          snapshot.notes.some((note) => note.code === "pagingStalled"),
          `expected a pagingStalled note, got ${JSON.stringify(snapshot.notes)}`,
        );
      },
    );
  });

  it("bounds paging by a maximum page count", { timeout: 10000 }, async () => {
    const state = { calls: 0 };
    await withPi(
      {
        listMessages: async () => {
          state.calls += 1;
          return {
            items: [{ id: `m${state.calls}`, role: "user", content: "x", createdAt: iso(T0 + state.calls) }],
            nextCursor: `cursor-${state.calls}`,
          };
        },
      },
      async () => {
        const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
        assert.equal(state.calls, plugin.MAX_LIST_PAGES);
        assert.ok(
          snapshot.notes.some((note) => note.code === "pageLimit"),
          `expected a pageLimit note, got ${JSON.stringify(snapshot.notes)}`,
        );
        assert.equal(snapshot.truncated, true);
      },
    );
  });

  // -------------------------------------------------------------------------
  // P2: `session.get -> null` crashed the channel
  // -------------------------------------------------------------------------
  it("reports a missing session instead of throwing a TypeError", async () => {
    await withPi({ get: async () => null }, async () => {
      await assert.rejects(
        () => plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-gone" }),
        (error) => {
          assert.equal(error.code, "NOT_FOUND");
          assert.match(error.message, /sess-gone/);
          return true;
        },
      );
    });
  });

  // -------------------------------------------------------------------------
  // P2 (perf): whole-file JSONL re-read on every snapshot
  // -------------------------------------------------------------------------
  it("does not re-read or re-parse an unchanged session file", () => {
    const home = makeHome();
    const file = path.join(home.sessions, "s-warm.jsonl");
    fs.writeFileSync(file, jsonlLine(entry("m1", T0)) + jsonlLine(entry("m2", T0 + 10)));
    withHome(home, () => {
      const first = jsonl.readSessionDetails("s-warm");
      assert.equal(first.order.length, 2);
      const reads = countFullReads(() => {
        const second = jsonl.readSessionDetails("s-warm");
        assert.equal(second, first, "an unchanged file must reuse the cached projection");
        assert.equal(second.order.length, 2);
      });
      assert.equal(reads, 0, "an unchanged file must not be read again");
    });
  });

  it("reads only the appended bytes when the session file grows", () => {
    const home = makeHome();
    const file = path.join(home.sessions, "s-append.jsonl");
    fs.writeFileSync(file, jsonlLine(entry("m1", T0)) + jsonlLine(entry("m2", T0 + 10)));
    withHome(home, () => {
      assert.equal(jsonl.readSessionDetails("s-append").order.length, 2);
      fs.appendFileSync(file, jsonlLine(entry("m3", T0 + 20)));
      let details;
      const reads = countFullReads(() => {
        details = jsonl.readSessionDetails("s-append");
      });
      assert.equal(details.order.length, 3);
      assert.ok(details.byId.has("m3"));
      assert.equal(reads, 0, "an append must not trigger a whole-file re-read");
    });
  });

  it("keeps a torn trailing line pending and parses it once it is complete", () => {
    const home = makeHome();
    const file = path.join(home.sessions, "s-torn.jsonl");
    const third = JSON.stringify(entry("m3", T0 + 20));
    fs.writeFileSync(file, jsonlLine(entry("m1", T0)) + jsonlLine(entry("m2", T0 + 10)) + third.slice(0, 12));
    withHome(home, () => {
      assert.equal(jsonl.readSessionDetails("s-torn").order.length, 2);
      fs.appendFileSync(file, third.slice(12) + "\n");
      const details = jsonl.readSessionDetails("s-torn");
      assert.equal(details.order.length, 3);
      assert.ok(details.byId.has("m3"));
    });
  });

  it("starts over when the session file shrinks", () => {
    const home = makeHome();
    const file = path.join(home.sessions, "s-shrink.jsonl");
    fs.writeFileSync(file, jsonlLine(entry("m1", T0)) + jsonlLine(entry("m2", T0 + 10)) + jsonlLine(entry("m3", T0 + 20)));
    withHome(home, () => {
      assert.equal(jsonl.readSessionDetails("s-shrink").order.length, 3);
      fs.writeFileSync(file, jsonlLine(entry("only", T0)));
      const details = jsonl.readSessionDetails("s-shrink");
      assert.equal(details.order.length, 1);
      assert.ok(details.byId.has("only"));
    });
  });

  it("enriches records with the JSONL timestamp when the host row has none", () => {
    const details = jsonl.parseSessionDetails([entry("m1", T0)]);
    const snapshot = plugin.project({ sessionId: "s" }, [{ id: "m1", role: "user", content: "x" }], [], { details });
    assert.equal(snapshot.records[0].timestamp, T0);
  });

  // -------------------------------------------------------------------------
  // P3: async workbench data path threw from sessionsDir()
  // -------------------------------------------------------------------------
  it("does not throw when the workbench data path is a promise", () => {
    const prev = globalThis.pi;
    globalThis.pi = { app: { runtime: "workbench" }, plugin: { getDataPath: () => Promise.resolve(path.join(os.tmpdir(), "wb")) } };
    try {
      assert.equal(typeof jsonl.sessionsDir(), "string");
      assert.equal(jsonl.readStamp("sess-x"), null);
    } finally {
      globalThis.pi = prev;
    }
  });

  it("uses the workbench data path when it is synchronous", () => {
    const prev = globalThis.pi;
    const base = path.join(os.tmpdir(), "wb-sync");
    globalThis.pi = { app: { runtime: "workbench" }, plugin: { getDataPath: () => base } };
    try {
      assert.equal(jsonl.sessionsDir(), path.join(base, "sessions"));
    } finally {
      globalThis.pi = prev;
    }
  });

  // -------------------------------------------------------------------------
  // P3: header.sessionId rendered the literal "undefined"
  // -------------------------------------------------------------------------
  it("falls back to meta.id for the header session id", () => {
    const snapshot = plugin.project({ id: "sess-from-id", title: "T" }, [], []);
    assert.equal(snapshot.header.sessionId, "sess-from-id");
    assert.notEqual(snapshot.header.sessionId, "undefined");
  });

  // -------------------------------------------------------------------------
  // P3: dead getLog / getLogStamp branches
  // -------------------------------------------------------------------------
  it("ignores host getLog/getLogStamp even when the facade exposes them", async () => {
    const calls = { getLog: 0, getLogStamp: 0 };
    await withPi(
      {
        getLog: async () => {
          calls.getLog += 1;
          return { entries: [entry("m1", T0)], stamp: { size: 1, mtimeMs: 1 } };
        },
        getLogStamp: async () => {
          calls.getLogStamp += 1;
          return { size: 1, mtimeMs: 1 };
        },
      },
      async () => {
        // An id with no file behind it, so the projection cannot depend on the
        // machine's real session store.
        const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-no-file-4f2a" });
        const stamped = await plugin.onPanelInvoke("traj.stamp", { sessionId: "sess-no-file-4f2a" });
        assert.equal(calls.getLog, 0, "pi.session.getLog is not part of the installed host");
        assert.equal(calls.getLogStamp, 0, "pi.session.getLogStamp is not part of the installed host");
        assert.equal(snapshot.source, "host");
        // Documented traj.stamp payload: { sessionId, stamp }.
        assert.deepEqual(Object.keys(stamped).sort(), ["sessionId", "stamp"]);
      },
    );
  });

  // -------------------------------------------------------------------------
  // P3: unusable timestamps landed on epoch 0
  // -------------------------------------------------------------------------
  it("keeps an unusable record timestamp null instead of 0", () => {
    const snapshot = plugin.project({ sessionId: "s" }, [{ id: "m1", role: "user", content: "x" }], []);
    assert.equal(snapshot.records[0].timestamp, null);
    assert.equal(snapshot.totals.toolSpans.length, 0);
  });

  it("keeps a dateless compaction timestamp null and sorts it last", () => {
    const details = jsonl.parseSessionDetails([
      { type: "compaction" },
      entry("m1", T0),
    ]);
    assert.equal(details.extra[0].timestamp, null);
    const snapshot = plugin.project(
      { sessionId: "s" },
      [{ id: "m1", role: "user", content: "x", createdAt: iso(T0) }],
      [],
      { details },
    );
    const last = snapshot.records[snapshot.records.length - 1];
    assert.equal(last.kind, "compacted");
    assert.equal(last.timestamp, null);
    assert.equal(snapshot.records[0].recordId, "m1");
  });
});
