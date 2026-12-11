"use strict";

// Snapshot-shape tests: the list rows carry a summary, the inspector gets the
// bodies from `traj.record`, every field that leaves the plugin process is
// capped, prompt anatomy is deduped by a real hash, turn attribution has a
// nearest-turn fallback and peak concurrency is a sweep, not a quadratic scan.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const plugin = require("../main.js");
const jsonl = require("../lib/jsonl.js");
const { withPi, entry, iso, T0 } = require("./host.js");

const WORKBENCH = { app: { runtime: "workbench" } };

/** Boot a workbench host whose in-memory log serves `entries`. */
function withWorkbenchLog(entries, session, run) {
  return withPi(
    {
      getLog: async () => ({ entries }),
      getLogStamp: async () => ({ size: entries.length, mtimeMs: entries.length }),
      ...session,
    },
    run,
    WORKBENCH,
  );
}

describe("local.pi-trajectory snapshot shape", () => {
  // -------------------------------------------------------------------------
  // P2: the snapshot was a full-fidelity dump, re-sent on every turn end
  // -------------------------------------------------------------------------
  it("keeps list rows to a summary instead of a full-fidelity dump", async () => {
    const body = "x".repeat(1500);
    const items = Array.from({ length: 5000 }, (_, index) => ({
      id: `m${index}`,
      role: "user",
      content: body,
      createdAt: iso(T0 + index * 10),
    }));
    await withPi({ listMessages: async () => ({ items, nextCursor: null }) }, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      const bytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
      assert.ok(
        bytes < 3 * 1024 * 1024,
        `the snapshot is ${(bytes / 1048576).toFixed(2)} MiB; list rows must carry a summary only`,
      );
      assert.equal(snapshot.records.length, 5000);
      assert.equal(snapshot.records[0].content, undefined, "the body belongs to traj.record");
      assert.equal(snapshot.records[0].thinking, undefined);
      assert.ok(snapshot.records[0].summary.length > 0, "the row still has to say something");
    });
  });

  it("serves the full record body on its own channel and caps it", async () => {
    const entries = [
      {
        type: "message",
        id: "m1",
        role: "assistant",
        createdAt: iso(T0),
        blocks: [
          { type: "text", text: `z${"z".repeat(200000)}` },
          { type: "thinking", text: "t".repeat(90000) },
        ],
        meta: { responseDurationMs: 12 },
      },
    ];
    await withWorkbenchLog(entries, {
      listMessages: async () => ({
        items: [{ id: "m1", role: "assistant", content: "list row", createdAt: iso(T0) }],
        nextCursor: null,
      }),
    }, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      assert.equal(snapshot.records[0].content, undefined, "the list row must not carry the body");

      const detail = await plugin.onPanelInvoke("traj.record", { sessionId: "sess-1", recordId: "m1" });
      assert.equal(detail.available, true);
      assert.ok(detail.content.startsWith("zzz"), "the body still arrives, byte for byte");
      assert.ok(detail.content.length <= 20000, `content was ${detail.content.length} chars`);
      assert.equal(detail.contentTruncated, true, "a capped body has to say it was capped");
      assert.ok(detail.thinking.length <= 20000, `thinking was ${detail.thinking.length} chars`);
      assert.equal(detail.thinkingTruncated, true);
    });
  });

  it("caps tool arguments and results served by traj.record", async () => {
    const entries = [
      {
        type: "message",
        id: "m2",
        role: "tool",
        createdAt: iso(T0),
        blocks: [
          {
            type: "tool_call",
            callId: "c1",
            name: "bash",
            durationMs: 5,
            args: { command: "a".repeat(50000) },
            result: "r".repeat(50000),
          },
        ],
        meta: {},
      },
    ];
    await withWorkbenchLog(entries, {
      listMessages: async () => ({
        items: [{ id: "m2", role: "tool", content: "", createdAt: iso(T0), tool: { name: "bash", status: "ok" } }],
        nextCursor: null,
      }),
    }, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      assert.equal(snapshot.records[0].tool.args, undefined, "args belong to traj.record");
      assert.equal(snapshot.records[0].tool.result, undefined);
      assert.equal(snapshot.records[0].tool.name, "bash", "the cheap facts stay on the row");

      const detail = await plugin.onPanelInvoke("traj.record", { sessionId: "sess-1", recordId: "m2" });
      const args = typeof detail.tool.args === "string" ? detail.tool.args : JSON.stringify(detail.tool.args);
      const result = typeof detail.tool.result === "string" ? detail.tool.result : JSON.stringify(detail.tool.result);
      assert.ok(args.length <= 20000, `args were ${args.length} chars`);
      assert.equal(detail.tool.argsTruncated, true);
      assert.ok(result.length <= 20000, `result was ${result.length} chars`);
      assert.equal(detail.tool.resultTruncated, true);
    });
  });

  it("keeps prompt anatomy metadata without the prompt bodies", async () => {
    const messageJson = JSON.stringify({
      content: "system prompt",
      sections: { base: "system prompt", tools: "tool list" },
    });
    const entries = [
      {
        type: "message",
        id: "m1",
        role: "user",
        createdAt: iso(T0),
        blocks: [{ type: "text", text: "hi" }],
        meta: { modelSystem: { version: 1, messageJson } },
      },
    ];
    await withWorkbenchLog(entries, {
      listMessages: async () => ({
        items: [{ id: "m1", role: "user", content: "hi", createdAt: iso(T0) }],
        nextCursor: null,
      }),
    }, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      assert.equal(snapshot.prompts.length, 1);
      assert.equal(snapshot.prompts[0].prompt, undefined, "the prompt body must not ride in the snapshot");
      assert.equal(snapshot.prompts[0].length, "system prompt".length);
      assert.ok(snapshot.prompts[0].sections.length >= 2);
      assert.equal(snapshot.prompts[0].sections[0].content, undefined, "nor may its sections");

      const detail = await plugin.onPanelInvoke("traj.record", { sessionId: "sess-1", recordId: "m1" });
      assert.ok(detail.prompt, "the inspector still needs the prompt in force for this record");
      const contents = detail.prompt.sections.map((section) => section.content);
      assert.ok(contents.includes("system prompt"), `sections were ${JSON.stringify(detail.prompt.sections)}`);
    });
  });

  // -------------------------------------------------------------------------
  // P3: `hash` was `length + first 64 chars` in cleartext and deduped on it
  // -------------------------------------------------------------------------
  it("distinguishes two prompts that only differ after the first 64 characters", () => {
    const prefix = "p".repeat(64);
    const left = JSON.stringify({ content: `${prefix}alpha${"a".repeat(100)}`, sections: {} });
    const right = JSON.stringify({ content: `${prefix}bravo${"b".repeat(100)}`, sections: {} });
    const details = jsonl.parseSessionDetails([
      { type: "message", id: "m1", role: "user", createdAt: iso(T0), blocks: [], meta: { modelSystem: { messageJson: left } } },
      { type: "message", id: "m2", role: "user", createdAt: iso(T0 + 10), blocks: [], meta: { modelSystem: { messageJson: right } } },
    ]);
    assert.equal(details.prompts.length, 2, "two different system prompts must not collapse into one");
    assert.doesNotMatch(String(details.prompts[0].hash), /^\d+:/, "the hash is not a length prefix");
    assert.ok(
      !String(details.prompts[0].hash).includes(prefix),
      "the hash must not leak the first 64 characters in cleartext",
    );
    assert.notEqual(details.prompts[0].hash, details.prompts[1].hash, "equal length is not equality");
  });

  // -------------------------------------------------------------------------
  // P3: attribution required startedAt <= ts <= endedAt with no fallback
  // -------------------------------------------------------------------------
  it("attributes a record just outside a turn window to the nearest turn", async () => {
    await withPi({
      listMessages: async () => ({
        // pi writes the user message a few milliseconds before the turn opens.
        items: [{ id: "m1", role: "user", content: "x", createdAt: iso(T0 - 50) }],
        nextCursor: null,
      }),
    }, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      assert.equal(snapshot.records[0].turnId, "turn-1", "a near miss still belongs to that turn");
    }, {
      usage: { listTurns: async () => ({ turns: [{ turnId: "turn-1", startedAt: T0, endedAt: T0 + 1000, sessionId: "sess-1" }], nextCursor: null }) },
    });
  });

  it("leaves a record far outside every turn unattributed", async () => {
    await withPi({
      listMessages: async () => ({
        items: [{ id: "m1", role: "user", content: "x", createdAt: iso(T0 - 3600000) }],
        nextCursor: null,
      }),
    }, async () => {
      const snapshot = await plugin.onPanelInvoke("traj.snapshot", { sessionId: "sess-1" });
      assert.equal(snapshot.records[0].turnId, null, "an hour away is not the same turn");
    }, {
      usage: { listTurns: async () => ({ turns: [{ turnId: "turn-1", startedAt: T0, endedAt: T0 + 1000, sessionId: "sess-1" }], nextCursor: null }) },
    });
  });

  // -------------------------------------------------------------------------
  // P3: peakConcurrency was O(n^2) (156 ms of 364 ms at 5000 spans)
  // -------------------------------------------------------------------------
  it("computes peak concurrency with a sweep instead of a quadratic scan", () => {
    assert.equal(typeof plugin.peakConcurrency, "function", "peakConcurrency has to be testable on its own");
    const spans = Array.from({ length: 30000 }, (_, index) => ({
      recordId: `r${index}`,
      name: "bash",
      status: "success",
      start: T0 + index,
      end: T0 + index + 60000,
      durationMs: 60000,
      lane: 0,
    }));
    const startedAt = process.hrtime.bigint();
    const peak = plugin.peakConcurrency(spans);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.equal(peak, 30000, "every span overlaps every other span here");
    assert.ok(elapsedMs < 750, `peakConcurrency took ${elapsedMs.toFixed(0)}ms on 30000 spans`);

    // Same answer as the brute-force definition on an arbitrary set.
    const random = [];
    let seed = 12345;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    for (let index = 0; index < 400; index += 1) {
      const start = next() % 1000;
      random.push({ recordId: `x${index}`, name: "read", status: "success", start, end: start + (next() % 200) + 1, durationMs: 1, lane: 0 });
    }
    let brute = 0;
    for (const span of random) {
      let running = 0;
      for (const other of random) {
        if (other.start <= span.start && other.end > span.start) running += 1;
      }
      if (running > brute) brute = running;
    }
    assert.equal(plugin.peakConcurrency(random), brute);
  });
});
