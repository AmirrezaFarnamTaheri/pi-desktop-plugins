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
async function withPi(session, run, options = {}) {
  const prev = globalThis.pi;
  globalThis.pi = {
    // `options.app` selects the runtime under test: only the workbench host
    // reports `runtime: "workbench"` and keeps session logs in memory.
    app: { getLocale: async () => "en", ...(options.app ?? {}) },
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


/**
 * The in-memory session log as the workbench store serves it
 * (`shared/workbench-sessions.cjs`): entries plus the `{ size, mtimeMs }` stamp
 * where `size` is the log length and `mtimeMs` the per-session revision.
 */
function workbenchSession() {
  const stamp = { size: 3, mtimeMs: 41 };
  return {
    stamp,
    log: {
      entries: [
        {
          type: "message",
          id: "w1",
          role: "assistant",
          createdAt: iso(T0),
          blocks: [{ type: "text", text: "hello from the workbench" }],
          meta: {
            responseDurationMs: 1200,
            modelId: "gpt-x",
            providerId: "openai",
            modelSystem: {
              version: 1,
              messageJson: JSON.stringify({ content: "system prompt", sections: { base: "system prompt" } }),
            },
          },
        },
        {
          type: "message",
          id: "w2",
          role: "tool",
          createdAt: iso(T0 + 400),
          blocks: [{ type: "tool_call", callId: "c-1", name: "bash", durationMs: 350, result: "ok" }],
          meta: {},
        },
        { type: "compaction", createdAt: iso(T0 + 800), summary: "compacted 12 messages" },
      ],
      stamp,
    },
  };
}
/**
 * Record the file offsets `fs.readSync` was asked for while `run` executes.
 *
 * The reader opens the file with `openSync` and reads with `readSync`, so the
 * old patch on `fs.readFileSync` never observed a single call: both
 * "reads === 0" assertions below were vacuous. Offsets make the assertion
 * meaningful — a read at 0 is a whole-file read, and the incremental reader
 * may only ask for the bytes appended since the previous snapshot.
 */
function recordReadOffsets(run) {
  const original = fs.readSync;
  const offsets = [];
  fs.readSync = function patched(fd, buffer, offset, length, position) {
    offsets.push(position);
    return original.call(this, fd, buffer, offset, length, position);
  };
  try {
    run();
  } finally {
    fs.readSync = original;
  }
  return offsets;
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
  // 26: MAX_LIST_PAGES is a page limit, not a message limit
  // -------------------------------------------------------------------------
  it("reports the page limit as a page limit and the message limit separately", { timeout: 10000 }, async () => {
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
        const note = snapshot.notes.find((entry) => entry.code === "pageLimit");
        assert.ok(note, `expected a pageLimit note, got ${JSON.stringify(snapshot.notes)}`);
        // The two limits are different numbers and both have to be reported.
        assert.equal(note.params.maxPages, plugin.MAX_LIST_PAGES);
        assert.equal(note.params.maxMessages, 500, "the settings fixture configures 500 messages");

        // The wording belongs to the view, so render it the way the view does.
        require("../views/messages.js");
        const template = globalThis.TrajectoryMessages.en["note.pageLimit"];
        const rendered = template.replace(/\{(\w+)\}/g, (match, key) => (
          key in note.params ? String(note.params[key]) : match
        ));
        assert.match(rendered, /page/, "the page limit has to be named as a page limit");
        assert.match(rendered, /message limit \(500\)/);
        assert.doesNotMatch(rendered, /message limit \(200\)/, "200 pages is not a 200-message limit");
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
      const offsets = recordReadOffsets(() => {
        const second = jsonl.readSessionDetails("s-warm");
        assert.equal(second, first, "an unchanged file must reuse the cached projection");
        assert.equal(second.order.length, 2);
      });
      assert.deepEqual(offsets, [], "an unchanged file must not be read again");
    });
  });

  it("reads only the appended bytes when the session file grows", () => {
    const home = makeHome();
    const file = path.join(home.sessions, "s-append.jsonl");
    fs.writeFileSync(file, jsonlLine(entry("m1", T0)) + jsonlLine(entry("m2", T0 + 10)));
    withHome(home, () => {
      assert.equal(jsonl.readSessionDetails("s-append").order.length, 2);
      const previousSize = fs.statSync(file).size;
      fs.appendFileSync(file, jsonlLine(entry("m3", T0 + 20)));
      let details;
      const offsets = recordReadOffsets(() => {
        details = jsonl.readSessionDetails("s-append");
      });
      assert.equal(details.order.length, 3);
      assert.ok(details.byId.has("m3"));
      assert.deepEqual(
        offsets,
        [previousSize],
        "an append must read exactly the bytes appended since the previous snapshot",
      );
    });
  });

  it("observes the reads the reader really performs", () => {
    // Guards the two assertions above: they were vacuous while the file was
    // read with openSync/readSync, because only fs.readFileSync was patched.
    const home = makeHome();
    const file = path.join(home.sessions, "s-cold.jsonl");
    fs.writeFileSync(file, jsonlLine(entry("m1", T0)) + jsonlLine(entry("m2", T0 + 10)));
    withHome(home, () => {
      const offsets = recordReadOffsets(() => {
        assert.equal(jsonl.readSessionDetails("s-cold").order.length, 2);
      });
      assert.deepEqual(offsets, [0], "a cold read starts at offset 0 and has to be observable");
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

  // -------------------------------------------------------------------------
  // 30: the incremental offset was derived by re-encoding decoded text
  // -------------------------------------------------------------------------
  it("keeps a valid offset when a read splits a multibyte character", () => {
    const home = makeHome();
    const file = path.join(home.sessions, "s-split.jsonl");
    const line = Buffer.from(jsonlLine(entry("m-中", T0)), "utf8");
    // Cut one byte into the 中 of the id: the read ends mid-character, so the
    // decoded text carries a U+FFFD for the two bytes that never arrived.
    const cut = line.indexOf(Buffer.from("中", "utf8")) + 1;
    fs.writeFileSync(file, line.subarray(0, cut));
    withHome(home, () => {
      // Nothing complete yet. Re-encoding the decoded tail used to report
      // offset = read - (read + 2) = -2 here, and every later readSync threw
      // ERR_OUT_OF_RANGE, so the session never gained any details again.
      assert.equal(jsonl.readSessionDetails("s-split").order.length, 0);

      fs.appendFileSync(file, line.subarray(cut));
      const details = jsonl.readSessionDetails("s-split");
      assert.deepEqual(details.order, ["m-中"]);
      assert.equal(details.byId.get("m-中").text, "text m-中", "the split character must survive");

      // And the stream keeps working afterwards.
      fs.appendFileSync(file, jsonlLine(entry("m2", T0 + 10)));
      const grown = jsonl.readSessionDetails("s-split");
      assert.deepEqual(grown.order, ["m-中", "m2"]);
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
  // 28/29: the log lives in memory on one runtime and in a file on the other
  // -------------------------------------------------------------------------
  it("ignores host getLog/getLogStamp outside the workbench runtime", async () => {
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
        // The native host has neither method: the file reader is the only
        // source, so a same-shaped facade must not be mistaken for the
        // workbench one (which is what the next test exercises).
        assert.equal(calls.getLog, 0, "the native runtime has no in-memory session log");
        assert.equal(calls.getLogStamp, 0, "the native runtime has no in-memory stamp");
        assert.equal(snapshot.source, "host");
        assert.equal(stamped.stamp, null, "no file, no stamp");
        // Documented traj.stamp payload: { sessionId, stamp }.
        assert.deepEqual(Object.keys(stamped).sort(), ["sessionId", "stamp"]);
      },
    );
  });

  it("uses the workbench stamp and log when the runtime keeps them in memory", async () => {
    const workbench = workbenchSession();
    const calls = { getLog: 0, getLogStamp: 0 };
    await withPi(
      {
        listMessages: async () => ({
          items: [
            { id: "w1", role: "assistant", content: "hello" },
            { id: "w2", role: "tool", content: "" },
          ],
          nextCursor: null,
        }),
        getLog: async () => {
          calls.getLog += 1;
          return workbench.log;
        },
        getLogStamp: async () => {
          calls.getLogStamp += 1;
          return workbench.stamp;
        },
      },
      async () => {
        const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "wb-1" });
        assert.ok(calls.getLog >= 1, "the workbench log is the only source of per-record details");
        assert.ok(calls.getLogStamp >= 1);
        assert.equal(snapshot.source, "workbench");

        // The three things the view lost when only the file was read.
        assert.equal(snapshot.records[0].durationMs, 1200, "response duration");
        assert.equal(snapshot.records[1].tool.durationMs, 350, "tool duration");
        assert.equal(snapshot.totals.toolDurationMs, 350);
        assert.equal(snapshot.prompts.length, 1, "prompt anatomy");
        assert.equal(snapshot.totals.compactions, 1);
        assert.deepEqual(snapshot.stamp, { size: 3, mtimeMs: 41 });

        // Polling needs a stamp that actually moves when a turn settles.
        const before = await plugin.onPanelInvoke("traj.stamp", { sessionId: "wb-1" });
        assert.deepEqual(before.stamp, { size: 3, mtimeMs: 41 });
        workbench.stamp.mtimeMs = 42;
        const after = await plugin.onPanelInvoke("traj.stamp", { sessionId: "wb-1" });
        assert.deepEqual(after.stamp, { size: 3, mtimeMs: 42 });
        assert.notDeepEqual(after.stamp, before.stamp);
      },
      { app: { runtime: "workbench" } },
    );
  });

  // -------------------------------------------------------------------------
  // 27: sorting must not depend on whether details were available
  // -------------------------------------------------------------------------
  it("sorts and reindexes host-only records when no log is available", () => {
    const hostRows = [
      { id: "no-time", role: "user", content: "undated" },
      { id: "late", role: "user", content: "later", createdAt: iso(T0 + 10) },
      { id: "early", role: "user", content: "earlier", createdAt: iso(T0) },
    ];
    const unavailable = { available: false, byId: new Map(), extra: [], prompts: [], order: [] };
    // Both shapes of "no log": no details at all, and details that reported
    // themselves unavailable. Both must come out in the same order.
    for (const extra of [{}, { details: unavailable }]) {
      const snapshot = plugin.project({ sessionId: "s" }, hostRows, [], extra);
      assert.deepEqual(
        snapshot.records.map((record) => record.recordId),
        ["early", "late", "no-time"],
        `undated rows must sort last (${JSON.stringify(extra)})`,
      );
      assert.deepEqual(
        snapshot.records.map((record) => record.index),
        [1, 2, 3],
        "index has to match the order on screen",
      );
    }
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
