/**
 * Executor tests — the freshness contract and the two-phase select.
 *
 * This file exists because lib/executor.js had no tests at all. That is how
 * `crypto.createHash` without `require("node:crypto")` shipped: `observe()`
 * threw on the first call, the loop's navigate-wait swallowed it, and the only
 * symptom was the single hand-rolled harness timing out.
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
    text: "Search flights",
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

/** Load executor.js against a CDP stub keyed by expression shape. */
function loadExecutor(handlers) {
  const calls = [];
  globalThis.pi = {
    browser: {
      navigate: async () => ({}),
      cdp: async ({ method, params }) => {
        calls.push({ method, params });
        const expression = String((params && params.expression) || "");
        return handlers(expression, method);
      },
    },
    net: { fetch: async () => { throw new Error("no net.fetch in executor test"); } },
    plugin: { getSettings: async () => ({}) },
    models: { list: async () => [] },
    agent: { complete: async () => ({ text: "{\"text\":null}" }) },
    bus: { publish: async () => ({}) },
  };
  const executor = require(path.join(pluginRoot, "lib/executor.js"));
  return { executor, calls };
}

const isSnapshot = (expression) => expression.includes("page_key[6]");
const isMarker = (expression) => expression.includes("const state=");
const isGuard = (expression) => expression.includes("c.pageKey()");
const isTargetProbe = (expression) => expression.includes("elementFromPoint");
const isDispatch = (expression) => expression.includes("dispatchEvent");

describe("executor.observe", () => {
  it("returns the page info with a stable fingerprint", async () => {
    const { executor } = loadExecutor((expression) => {
      if (isSnapshot(expression)) return { result: { value: pageInfo() } };
      throw new Error(`unexpected evaluate: ${expression.slice(0, 40)}`);
    });
    const first = await executor.observe();
    assert.strictEqual(first.url, "https://example.com");
    assert.strictEqual(first.fingerprint.length, 64, "fingerprint is a sha256 hex digest");
    const second = await executor.observe();
    assert.strictEqual(second.fingerprint, first.fingerprint, "same page → same fingerprint");
    assert.notStrictEqual(
      executor.fingerprint(pageInfo({ text: "other" })),
      first.fingerprint,
      "different text → different fingerprint"
    );
  });

  it("keys an observation by its document state", async () => {
    const { executor } = loadExecutor(() => ({ result: { value: pageInfo() } }));
    const base = pageInfo();
    const key = executor.observationKey(base);
    assert.strictEqual(key.length, 32);
    assert.strictEqual(executor.observationKey(base), key, "the same observation keeps its key");
    assert.notStrictEqual(executor.observationKey(pageInfo({ page_key: [["k2"]] })), key);
    assert.notStrictEqual(executor.observationKey(pageInfo({ marker: ["m2"] })), key);
  });
});

describe("executor.act", () => {
  it("refuses an action whose node guard moved on", async () => {
    const { executor } = loadExecutor((expression) => {
      if (isSnapshot(expression)) return { result: { value: pageInfo() } };
      if (isGuard(expression)) return { result: { value: [[["k"]], ["g-new"]] } };
      throw new Error(`unexpected evaluate: ${expression.slice(0, 40)}`);
    });
    const page = await executor.observe();
    const action = { id: "e1", node: 1, kind: "click", label: "Search" };
    await assert.rejects(() => executor.act(action, page, null), executor.StalePageError);
  });

  it("throws StalePageError when the target is covered", async () => {
    const { executor } = loadExecutor((expression) => {
      if (isSnapshot(expression)) return { result: { value: pageInfo() } };
      if (isGuard(expression)) return { result: { value: [[["k"]], ["g"]] } };
      if (isTargetProbe(expression)) return { result: { value: null } }; // covered/disabled
      throw new Error(`unexpected evaluate: ${expression.slice(0, 40)}`);
    });
    const page = await executor.observe();
    const action = { id: "e1", node: 1, kind: "click", label: "Search" };
    await assert.rejects(() => executor.act(action, page, null), executor.StalePageError);
  });

  it("writes a select value in one evaluate and dispatches events in a second", async () => {
    const { executor, calls } = loadExecutor((expression) => {
      if (isSnapshot(expression)) return { result: { value: pageInfo() } };
      if (isGuard(expression)) return { result: { value: [[["k"]], ["g"]] } };
      if (isTargetProbe(expression)) return { result: { value: { x: 12, y: 34 } } };
      if (isDispatch(expression)) return { result: { value: true } };
      throw new Error(`unexpected evaluate: ${expression.slice(0, 40)}`);
    });
    const page = await executor.observe();
    const action = { id: "e3", node: 1, kind: "select", label: "Travelers → 2 adults", value: "2" };
    const result = await executor.act(action, page, null);
    assert.deepStrictEqual(result, { executed: "e3" });
    const write = calls.find((call) => String(call.params.expression).includes("e.value = action.value"));
    assert.ok(write, "the value write happened");
    assert.ok(
      !String(write.params.expression).includes("dispatchEvent"),
      "the write evaluate does not dispatch events: a throwing page handler must not undo it"
    );
    const dispatch = calls.find((call) => isDispatch(String(call.params.expression)));
    assert.ok(dispatch, "the events are dispatched in their own evaluate");
    assert.ok(
      calls.indexOf(dispatch) > calls.indexOf(write),
      "the value is set before the events fire"
    );
  });

  it("keeps the select when a page handler throws during the dispatch", async () => {
    const { executor } = loadExecutor((expression) => {
      if (isSnapshot(expression)) return { result: { value: pageInfo() } };
      if (isGuard(expression)) return { result: { value: [[["k"]], ["g"]] } };
      if (isTargetProbe(expression)) return { result: { value: { x: 12, y: 34 } } };
      if (isDispatch(expression)) {
        return { exceptionDetails: { text: "Uncaught", exception: { description: "Error: handler threw" } } };
      }
      throw new Error(`unexpected evaluate: ${expression.slice(0, 40)}`);
    });
    const page = await executor.observe();
    const action = { id: "e3", node: 1, kind: "select", label: "Travelers → 2 adults", value: "2" };
    // The DOM is already mutated at this point; a fatal error would lose the
    // action with no retry, so the dispatch failure is swallowed.
    assert.deepStrictEqual(await executor.act(action, page, null), { executed: "e3" });
  });

  it("reports an unconfirmed select instead of pretending it happened", async () => {
    const { executor } = loadExecutor((expression) => {
      if (isSnapshot(expression)) return { result: { value: pageInfo() } };
      if (isGuard(expression)) return { result: { value: [[["k"]], ["g"]] } };
      if (isTargetProbe(expression)) return { result: { value: null } };
      throw new Error(`unexpected evaluate: ${expression.slice(0, 40)}`);
    });
    const page = await executor.observe();
    const action = { id: "e3", node: 1, kind: "select", label: "Travelers → 2 adults", value: "2" };
    await assert.rejects(() => executor.act(action, page, null), /not confirmed|Dropdown execution/);
  });

  it("refuses a page that cannot be observed at all", async () => {
    const { executor } = loadExecutor(() => ({ result: { value: null } }));
    await assert.rejects(() => executor.observe(), executor.StalePageError);
  });
});
