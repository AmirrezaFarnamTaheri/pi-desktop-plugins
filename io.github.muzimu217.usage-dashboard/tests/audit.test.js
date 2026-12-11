"use strict";

/**
 * Regression tests for the second review of the usage dashboard: a page cap
 * that threw away 32 000 already-read turns, a single empty window that
 * truncated all older history behind an "all history" label, two normalisation
 * passes on the load path, an ungated toast, a settings blob polled in full,
 * a panel data channel the rest of the repo does not use, and five accounting
 * slots that silently merged, dropped or mislabelled turns.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const agg = require("../lib/aggregate.js");
const plugin = require("../main.js");

const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
const DAY_MS = 86_400_000;

/** Install a `pi` stub for one test and hand back the recorder. */
function makeHost(parts = {}) {
  const settings = {};
  const updates = [];
  const commands = new Map();
  const toasts = [];
  const panels = [];
  const host = {
    plugin: {
      setSettings: async (next) => {
        updates.push(next);
        Object.assign(settings, next);
        return { ...settings };
      },
      getSettings: async () => ({ ...settings }),
      getManifest: () => parts.manifest || MANIFEST,
    },
    commands: {
      register: async (command) => commands.set(command.id, command),
      unregister: async (id) => commands.delete(id),
    },
    ui: {
      openPanel: async (request) => {
        panels.push(request);
      },
      showToast: async (message, level) => {
        toasts.push({ message, level });
      },
    },
    usage: { listTurns: parts.listTurns || (async () => ({ turns: [], nextCursor: null })) },
  };
  if (parts.noNotifyPermission) host.plugin.getManifest = () => ({ ...MANIFEST, permissions: ["ui.panel", "usage.read"] });
  return {
    host,
    settings,
    updates,
    commands,
    toasts,
    panels,
    /** Settings writes that published a cube. */
    cubes: () => updates.filter((update) => "usageCube" in update),
  };
}

async function withHost(parts, body) {
  const recorder = makeHost(parts);
  const previous = globalThis.pi;
  globalThis.pi = recorder.host;
  try {
    await body(recorder);
  } finally {
    await plugin.onUnload().catch(() => undefined);
    globalThis.pi = previous;
  }
}

/* ------------------------------------------------------------- page cap */

