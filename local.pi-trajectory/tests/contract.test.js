"use strict";

// Host-contract tests: every `pi.*` call this plugin makes is checked against
// the documented shape, an empty cursor is not a cursor, usage is paged to the
// end instead of being capped, the log directory comes from the plugin data
// path, and the auto-reveal is a setting rather than a constant.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../main.js");
const jsonl = require("../lib/jsonl.js");
const { withPi, makeHome, withHome, entry, turn, iso, jsonlLine, T0, settle } = require("./host.js");

const isCode = (code) => (error) => {
  assert.equal(
    error && error.code,
    code,
    `expected a ${code} error, got ${error && error.code}: ${error && error.message}`,
  );
  return true;
};

describe("local.pi-trajectory host contracts", () => {
  // -------------------------------------------------------------------------
  // P2: pi.session.get is read on faith
  // -------------------------------------------------------------------------
  it("rejects a session row without a session id", async () => {
    await withPi({ get: async () => ({ title: "no id" }) }, async () => {
      await assert.rejects(
        () => plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" }),
        isCode("INVALID_RESPONSE"),
      );
    });
  });

  it("accepts the app's internal { session } wrapper from session.get", async () => {
    await withPi({ get: async ({ sessionId }) => ({ session: { id: sessionId, title: "wrapped" } }) }, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      assert.equal(snapshot.header.title, "wrapped");
      assert.equal(snapshot.header.sessionId, "sess-1");
    });
  });

  it("rejects a session row that belongs to another session", async () => {
    await withPi({ get: async () => ({ sessionId: "sess-other", title: "wrong" }) }, async () => {
      await assert.rejects(
        () => plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" }),
        isCode("INVALID_RESPONSE"),
      );
    });
  });

  // -------------------------------------------------------------------------
  // P2: pi.session.listMessages is read on faith
  // -------------------------------------------------------------------------
  it("rejects a listMessages payload without an items array", async () => {
    await withPi({ listMessages: async () => ({ nextCursor: null }) }, async () => {
      await assert.rejects(
        () => plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" }),
        isCode("INVALID_RESPONSE"),
      );
    });
  });

  it("rejects a listMessages payload whose cursor is not a string", async () => {
    await withPi({ listMessages: async () => ({ items: [], nextCursor: 42 }) }, async () => {
      await assert.rejects(
        () => plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" }),
        isCode("INVALID_RESPONSE"),
      );
    });
  });

  // -------------------------------------------------------------------------
  // P2: pi.usage.listTurns is read on faith, and belongs to one session
  // -------------------------------------------------------------------------
  it("rejects a usage payload without a turns array", async () => {
    await withPi({}, async () => {
      await assert.rejects(
        () => plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" }),
        isCode("INVALID_RESPONSE"),
      );
    }, { usage: { listTurns: async () => ({ nextCursor: null }) } });
  });

  it("rejects a turn that belongs to another session", async () => {
    await withPi({}, async () => {
      await assert.rejects(
        () => plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" }),
        isCode("INVALID_RESPONSE"),
      );
    }, {
      usage: {
        listTurns: async () => ({
          // `usage-dashboard` queries the same host with a {fromMs,toMs} window;
          // a row that says it belongs to another session means the filter the
          // caller asked for was not applied, so the numbers cannot be trusted.
          turns: [turn("t1", T0, { sessionId: "sess-9", inputTokens: 10 })],
          nextCursor: null,
        }),
      },
    });
  });

  it("pages the whole usage history instead of stopping at one page", async () => {
    const state = { calls: 0 };
    await withPi({}, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      assert.equal(state.calls, 3, `listTurns was called ${state.calls} times`);
      assert.equal(snapshot.totals.turns, 1500, "every page has to reach the ledger");
      assert.ok(
        !snapshot.notes.some((note) => note.code === "usageTruncated"),
        `paging to the end is not truncation: ${JSON.stringify(snapshot.notes)}`,
      );
    }, {
      usage: {
        listTurns: async (query) => {
          state.calls += 1;
          assert.equal(query.sessionId, "sess-1", "this plugin asks by sessionId, not by time window");
          const page = state.calls;
          const rows = Array.from({ length: 500 }, (_, index) =>
            turn(`p${page}-t${index}`, T0 + page * 1000000 + index * 10, { sessionId: "sess-1" }),
          );
          return { turns: rows, nextCursor: page < 3 ? `usage-${page}` : null };
        },
      },
    });
  });

  it("does not claim the newest turns when usage paging stops", async () => {
    let calls = 0;
    await withPi({}, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      const note = snapshot.notes.find((candidate) => candidate.code === "usageTruncated");
      assert.ok(note, `expected a usageTruncated note, got ${JSON.stringify(snapshot.notes)}`);
      assert.ok(note.params.pages >= 2, `the note has to say how far the walk got: ${JSON.stringify(note.params)}`);

      // The wording belongs to the view, so render it the way the view does.
      require("../views/messages.js");
      const template = globalThis.TrajectoryMessages.en["note.usageTruncated"];
      const rendered = template.replace(/\{(\w+)\}/g, (match, key) =>
        key in note.params ? String(note.params[key]) : match,
      );
      assert.doesNotMatch(
        rendered,
        /newest/i,
        "the host never promised an order, so the note must not claim \"the newest N turns\"",
      );
      assert.match(rendered, /page/, "the note has to name what actually stopped the walk");
    }, {
      usage: {
        listTurns: async () => {
          calls += 1;
          // A live cursor on every page: only the plugin's own page bound can
          // stop this walk.
          return {
            turns: [turn(`t${calls}`, T0 + calls * 2000, { sessionId: "sess-1" })],
            nextCursor: `usage-${calls}`,
          };
        },
      },
    });
  });

  // -------------------------------------------------------------------------
  // P2: a falsy cursor is not a live cursor
  // -------------------------------------------------------------------------
  it("treats an empty nextCursor as the end of the message list", async () => {
    const state = { calls: 0 };
    await withPi({
      listMessages: async () => {
        state.calls += 1;
        return {
          items: [{ id: "m1", role: "user", content: "x", createdAt: iso(T0) }],
          nextCursor: "",
        };
      },
    }, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      assert.equal(state.calls, 1, `an empty cursor must not trigger a second call (got ${state.calls})`);
      assert.deepEqual(snapshot.records.map((record) => record.recordId), ["m1"], "no duplicated rows");
      assert.ok(
        !snapshot.notes.some((note) => note.code === "pagingStalled"),
        `nothing stalled: ${JSON.stringify(snapshot.notes)}`,
      );
      assert.equal(snapshot.truncated, false, "an empty cursor is not truncation");
    });
  });

  it("treats an empty usage nextCursor as the end of the turn list", async () => {
    const state = { calls: 0 };
    await withPi({}, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      assert.equal(state.calls, 1);
      assert.equal(snapshot.totals.turns, 1);
      assert.ok(
        !snapshot.notes.some((note) => note.code === "usageTruncated"),
        `an empty cursor is not truncation: ${JSON.stringify(snapshot.notes)}`,
      );
    }, {
      usage: {
        listTurns: async () => {
          state.calls += 1;
          return { turns: [turn("t1", T0, { sessionId: "sess-1" })], nextCursor: "" };
        },
      },
    });
  });

  // -------------------------------------------------------------------------
  // P3: the same row served twice across two pages
  // -------------------------------------------------------------------------
  it("dedupes rows the host serves twice across pages", async () => {
    const row = (id, offset) => ({ id, role: "user", content: `text ${id}`, createdAt: iso(T0 + offset) });
    await withPi({
      listMessages: async ({ cursor }) => (cursor === undefined
        ? { items: [row("a", 0), row("b", 10)], nextCursor: "page-2" }
        : { items: [row("b", 10), row("c", 20)], nextCursor: null }),
    }, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      assert.deepEqual(
        snapshot.records.map((record) => record.recordId),
        ["a", "b", "c"],
        "an inclusive page boundary must not duplicate a record",
      );
    });
  });

  // -------------------------------------------------------------------------
  // P3: auto-reveal fired on every activation with no way to turn it off
  // -------------------------------------------------------------------------
  it("gates the auto-reveal on the autoReveal setting", async () => {
    const revealed = [];
    const handlers = new Map();
    const prev = globalThis.pi;
    globalThis.pi = {
      app: { getLocale: async () => "en" },
      plugin: { getSettings: async () => ({ maxMessages: 500, pageSize: 100, autoReveal: false }) },
      commands: { register: async () => {}, unregister: async () => {} },
      events: { on: (name, handler) => handlers.set(name, handler), off: () => {} },
      ui: { revealView: async (arg) => revealed.push(arg) },
      session: { getActive: async () => ({ sessionId: "sess-auto-off-a" }) },
      usage: { listTurns: async () => ({ turns: [], nextCursor: null }) },
    };
    try {
      await plugin.onLoad();
      await settle(20);
      assert.equal(revealed.length, 0, "the setting is off: nothing may be revealed at load");
      handlers.get("session:activated")?.({ sessionId: "sess-auto-off-b" });
      await settle(20);
      assert.equal(revealed.length, 0, "the setting is off: activating a session must not reveal");
    } finally {
      await plugin.onUnload();
      globalThis.pi = prev;
    }
  });

  it("reveals by default when the setting is absent", async () => {
    const revealed = [];
    const prev = globalThis.pi;
    globalThis.pi = {
      app: { getLocale: async () => "en" },
      plugin: { getSettings: async () => ({ maxMessages: 500, pageSize: 100 }) },
      commands: { register: async () => {}, unregister: async () => {} },
      events: { on: () => {}, off: () => {} },
      ui: { revealView: async (arg) => revealed.push(arg) },
      session: { getActive: async () => ({ sessionId: "sess-auto-default" }) },
      usage: { listTurns: async () => ({ turns: [], nextCursor: null }) },
    };
    try {
      await plugin.onLoad();
      await settle(20);
      assert.equal(revealed.length, 1, "the documented default is on");
    } finally {
      await plugin.onUnload();
      globalThis.pi = prev;
    }
  });

  // -------------------------------------------------------------------------
  // P3: the sessions dir ignored pi.plugin.getDataPath outside `workbench`
  // -------------------------------------------------------------------------
  it("resolves the sessions directory from the plugin data path", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "traj-data-"));
    const prev = globalThis.pi;
    let calls = 0;
    globalThis.pi = {
      plugin: {
        getDataPath: async () => {
          calls += 1;
          return base;
        },
      },
    };
    try {
      await jsonl.primeDataPath();
      assert.equal(jsonl.sessionsDir(), path.join(base, "sessions"));
      await jsonl.primeDataPath();
      assert.equal(calls, 1, "the data path is resolved once and then cached");
    } finally {
      globalThis.pi = prev;
    }
  });

  it("reads a session file from the plugin data path", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "traj-data-read-"));
    const sessions = path.join(base, "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, "s-data.jsonl"), jsonlLine(entry("m1", T0)));
    const prev = globalThis.pi;
    globalThis.pi = { plugin: { getDataPath: async () => base } };
    try {
      await jsonl.primeDataPath();
      const details = jsonl.readSessionDetails("s-data");
      assert.equal(details.available, true, "the log lives under the plugin data path");
      assert.deepEqual(details.order, ["m1"]);
    } finally {
      globalThis.pi = prev;
    }
  });
});
