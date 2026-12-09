"use strict";

/**
 * Regression tests for the defects found in the usage-dashboard review:
 * an unauthorised failure toast, an unbounded page walk, an unstable fallback
 * turn id, unbounded strings/numbers copied into the cube, a colliding
 * session label and a silent accept of a malformed `listTurns` page.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const agg = require("../lib/aggregate.js");
const plugin = require("../main.js");

const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));

/** Minimal `pi` stub: records settings writes, toasts and the command table. */
function makeHost(options = {}) {
  const settings = [];
  const toasts = [];
  const commands = new Map();
  const host = {
    plugin: {
      setSettings: async (next) => {
        settings.push(next);
      },
    },
    commands: {
      register: async (cmd) => commands.set(cmd.id, cmd),
      unregister: async (id) => commands.delete(id),
    },
    ui: {
      openPanel: async () => undefined,
      showToast: async (message, level) => {
        toasts.push({ message, level });
      },
    },
    usage: {
      listTurns: async () => ({ turns: [], nextCursor: null }),
    },
  };
  if (options.showToast) host.ui.showToast = options.showToast;
  return { host, settings, toasts, commands };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition was not met before the timeout");
}

/** Run `body(hostParts)` with a fake `pi`, restoring the real one afterwards. */
async function withHost(options, body) {
  const parts = makeHost(options);
  const previous = globalThis.pi;
  globalThis.pi = parts.host;
  try {
    await body(parts);
  } finally {
    await plugin.onUnload().catch(() => undefined);
    globalThis.pi = previous;
  }
}

describe("usage-dashboard manifest", () => {
  it("declares the notify permission the failure toast uses", () => {
    assert.ok(Array.isArray(MANIFEST.permissions), "manifest.permissions must be an array");
    assert.ok(MANIFEST.permissions.includes("ui.panel"));
    assert.ok(MANIFEST.permissions.includes("usage.read"));
    assert.ok(
      MANIFEST.permissions.includes("notify"),
      "main.js calls pi.ui.showToast, so the manifest must declare \"notify\"",
    );
  });
});