describe("usage-dashboard window bounds", () => {
  it("publishes the turns it already read when one window hits the page cap", async () => {
    let calls = 0;
    await withHost(
      {
        listTurns: async () => {
          calls += 1;
          // A fresh cursor forever: only the page cap can stop this window.
          return {
            turns: [
              {
                turnId: `cap-${calls}`,
                sessionId: "s-cap",
                endedAt: Date.now() - calls * 1000,
                inputTokens: 10,
                outputTokens: 5,
              },
            ],
            nextCursor: `always-more-${calls}`,
          };
        },
      },
      async ({ updates, cubes }) => {
        const cube = await plugin.__test.refreshCube("page-cap");

        assert.equal(calls, plugin.__test.MAX_PAGES_PER_WINDOW, "the page bound must still stop the walk");
        assert.ok(cube, "a partial cube must be published instead of nothing at all");
        assert.equal(cube.scan.truncated, true, "the cube must say it is incomplete");
        assert.match(String(cube.scan.truncation), /page/i, "and name the bound that stopped it");
        assert.equal(
          cube.cards.turnCount,
          plugin.__test.MAX_PAGES_PER_WINDOW,
          "every turn read before the bound has to be counted",
        );

        const published = cubes().pop();
        assert.ok(published, "settings received the partial cube");
        assert.equal(published.scanState.status, "ready", "a truncated walk is still a usable board");
        assert.equal(published.scanState.truncated, true);
        assert.equal(
          updates.some((update) => update.scanState?.status === "failed"),
          false,
          "a truncated walk is a partial board, not a failure",
        );
      },
    );
  });

  it("walks past one empty window so a long gap does not truncate older history", async () => {
    const recent = { turnId: "recent", sessionId: "s-1", endedAt: Date.now() - DAY_MS, inputTokens: 100 };
    const older = { turnId: "older", sessionId: "s-2", endedAt: Date.now() - 740 * DAY_MS, inputTokens: 40 };
    // Window 0 has the recent turn, window 1 is the >365-day gap, window 2 has
    // the older turn, and only the two empties after it end the walk.
    const script = [[recent], [], [older], [], []];
    let call = 0;

    await withHost(
      {
        listTurns: async () => ({ turns: script[Math.min(call++, script.length - 1)], nextCursor: null }),
      },
      async ({ cubes, updates }) => {
        const cube = await plugin.__test.refreshCube("gap");

        assert.equal(cube.cards.turnCount, 2, "a turn behind a one-year gap must still be counted");
        assert.equal(cube.cards.totalTokens, 140);
        assert.equal(cube.scan.complete, true, "the walk reached the end of the history");
        assert.equal(cube.scan.windowsWalked, 5, "two consecutive empty windows end the walk, one does not");
        assert.equal(cube.scan.coverageFrom, older.endedAt, "the cube states the oldest turn it covered");

        const ready = updates.filter((update) => update.scanState?.status === "ready").pop();
        assert.equal(ready.scanState.complete, true);
        assert.equal(ready.scanState.coverageFrom, older.endedAt);
      },
    );
  });

  it("marks the cube partial when the window cap, not the history, ends the walk", async () => {
    let call = 0;
    await withHost(
      {
        listTurns: async () => ({
          turns: [{ turnId: `w-${call++}`, sessionId: "s-w", endedAt: Date.now(), inputTokens: 3 }],
          nextCursor: null,
        }),
      },
      async () => {
        const cube = await plugin.__test.refreshCube("window-cap");

        assert.equal(cube.scan.windowsWalked, plugin.__test.MAX_WINDOWS);
        assert.equal(cube.scan.complete, false, "a window-capped walk did not reach the end of the history");
        assert.equal(cube.scan.truncated, true);
        assert.ok(cube.scan.coverageFrom > 0);
      },
    );
  });

  it("reads the bare-array page the reference host returns", async () => {
    // pihost/host.cjs answers `options.turns || []` with no envelope at all.
    const rows = [{ turnId: "host-1", sessionId: "s-1", endedAt: Date.now(), inputTokens: 7 }];
    let calls = 0;
    await withHost(
      {
        listTurns: async () => {
          calls += 1;
          return rows;
        },
      },
      async () => {
        const cube = await plugin.__test.refreshCube("bare-array");

        assert.equal(calls > 1, true, "the walk still pages on");
        assert.equal(cube.cards.turnCount, 1, "the turn was deduped, not refused");
        assert.equal(cube.cards.totalTokens, 7);
      },
    );
  });
});

/* --------------------------------------------------- aggregation plumbing */

/**
 * Load `main.js` against a counting proxy of the aggregation module, so a test
 * can say "the load path aggregates through the accumulator, not by
 * re-normalising the whole history a second time".
 */
function loadCountingPlugin() {
  const aggregatePath = require.resolve("../lib/aggregate.js");
  const mainPath = require.resolve("../main.js");
  const real = require(aggregatePath);
  const entry = require.cache[aggregatePath];
  const counts = { aggregateCube: 0, normalizeTurn: 0, createAccumulator: 0 };
  const proxy = { ...real };
  proxy.normalizeTurn = (turn) => {
    counts.normalizeTurn += 1;
    return real.normalizeTurn(turn);
  };
  proxy.aggregateCube = (...args) => {
    counts.aggregateCube += 1;
    return real.aggregateCube(...args);
  };
  if (typeof real.createAccumulator === "function") {
    proxy.createAccumulator = (...args) => {
      counts.createAccumulator += 1;
      return real.createAccumulator(...args);
    };
  }
  require.cache[aggregatePath] = { ...entry, exports: proxy };
  delete require.cache[mainPath];
  const fresh = require(mainPath);
  return {
    plugin: fresh,
    counts,
    restore() {
      require.cache[aggregatePath] = entry;
      delete require.cache[mainPath];
    },
  };
}

