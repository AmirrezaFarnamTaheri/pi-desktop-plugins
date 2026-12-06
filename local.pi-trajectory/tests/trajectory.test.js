"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const plugin = require("../main.js");

describe("local.pi-trajectory", () => {
  it("projects host messages and usage turns via traj.snapshot", async () => {
    const prevPi = globalThis.pi;
    const commands = new Map();
    const eventHandlers = new Map();
    const revealed = [];

    const t0 = 1770000000000;
    globalThis.pi = {
      app: { getLocale: async () => "en" },
      plugin: { getSettings: async () => ({ maxMessages: 500, pageSize: 100 }) },
      commands: {
        register: async (c) => commands.set(c.id, c),
        unregister: async (id) => commands.delete(id),
      },
      events: {
        on: (ev, fn) => eventHandlers.set(ev, fn),
        off: (ev) => eventHandlers.delete(ev),
      },
      ui: {
        revealView: async (arg) => revealed.push(arg),
      },
      session: {
        getActive: async () => ({ sessionId: "sess-1" }),
        get: async ({ sessionId }) => ({
          sessionId,
          title: "Test trajectory",
          source: "desktop",
          originKind: "chat",
          projectPath: "/tmp/proj",
          messageCount: 2,
          createdAt: new Date(t0).toISOString(),
          updatedAt: new Date(t0 + 2000).toISOString(),
        }),
        listMessages: async () => ({
          items: [
            { id: "m1", role: "user", content: "Inspect tests", createdAt: new Date(t0 + 100).toISOString() },
            {
              id: "m2",
              role: "tool",
              content: "",
              createdAt: new Date(t0 + 500).toISOString(),
              tool: { name: "bash", status: "ok", callId: "c1" },
            },
          ],
          nextCursor: null,
        }),
      },
      usage: {
        listTurns: async () => ({
          turns: [
            {
              turnId: "turn-1",
              startedAt: t0,
              endedAt: t0 + 1500,
              providerId: "google",
              modelId: "gemini-2.5-pro",
              inputTokens: 120,
              outputTokens: 60,
            },
          ],
          nextCursor: null,
        }),
      },
    };

    try {
      await plugin.onLoad();
      assert.ok(commands.has("trajectory.openView"));

      const snap = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      assert.equal(snap.header.sessionId, "sess-1");
      assert.equal(snap.records.length, 2);
      assert.equal(snap.records[0].turnId, "turn-1");
      assert.equal(snap.totals.usage.input, 120);
      assert.equal(snap.totals.tools, 1);

      await assert.rejects(() => plugin.onPanelInvoke("traj.snapshot", {}), /non-empty sessionId/);
      await assert.rejects(() => plugin.onPanelInvoke("traj.unknown", {}), /unknown channel/);
    } finally {
      await plugin.onUnload();
      assert.equal(commands.size, 0);
      globalThis.pi = prevPi;
    }
  });
});
