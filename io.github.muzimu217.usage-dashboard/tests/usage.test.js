"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const agg = require("../lib/aggregate.js");
const plugin = require("../main.js");

describe("io.github.muzimu217.usage-dashboard aggregate", () => {
  it("normalizes turns and aggregates headline tokens, models, sessions, and streaks", () => {
    const day1 = new Date(2026, 4, 10, 14, 0, 0).getTime();
    const day2 = new Date(2026, 4, 11, 9, 30, 0).getTime();
    const nowMs = new Date(2026, 4, 11, 20, 0, 0).getTime();

    const turns = [
      {
        turnId: "t1",
        sessionId: "session-alpha-1234",
        sessionTitle: "Refactor tests",
        modelId: "claude-sonnet",
        startedAt: day1 - 1000,
        endedAt: day1,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 400,
      },
      // Duplicate turnId should be deduped.
      {
        turnId: "t1",
        sessionId: "session-alpha-1234",
        endedAt: day1,
        inputTokens: 999,
        outputTokens: 999,
      },
      {
        turnId: "t2",
        sessionId: "session-beta-5678",
        sessionTitle: "Fix bugs",
        modelId: "gpt-5",
        startedAt: day2 - 500,
        endedAt: day2,
        inputTokens: 200,
        outputTokens: 100,
        reasoningTokens: 75,
      },
    ];

    const cube = agg.aggregateCube(turns, nowMs);
    assert.equal(agg.isCube(cube), true);
    assert.equal(cube.cards.totalTokens, 450);
    assert.equal(cube.cards.turnCount, 2);
    assert.equal(cube.cards.sessionCount, 2);
    assert.equal(cube.cards.currentStreak, 2);
    assert.equal(cube.cards.longestStreak, 2);
    assert.equal(cube.cards.streakIncludesToday, true);
    assert.equal(cube.diagnostics.cacheReadTokens, 400);
    assert.equal(cube.diagnostics.reasoningTokens, 75);
    assert.equal(cube.models[0].modelId, "gpt-5");
    assert.equal(cube.models[0].tokens, 300);
    assert.equal(cube.topSessions.length, 2);
  });
});

describe("io.github.muzimu217.usage-dashboard plugin", () => {
  it("walks paginated turns into settings and handles command + unsupported host", async () => {
    const prevPi = globalThis.pi;
    const settingsUpdates = [];
    const commands = new Map();
    let opened = 0;

    globalThis.pi = {
      plugin: {
        setSettings: async (next) => {
          settingsUpdates.push(next);
        },
      },
      commands: {
        register: async (cmd) => commands.set(cmd.id, cmd),
        unregister: async (id) => commands.delete(id),
      },
      ui: {
        openPanel: async () => {
          opened += 1;
        },
        showToast: async () => {},
      },
      usage: {
        listTurns: async ({ cursor }) => {
          if (!cursor && settingsUpdates.filter((u) => u.scanState?.status === "scanning").length <= 1) {
            return {
              turns: [
                {
                  turnId: "t-a",
                  sessionId: "s-1",
                  endedAt: Date.now() - 1000,
                  inputTokens: 120,
                  outputTokens: 30,
                  modelId: "gemini-2.5",
                },
              ],
              nextCursor: "page2",
            };
          }
          if (cursor === "page2") {
            return {
              turns: [
                {
                  turnId: "t-b",
                  sessionId: "s-1",
                  endedAt: Date.now(),
                  inputTokens: 80,
                  outputTokens: 20,
                  modelId: "gemini-2.5",
                },
              ],
              nextCursor: null,
            };
          }
          return { turns: [], nextCursor: null };
        },
      },
    };

    try {
      await plugin.onLoad();
      const cube = await plugin.__test.refreshCube("test");
      assert.ok(cube);
      assert.equal(cube.cards.totalTokens, 250);
      assert.ok(settingsUpdates.some((u) => u.scanState?.status === "ready"));

      await commands.get("usageDashboard.open").run();
      assert.equal(opened, 1);

      // Simulate host without pi.usage.listTurns
      delete globalThis.pi.usage;
      // Wait for any in-flight command refreshCube before testing unsupported path
      await new Promise((r) => setTimeout(r, 20));
      const res = await plugin.__test.refreshCube("unsupported-check");
      assert.equal(res, null);
      assert.ok(settingsUpdates.some((u) => u.scanState?.status === "unsupported"));
    } finally {
      await plugin.onUnload();
      assert.equal(commands.size, 0);
      globalThis.pi = prevPi;
    }
  });
});