describe("usage-dashboard load path", () => {
  it("normalises each turn once and chunks the aggregation per window", async () => {
    const counting = loadCountingPlugin();
    const previous = globalThis.pi;
    const script = [
      [{ turnId: "a", sessionId: "s", endedAt: Date.now(), inputTokens: 10 }],
      [{ turnId: "b", sessionId: "s", endedAt: Date.now() - 1000, inputTokens: 20 }],
      [],
      [],
    ];
    let call = 0;
    globalThis.pi = makeHost({
      listTurns: async () => ({ turns: script[Math.min(call++, script.length - 1)], nextCursor: null }),
    }).host;
    try {
      const cube = await counting.plugin.__test.refreshCube("chunking");

      assert.equal(cube.cards.turnCount, 2);
      assert.equal(counting.counts.createAccumulator, 1, "one accumulator per walk");
      assert.equal(
        counting.counts.aggregateCube,
        0,
        "the walk must not aggregate (and re-normalise) the whole history again at the end",
      );
      assert.equal(counting.counts.normalizeTurn, 2, "one normalisation per turn, not one per turn per pass");
    } finally {
      globalThis.pi = previous;
      await counting.plugin.onUnload().catch(() => undefined);
      counting.restore();
    }
  });

  it("yields to the event loop between windows", async () => {
    // A macrotask queued *during* the first window must have run by the time
    // the next window is requested. That is only possible if the walk hands the
    // event loop back between windows; a walk that stays in microtasks (the old
    // synchronous aggregation) never lets it run, so the flag stays false.
    const seen = [];
    let probe = false;
    const script = [
      [{ turnId: "y0", sessionId: "s", endedAt: Date.now(), inputTokens: 1 }],
      [{ turnId: "y1", sessionId: "s", endedAt: Date.now() - 1000, inputTokens: 1 }],
      [{ turnId: "y2", sessionId: "s", endedAt: Date.now() - 2000, inputTokens: 1 }],
      [],
      [],
    ];
    let call = 0;
    await withHost(
      {
        listTurns: async () => {
          if (call === 0) setImmediate(() => { probe = true; });
          seen.push(probe);
          return { turns: script[Math.min(call++, script.length - 1)], nextCursor: null };
        },
      },
      async () => {
        await plugin.__test.refreshCube("yield");
      },
    );
    assert.ok(seen.length >= 3, "the walk walked several windows");
    assert.equal(seen[0], false, "the probe was still queued during the first window");
    assert.equal(seen[1], true, "the walk must hand the event loop back between windows");
  });
});

/* --------------------------------------------------------- panel channel */

describe("usage-dashboard panel channel", () => {
  it("serves a stamp channel that never carries the cube", async () => {
    await withHost({}, async ({ panels }) => {
      await plugin.onLoad();
      const cube = await plugin.__test.refreshCube("stamp-probe");

      assert.equal(typeof plugin.onPanelInvoke, "function", "the panel needs a plugin-owned data channel");
      const stamp = await plugin.onPanelInvoke("usage.stamp", {});
      assert.equal(stamp.ok, true);
      assert.equal("cube" in stamp, false, "the per-poll payload must not carry the cube");
      assert.ok(JSON.stringify(stamp).length < 2_000, "the stamp stays small");
      assert.equal(stamp.scanState.status, "ready");

      const full = await plugin.onPanelInvoke("usage.cube", {});
      assert.equal(full.ok, true);
      assert.equal(full.revision, stamp.revision, "both channels describe the same publication");
      assert.equal(full.cube.generatedAt, cube.generatedAt);
      assert.equal(panels.length, 0, "publishing a cube must not steal focus");
    });
  });

  it("answers an unknown channel with ok:false instead of throwing", async () => {
    await withHost({}, async () => {
      const result = await plugin.onPanelInvoke("usage.nope", {});
      assert.equal(result.ok, false);
      assert.match(String(result.message), /channel/i);
    });
  });

  it("opens the contributed view with an explicit view id", async () => {
    await withHost({}, async ({ panels }) => {
      await plugin.onLoad();
      await plugin.__test.refreshCube("open-view");
      const open = plugin.__test.openView;
      assert.equal(typeof open, "function", "the command must be reachable from the test surface");
      await open();
      assert.equal(panels.length, 1);
      assert.equal(panels[0]?.viewId, "usageDashboard", "openPanel must name the contributed view");
    });
  });

  it("contributes the panel as a view and declares the permission it needs", () => {
    const views = Array.isArray(MANIFEST.contributes?.views) ? MANIFEST.contributes.views : [];
    const view = views.find((entry) => entry.id === "usageDashboard");
    assert.ok(view, "contributes.views must describe the dashboard");
    assert.equal(view.entry, "renderer/index.html");
    assert.ok(
      MANIFEST.permissions.includes("ui.view"),
      "a contributed view needs the ui.view permission",
    );
  });
});

