/**
 * RunManager tests â€” the parts of the loop that used to be unbounded or silent:
 * the step budget on re-observe, maxSteps clamping, cancel semantics, the
 * prepare() contract the host's session binding forces, and unload.
 */

"use strict";

const assert = require("node:assert");
const path = require("node:path");
const { describe, it } = require("node:test");

const pluginRoot = __dirname + "/..";

function pageInfo(overrides) {
  return {
    url: "https://example.com",
    title: "Flights",
    text: "",
    w: 1200,
    h: 800,
    scroll: { y: 0, height: 800 },
    actions: [{ id: "e1", node: 1, kind: "click", role: "button", label: "Search", value: "" }],
    marker: ["m"],
    page_key: [["k"]],
    guards: { "1": ["g"] },
    omitted_actions: 0,
    ...overrides,
  };
}

function makePi(options) {
  const settings = options || {};
  const calls = [];
  const pi = {
    browser: {
      navigate: async (args) => {
        calls.push({ method: "navigate", args });
        if (settings.navigateThrows) throw new Error(settings.navigateThrows);
        return {};
      },
      cdp: async ({ method, params }) => {
        calls.push({ method, params });
        if (settings.cdpThrows) throw new Error(settings.cdpThrows);
        const expression = String((params && params.expression) || "");
        if (expression.includes("const state=")) {
          // A page that changes on every read: `fresh()` is never true.
          return { result: { value: settings.marker ? settings.marker() : ["m"] } };
        }
        if (expression.includes("page_key[6]")) {
          return { result: { value: settings.page ? settings.page() : pageInfo() } };
        }
        return { result: { value: undefined } };
      },
    },
    net: {
      fetch: async () => {
        if (settings.decisions) return settings.decisions();
        return {
          status: 200,
          bodyText: JSON.stringify({
            model: "jev-latest",
            usage: {},
            answers: { operation: { choice: "DONE", probabilities: { CLICK: 0.0, DONE: 1.0, BLOCKED: 0.0 }, confidence: 1.0 } },
          }),
        };
      },
    },
    plugin: { getSettings: async () => ({}) },
    models: { list: async () => [{ key: "test/model", modelId: "model" }] },
    agent: { complete: async () => ({ text: "{\"text\":\"Zurich\"}", usage: {} }) },
    bus: { publish: async () => ({}) },
  };
  pi.calls = calls;
  return pi;
}