describe("usage-dashboard failure path", () => {
  it("toasts a failed command walk without leaving an unhandled rejection", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await withHost({}, async ({ host, settings, toasts, commands }) => {
        await plugin.onLoad();
        // Join the load-time walk so the next refresh starts a fresh one.
        await plugin.__test.refreshCube("probe");

        host.usage.listTurns = async () => {
          throw new Error("usage.read denied");
        };

        await commands.get("usageDashboard.open").run();
        await waitFor(() => settings.some((update) => update.scanState?.status === "failed"));
        await new Promise((resolve) => setTimeout(resolve, 30));

        assert.deepEqual(unhandled, [], "the failure path must not reject unhandled");
        assert.ok(
          toasts.some((toast) => toast.level === "warn"),
          "the user should see a warning toast",
        );
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("survives a host that refuses the notify permission", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const refusing = () => {
        throw new Error('ui.showToast requires the "notify" permission');
      };
      await withHost({ showToast: refusing }, async ({ host, settings, commands }) => {
        await plugin.onLoad();
        await plugin.__test.refreshCube("probe");

        host.usage.listTurns = async () => {
          throw new Error("usage.read denied");
        };

        await commands.get("usageDashboard.open").run();
        await waitFor(() => settings.some((update) => update.scanState?.status === "failed"));
        await new Promise((resolve) => setTimeout(resolve, 30));

        assert.deepEqual(unhandled, [], "a refusing toast must not reject unhandled");
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("usage-dashboard page walk", () => {
  it("stops at a page cap with a stated reason instead of looping forever", async () => {
    let calls = 0;
    const previous = globalThis.pi;
    globalThis.pi = {
      plugin: { setSettings: async () => undefined },
      usage: {
        listTurns: async () => {
          calls += 1;
          // A fresh cursor every time: only the page cap can stop this walk.
          return { turns: [], nextCursor: `always-more-${calls}` };
        },
      },
    };
    try {
      await assert.rejects(
        () => plugin.__test.refreshCube("page-cap"),
        /page/i,
        "the walk must fail with a message naming the page bound",
      );
      assert.equal(calls, plugin.__test.MAX_PAGES_PER_WINDOW, "the page cap must be the bound that stops the walk");
    } finally {
      globalThis.pi = previous;
    }
  });

  it("stops when the host repeats the cursor", async () => {
    let calls = 0;
    const previous = globalThis.pi;
    globalThis.pi = {
      plugin: { setSettings: async () => undefined },
      usage: {
        listTurns: async () => {
          calls += 1;
          return {
            turns: [{ turnId: `t-${calls}`, sessionId: "s-1", endedAt: Date.now(), inputTokens: 1 }],
            nextCursor: "same-cursor",
          };
        },
      },
    };
    try {
      await assert.rejects(() => plugin.__test.refreshCube("repeat-cursor"), /cursor/i);
      assert.equal(calls, 2, "a repeated cursor must stop the walk on the next request");
    } finally {
      globalThis.pi = previous;
    }
  });

  it("fails loudly when listTurns returns an unrecognised page shape", async () => {
    const previous = globalThis.pi;
    const updates = [];
    globalThis.pi = {
      plugin: {
        setSettings: async (next) => {
          updates.push(next);
        },
      },
      usage: {
        // A bare array is what the simulator's default stub returns; the
        // plugin must not read it as an empty history and publish a lie.
        listTurns: async () => [{ turnId: "t-1", sessionId: "s-1", endedAt: Date.now(), inputTokens: 10 }],
      },
    };
    try {
      await assert.rejects(
        () => plugin.__test.refreshCube("bad-shape"),
        /unrecognised|unrecognized/i,
        "an unexpected payload must be reported, not aggregated",
      );
      const last = updates[updates.length - 1];
      assert.equal(last.scanState.status, "failed");
      assert.equal(
        updates.some((update) => "usageCube" in update),
        false,
        "no cube may be published from an unreadable page",
      );
    } finally {
      globalThis.pi = previous;
    }
  });

  it("dedupes a turn re-served at a window seam when the host omits turnId", async () => {
    const nowMs = new Date(2026, 4, 11, 20, 0, 0).getTime();
    const rows = [
      { sessionId: "sess-seam", startedAt: nowMs - 2000, endedAt: nowMs - 1000, inputTokens: 10, outputTokens: 5 },
      { sessionId: "sess-seam", startedAt: nowMs - 500, endedAt: nowMs - 100, inputTokens: 7, outputTokens: 3 },
    ];
    // Every window re-serves the same page: the inclusive seam case.
    const listTurns = async () => ({ turns: rows, nextCursor: null });

    const walk = await plugin.__test.collectTurns(listTurns, nowMs, null);
    assert.equal(walk.windowsWalked, plugin.__test.MAX_WINDOWS);
    assert.equal(walk.turns.length, 2, "a re-served turn must not be counted again");

    const cube = agg.aggregateCube(walk.turns, nowMs);
    assert.equal(cube.cards.turnCount, 2);
    assert.equal(cube.cards.totalTokens, 25);
  });
});

describe("usage-dashboard cube bounds", () => {
  it("clamps unbounded strings copied out of a turn", () => {
    const nowMs = new Date(2026, 4, 11, 20, 0, 0).getTime();
    const hostile = [
      {
        turnId: "huge-1",
        sessionId: "s-huge",
        sessionTitle: "T".repeat(200_000),
        modelId: "m".repeat(5000),
        endedAt: nowMs - 1000,
        inputTokens: 300_000,
      },
    ];

    const turn = agg.normalizeTurn(hostile[0]);
    assert.ok(turn.sessionTitle.length <= 120, `sessionTitle kept ${turn.sessionTitle.length} chars`);
    assert.ok(turn.modelId.length <= 120, `modelId kept ${turn.modelId.length} chars`);

    const cube = agg.aggregateCube(hostile, nowMs);
    assert.ok(cube.topSessions[0].sessionTitle.length <= 120);
    assert.ok(cube.models[0].modelId.length <= 120);
    assert.ok(
      JSON.stringify(cube).length < 20_000,
      `the published cube grew to ${JSON.stringify(cube).length} bytes`,
    );
  });

  it("clamps absurd counts and rejects impossible timestamps", () => {
    const nowMs = new Date(2026, 4, 11, 20, 0, 0).getTime();
    const turns = [
      { turnId: "big-1", sessionId: "s-big", endedAt: nowMs - 1000, inputTokens: 1e308, outputTokens: 1e308 },
      { turnId: "big-2", sessionId: "s-big", endedAt: nowMs - 500, inputTokens: 1e308, outputTokens: 1e308 },
      { turnId: "far", sessionId: "s-far", endedAt: Number.MAX_SAFE_INTEGER, inputTokens: 5 },
    ];

    assert.ok(agg.count(1e308) <= Number.MAX_SAFE_INTEGER, "count() must enforce a numeric ceiling");

    const cube = agg.aggregateCube(turns, nowMs);
    assert.equal(Number.isFinite(cube.cards.totalTokens), true, "totalTokens must stay finite");
    assert.equal(agg.isCube(cube), true);

    // Settings round-trip: Infinity would serialise to null and be rejected.
    const roundTripped = JSON.parse(JSON.stringify(cube));
    assert.equal(typeof roundTripped.cards.totalTokens, "number");
    assert.equal(agg.isCube(roundTripped), true);

    for (const day of cube.daily) {
      assert.match(day.date, /^\d{4}-\d{2}-\d{2}$/, `day key ${day.date} is not a calendar day`);
    }
    assert.equal(cube.cards.turnCount, 2, "a turn with an impossible endedAt must be dropped");
    assert.ok(cube.depth.lastEndedAt <= nowMs, "depth must not record an impossible timestamp");
  });

  it("keeps top-session labels distinguishable when ids share a prefix", () => {
    const nowMs = new Date(2026, 4, 11, 20, 0, 0).getTime();
    const turns = ["alpha", "beta", "gamma", "delta", "epsilon"].map((suffix, index) => ({
      turnId: `p-${suffix}`,
      sessionId: `sess-0000-${suffix}`,
      endedAt: nowMs - index * 1000,
      inputTokens: 10 * (index + 1),
    }));

    const cube = agg.aggregateCube(turns, nowMs);
    assert.equal(cube.topSessions.length, 5);
    const labels = cube.topSessions.map((session) => session.sessionId);
    assert.equal(new Set(labels).size, 5, `labels collided: ${labels.join(", ")}`);
    for (const label of labels) assert.ok(label.length >= 8);
  });
});