/* ------------------------------------------------------------ notify gate */

describe("usage-dashboard notifications", () => {
  it("never asks a host that does not grant notify for a toast", async () => {
    await withHost({ noNotifyPermission: true }, async ({ host, toasts, updates }) => {
      await plugin.onLoad();
      await plugin.__test.refreshCube("notify-probe");
      host.usage.listTurns = async () => {
        throw new Error("usage.read denied");
      };
      const command = plugin.__test.openView;
      await command();
      // Let the background walk publish its failure.
      for (let attempt = 0; attempt < 100 && !updates.some((u) => u.scanState?.status === "failed"); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(updates.some((update) => update.scanState?.status === "failed"), "the failure is published");
      assert.deepEqual(toasts, [], "an undeclared notify permission must not be exercised");
    });
  });
});

/* -------------------------------------------------------- aggregate fixes */

describe("usage-dashboard aggregate review fixes", () => {
  const NOW = new Date(2026, 4, 11, 20, 0, 0).getTime();

  it("groups turns without a session id into one unknown session", () => {
    const cube = agg.aggregateCube(
      [
        { turnId: "n1", endedAt: NOW - 1000, inputTokens: 5 },
        { turnId: "n2", endedAt: NOW - 2000, inputTokens: 7 },
      ],
      NOW,
    );

    assert.equal(cube.cards.turnCount, 2);
    assert.equal(cube.cards.sessionCount, 1, "two anonymous turns are one unknown session, not two sessions");
    assert.equal(cube.topSessions.length, 1);
    assert.equal(cube.topSessions[0].tokens, 12);
    assert.equal(cube.topSessions[0].turnCount, 2);
  });

  it("keeps two providers serving the same model apart", () => {
    const cube = agg.aggregateCube(
      [
        { turnId: "m1", sessionId: "s", providerId: "anthropic", modelId: "claude-sonnet", endedAt: NOW - 1000, inputTokens: 10 },
        { turnId: "m2", sessionId: "s", providerId: "openai", modelId: "claude-sonnet", endedAt: NOW - 2000, inputTokens: 20 },
      ],
      NOW,
    );

    assert.equal(cube.models.length, 2, "one slice per provider/model pair");
    assert.deepEqual(
      cube.models.map((model) => model.tokens).sort((left, right) => left - right),
      [10, 20],
    );
    assert.equal(
      new Set(cube.models.map((model) => model.modelId)).size,
      2,
      "the slices need distinguishable ids",
    );
    assert.equal(cube.cards.totalTokens, 30, "the headline is unchanged by the split");
  });

  it("rejects a cube the panel cannot render", () => {
    const cube = agg.aggregateCube([{ turnId: "c1", sessionId: "s", endedAt: NOW, inputTokens: 1 }], NOW);
    assert.equal(agg.isCube(cube), true);
    delete cube.dailyByModel;
    assert.equal(agg.isCube(cube), false, "isCube must not accept a cube whose panel render throws");
  });

  it("counts the turns it cannot place on a day instead of dropping them silently", () => {
    const cube = agg.aggregateCube(
      [
        { turnId: "no-time", inputTokens: 5 },
        { turnId: "dup", sessionId: "s", endedAt: NOW, inputTokens: 1 },
        { turnId: "dup", sessionId: "s", endedAt: NOW, inputTokens: 1 },
      ],
      NOW,
    );

    assert.equal(cube.cards.turnCount, 1, "only the placed, unique turn is counted");
    assert.equal(cube.depth.droppedTurns, 1, "a turn with no timestamp is reported, not swallowed");
    assert.equal(cube.depth.duplicateTurns, 1, "and so is a duplicate id");
  });

  it("counts active days the way the streaks count them", () => {
    const cube = agg.aggregateCube(
      [
        { turnId: "d1", sessionId: "s", endedAt: NOW, inputTokens: 10 },
        { turnId: "d2", sessionId: "s", endedAt: NOW - DAY_MS, inputTokens: 0 },
      ],
      NOW,
    );

    assert.equal(cube.daily.length, 2, "both days carry a turn");
    assert.equal(cube.depth.activeDays, 1, "but only one of them carries tokens, like the streak rule");
    assert.equal(cube.cards.currentStreak, 1);
  });
});