async function waitForRun(manager, runId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = manager.status(runId);
    assert.ok(status, `run ${runId} disappeared`);
    if (!["starting", "running"].includes(status.status)) return status;
    if (Date.now() > deadline) throw new Error(`run did not finish in time (last status ${status.status})`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function loadManager(pi) {
  globalThis.pi = pi;
  const { RunManager } = require(path.join(pluginRoot, "lib/loop.js"));
  return new RunManager();
}

const SETTINGS = { typesafeKey: "k", typesafeModel: "jev-latest", maxSteps: 60 };

describe("RunManager step budget", () => {
  it("clamps maxSteps into 1..500", () => {
    const manager = loadManager(makePi());
    const make = (maxSteps, settings) =>
      manager.createRun({ url: "https://example.com", goal: "g", settings: settings || SETTINGS, maxSteps }).maxSteps;
    assert.strictEqual(make(-5), 1, "a negative budget is not a budget");
    assert.strictEqual(make(0), 60, "0 falls back to the setting");
    assert.strictEqual(make(1e9), 500, "an enormous budget is capped");
    assert.strictEqual(make(undefined, { maxSteps: 1e9 }), 500, "the setting is clamped too");
    assert.strictEqual(make(12), 12);
  });

  it("charges a step for every re-observe instead of spinning free", async () => {
    let reads = 0;
    const pi = makePi({ marker: () => [`m${(reads += 1)}`] });
    let decisions = 0;
    pi.net.fetch = async () => {
      decisions += 1;
      return {
        status: 200,
        bodyText: JSON.stringify({
          model: "jev-latest",
          usage: {},
          answers: { operation: { choice: "DONE", probabilities: { CLICK: 0.0, DONE: 1.0, BLOCKED: 0.0 }, confidence: 1.0 } },
        }),
      };
    };
    const manager = loadManager(pi);
    const run = manager.createRun({ url: "https://example.com", goal: "g", settings: SETTINGS, maxSteps: 3 });
    manager.startWorker();
    manager.enqueue(run);
    const status = await waitForRun(manager, run.runId);
    manager.stopWorker();
    // A page that never stops changing used to re-observe forever with stepCount
    // frozen at 0: unbounded TypeSafe calls that only jev_cancel could end.
    assert.strictEqual(status.status, "blocked", `expected blocked, got ${status.status} (${status.error})`);
    assert.strictEqual(status.stepCount, 3, "every re-observe is charged");
    assert.match(String(status.error), /step budget/);
    assert.ok(decisions <= 4, `bounded number of model calls (saw ${decisions})`);
  });
});

describe("RunManager cancel", () => {
  it("does not report a finished run as canceled", () => {
    const pi = makePi();
    const manager = loadManager(pi);
    const run = manager.createRun({ url: "https://example.com", goal: "g", settings: SETTINGS });
    run.status = "done";
    run.finishedAt = Date.now();
    const result = manager.cancel(run.runId);
    assert.deepStrictEqual(result, { canceled: false, reason: "terminal", status: "done" });
    assert.strictEqual(manager.status(run.runId).status, "done", "the status is untouched");

    const unknown = manager.cancel("run-nope");
    assert.strictEqual(unknown.canceled, false);
    assert.strictEqual(unknown.reason, "unknown");
  });

  it("moves the status at cancel time", () => {
    const pi = makePi();
    const manager = loadManager(pi);
    const run = manager.createRun({ url: "https://example.com", goal: "g", settings: SETTINGS });
    const result = manager.cancel(run.runId);
    assert.strictEqual(result.canceled, true);
    assert.strictEqual(result.reason, "queued");
    assert.strictEqual(manager.status(run.runId).status, "canceled", "jev_wait sees canceled immediately");
  });

  it("never navigates for a run canceled while queued", async () => {
    const pi = makePi();
    const manager = loadManager(pi);
    const run = manager.createRun({ url: "https://example.com", goal: "g", settings: SETTINGS });
    manager.enqueue(run);
    manager.cancel(run.runId);
    manager.startWorker();
    await new Promise((resolve) => setTimeout(resolve, 300));
    manager.stopWorker();
    assert.deepStrictEqual(
      pi.calls.filter((call) => call.method === "navigate"),
      [],
      "a canceled queued run must not drive the shared browser"
    );
    const status = manager.status(run.runId);
    assert.strictEqual(status.status, "canceled");
    assert.strictEqual(status.stepCount, 0);
  });

  it("cancels the in-flight run on shutdown (unload path)", async () => {
    const pi = makePi({ marker: () => [`m${Math.random()}`] });
    const manager = loadManager(pi);
    const run = manager.createRun({ url: "https://example.com", goal: "g", settings: SETTINGS, maxSteps: 500 });
    manager.startWorker();
    manager.enqueue(run);
    // Let it start, then unload.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const result = await manager.shutdown({ timeoutMs: 2000 });
    const status = manager.status(run.runId);
    assert.ok(result.canceled, "shutdown reports the cancellation");
    assert.ok(["canceled", "blocked", "error", "done"].includes(status.status), `terminal, saw ${status.status}`);
    assert.strictEqual(manager.hasActiveRun(), false, "no run is left active after unload");
  });
});

describe("RunManager.prepare", () => {
  it("navigates and observes once, and keeps the snapshot for the loop", async () => {
    const pi = makePi();
    const manager = loadManager(pi);
    const run = manager.createRun({ url: "https://example.com/inbox", goal: "g", settings: SETTINGS });
    const prepared = await manager.prepare(run);
    assert.strictEqual(prepared.page.url, "https://example.com");
    assert.strictEqual(
      pi.calls.filter((call) => call.method === "navigate").length,
      1,
      "one tagged navigate"
    );
    assert.ok(run.latest && run.latest.elementTable, "the first observation is stored on the run");
    assert.strictEqual(manager.status(run.runId).latestPageKey.length, 32);
  });

  it("throws an actionable error when the browser is not available", async () => {
    const pi = makePi({ navigateThrows: "UNAVAILABLE: browser guest is not available" });
    const manager = loadManager(pi);
    const run = manager.createRun({ url: "https://example.com", goal: "g", settings: SETTINGS });
    await assert.rejects(
      () => manager.prepare(run),
      (error) => {
        assert.match(error.message, /work-panel Browser/i);
        assert.match(error.message, /Open/);
        assert.strictEqual(error.browserUnavailable, true);
        return true;
      }
    );
    // The failed pre-flight must not keep the "one run at a time" lock.
    manager.abandon(run, "no browser");
    assert.strictEqual(manager.hasActiveRun(), false);
  });
});

