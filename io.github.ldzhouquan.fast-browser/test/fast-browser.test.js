/**
 * Test suite for io.github.ldzhouquan.fast-browser (Jev Browser Use).
 *
 * Covers policy (actionSpace, validateChoice, postJson retry, choose with a
 * stubbed fetch, fieldText with a stubbed host), the RunManager loop's terminal
 * behaviour with a stubbed browser, and the tool surface that the host routes
 * (jev_run / jev_act / storage_import session binding). Pure logic only — no
 * CDP, no network, no host calls.
 *
 * This was a hand-rolled `main()` with a single `process.exit(1)` until 0.5.0:
 * the first failure skipped every assertion after it, and `node --test` reported
 * one passing test for nine groups. It is a real node:test file now, so every
 * group reports on its own.
 */

"use strict";

const assert = require("node:assert");
const path = require("node:path");
const { describe, it } = require("node:test");

const pluginRoot = __dirname + "/..";

// ---------------------------------------------------------------------------
// Helpers: stub globalThis.pi (host API surface used by policy/loop/executor).
// ---------------------------------------------------------------------------

function makePiStub() {
  return {
    browser: {
      navigate: async () => ({}),
      cdp: async ({ method }) => {
        throw new Error(`unexpected cdp call ${method} in pure-logic test`);
      },
    },
    agent: { complete: async (input) => ({ text: "{\"text\":\"Zurich\"}", modelKey: input?.modelKey, usage: {} }) },
    models: { list: async () => [{ key: "test/model", modelId: "model" }] },
    plugin: { getSettings: async () => ({}) },
    net: { fetch: async () => { throw new Error("no net.fetch in pure-logic test"); } },
    bus: { publish: async () => ({}) },
  };
}

function loadModule(name, pi) {
  // Modules read the host-injected `pi` global at call time, so assigning the
  // stub before a plain require is enough — same realm keeps assertions exact.
  globalThis.pi = pi;
  return require(path.join(pluginRoot, name));
}

/** A page info object shaped like snapshot.js returns. */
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

/**
 * CDP stub that answers by expression *shape* rather than by evaluation order.
 *
 * The previous stub matched `expr.trimStart().startsWith("(() => {")`, which is
 * every script in this plugin: one change to the marker expression made the
 * snapshot source answer the freshness check and the whole suite timed out with
 * "run did not finish in time" instead of reporting a mismatch.
 */
function makeCdpStub(options) {
  const settings = options || {};
  const calls = [];
  const stub = async ({ method, params }) => {
    calls.push({ method, params });
    if (method !== "Runtime.evaluate") {
      if (settings.other) return settings.other({ method, params });
      return { result: { value: undefined } };
    }
    const expression = String((params && params.expression) || "");
    // executor.MARKER_EXPR embeds the whole snapshot source (`const state=`), so
    // this test must come first: matching `page_key[6]` alone made the freshness
    // check answer with a page object and the DONE branch re-observe forever.
    if (expression.includes("const state=")) {
      return { result: { value: settings.marker ? settings.marker() : ["m"] } };
    }
    // snapshot.js payload: injects the whole page script.
    if (expression.includes("page_key[6]")) {
      return { result: { value: settings.page ? settings.page() : pageInfo() } };
    }
    // executor.fresh(page, action) compares [pageKey(), guard(node)] — the page
    // key is itself page_info.page_key ([[...]]), so the pair nests once more.
    if (expression.includes("c.pageKey()")) {
      return { result: { value: settings.guard ? settings.guard() : [[["k"]], ["g"]] } };
    }
    // executor.act: geometry/occlusion probe.
    if (expression.includes("elementFromPoint")) {
      return { result: { value: settings.target === undefined ? { x: 10, y: 20 } : settings.target } };
    }
    // dispatchSelectEvents: second phase of a select.
    if (expression.includes("dispatchEvent")) {
      return { result: { value: true } };
    }
    // locator evaluates used by the tools/storage layer.
    if (expression === "location.origin") return { result: { value: settings.origin || "https://example.com" } };
    if (settings.evaluate) return settings.evaluate(expression);
    return { result: { value: undefined } };
  };
  stub.calls = calls;
  return stub;
}

function awaitOrThrow(promise) {
  return Promise.resolve(promise).catch((e) => {
    throw e;
  });
}

/** Poll a run until it leaves starting/running, failing fast instead of hanging. */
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

// ---------------------------------------------------------------------------
// 1. policy
// ---------------------------------------------------------------------------

describe("policy", () => {
  it("builds the action space from snapshot actions", () => {
    const policy = loadModule("lib/policy.js", makePiStub());
    const actions = [
      { id: "e1", node: 1, kind: "click", role: "button", label: "Search", value: "" },
      { id: "e2", node: 2, kind: "fill", role: "combobox", label: "Where to?", value: "" },
      { id: "e3", node: 3, kind: "select", role: "combobox", label: "Travelers → 1 adult", value: "1", current_value: "1 adult" },
      { id: "e4", node: 3, kind: "select", role: "combobox", label: "Travelers → 2 adults", value: "2", current_value: "1 adult" },
      { id: "scroll_down", kind: "scroll", label: "Scroll down", delta: 560 },
      { id: "wait", kind: "wait", label: "Wait for the page to update" },
    ];
    const { elements, targets, controls } = policy.actionSpace(actions);
    assert.strictEqual(elements.length, 3);
    assert.deepStrictEqual(elements[0].operations, ["CLICK"]);
    assert.deepStrictEqual(elements[1].operations, ["TYPE_TEXT"]);
    assert.deepStrictEqual(elements[2].operations, ["SELECT"]);
    assert.deepStrictEqual(Object.keys(targets), ["CLICK", "TYPE_TEXT", "SELECT"]);
    assert.strictEqual(Object.keys(targets.SELECT).length, 2);
    assert.ok("3:1" in targets.SELECT && "3:2" in targets.SELECT);
    assert.deepStrictEqual(Object.keys(controls), ["SCROLL_DOWN", "WAIT"]);
  });

  it("rejects malformed model answers", () => {
    const policy = loadModule("lib/policy.js", makePiStub());
    const ids = ["e1", "e2", "e3"];
    // valid
    policy.validateChoice(
      { choice: "e2", probabilities: { e1: 0.1, e2: 0.8, e3: 0.1 }, confidence: 0.8 },
      ids
    );
    // invalid: choice not in ids
    assert.throws(() => policy.validateChoice({ choice: "e9", probabilities: { e1: 0.1, e2: 0.8, e3: 0.1 }, confidence: 0.8 }, ids));
    // invalid: probabilities don't sum to 1
    assert.throws(() => policy.validateChoice({ choice: "e2", probabilities: { e1: 0.5, e2: 0.5, e3: 0.5 }, confidence: 0.5 }, ids));
    // invalid: chosen not the max
    assert.throws(() => policy.validateChoice({ choice: "e1", probabilities: { e1: 0.1, e2: 0.8, e3: 0.1 }, confidence: 0.8 }, ids));
    // invalid: probability out of range
    assert.throws(() => policy.validateChoice({ choice: "e2", probabilities: { e1: 0.1, e2: 1.5, e3: -0.6 }, confidence: 0.8 }, ids));
  });

  it("retries a transient postJson failure and not a 4xx", async () => {
    const policy = loadModule("lib/policy.js", makePiStub());
    let calls = 0;
    const fetchStub = async () => {
      calls += 1;
      if (calls < 3) return { status: 503, ok: false, text: async () => "slow" };
      return { status: 200, ok: true, json: async () => ({ hello: "world" }) };
    };
    const result = await awaitOrThrow(policy.postJson("https://x.test", "key", {}, { fetch: fetchStub }));
    assert.strictEqual(calls, 3, "retried twice then succeeded");
    assert.strictEqual(result.hello, "world");
    let c2 = 0;
    const fetch400 = async () => {
      c2 += 1;
      return { status: 400, ok: false, text: async () => "bad" };
    };
    await assert.rejects(() => policy.postJson("https://x.test", "key", {}, { fetch: fetch400 }));
    assert.strictEqual(c2, 1, "no retry on 400");
  });

  it("choose resolves a decision and rejects an unnormalised one", async () => {
    const policy = loadModule("lib/policy.js", makePiStub());
    const page = {
      url: "https://example.com",
      title: "Flights",
      text: "Search flights",
      actions: [
        { id: "e1", node: 1, kind: "click", role: "button", label: "Search", value: "" },
        { id: "e2", node: 2, kind: "fill", role: "combobox", label: "Where to?", value: "" },
      ],
    };
    const settings = { typesafeKey: "k", typesafeModel: "jev-latest", maxSteps: 60 };
    // valid response: CLICK on e1
    const fetchStub = async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        model: "jev-latest",
        usage: {},
        answers: {
          operation: { choice: "CLICK", probabilities: { CLICK: 0.6, TYPE_TEXT: 0.4, DONE: 0.0, BLOCKED: 0.0 }, confidence: 0.6 },
          click_target: { choice: "1", probabilities: { "1": 1.0 }, confidence: 1.0 },
        },
      }),
    });
    const decision = await policy.choose(page, "Search flights", [], settings, fetchStub);
    assert.strictEqual(decision.operation, "CLICK");
    assert.strictEqual(decision.target, "1");
    assert.strictEqual(decision.choice, "e1");
    assert.ok(decision.latency_ms >= 0);

    // invalid response: probabilities don't cover all ids → throws
    const badFetch = async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        model: "jev-latest",
        usage: {},
        answers: {
          operation: { choice: "CLICK", probabilities: { CLICK: 0.6, TYPE_TEXT: 0.4, DONE: 0.0, BLOCKED: 0.0 }, confidence: 0.6 },
          click_target: { choice: "1", probabilities: { "1": 0.9 }, confidence: 0.9 },
        },
      }),
    });
    await assert.rejects(() => policy.choose(page, "Search flights", [], settings, badFetch));

    // missing key → clear error before any fetch
    await assert.rejects(
      () => policy.choose(page, "goal", [], { typesafeKey: "", typesafeModel: "jev-latest", maxSteps: 60 }, fetchStub),
      /typesafeKey/
    );
  });

  it("fieldText picks a model and returns generated text", async () => {
    const pi = makePiStub();
    // models.list exposes a fast cheap model and a slow expensive one.
    pi.models.list = async () => [
      { key: "anthropic/claude-sonnet-4-6", modelId: "claude-sonnet-4-6", providerName: "Anthropic" },
      { key: "deepseek/deepseek-chat", modelId: "deepseek-chat", providerName: "DeepSeek" },
    ];
    const policy = loadModule("lib/policy.js", pi);
    // pickTextModel prefers the cheap/fast one.
    const pick = policy.pickTextModel([
      { key: "anthropic/claude-sonnet-4-6" },
      { key: "deepseek/deepseek-chat" },
    ]);
    assert.strictEqual(pick.key, "deepseek/deepseek-chat", "prefers cheap/fast model");
    // But the host's default model wins when present (account-restricted APIs).
    const pickDefault = policy.pickTextModel([
      { key: "anthropic/claude-sonnet-4-6", isDefault: true },
      { key: "deepseek/deepseek-chat" },
    ]);
    assert.strictEqual(pickDefault.key, "anthropic/claude-sonnet-4-6", "prefers isDefault model");
    const ctx = { goal: "fly to Zurich", field: { label: "Where to?", role: "combobox", value: "" }, page: { title: "Flights", text: "" }, recent_actions: [] };
    const gen = await policy.fieldText(ctx);
    assert.strictEqual(gen.value, "Zurich");
    assert.strictEqual(gen.helper.model, "deepseek/deepseek-chat", "reports the picked model");
  });
});

// ---------------------------------------------------------------------------
// 2. RunManager loop — terminal behavior with a stubbed browser
// ---------------------------------------------------------------------------

describe("RunManager", () => {
  it("runs to DONE with a stubbed browser", async () => {
    const pi = makePiStub();
    pi.browser.cdp = makeCdpStub();
    const { RunManager } = loadModule("lib/loop.js", pi);
    const manager = new RunManager();
    const events = [];
    manager._onEvent = (event) => events.push(event);

    // choose() uses pi.net.fetch (host contract { status, bodyText }) when no
    // fetchImpl is injected — return a DONE decision.
    pi.net.fetch = async () => ({
      status: 200,
      bodyText: JSON.stringify({
        model: "jev-latest",
        usage: {},
        answers: {
          operation: { choice: "DONE", probabilities: { CLICK: 0.0, DONE: 1.0, BLOCKED: 0.0 }, confidence: 1.0 },
        },
      }),
    });

    const run = manager.createRun({
      url: "https://example.com",
      goal: "Search",
      settings: { typesafeKey: "k", typesafeModel: "jev-latest", maxSteps: 60 },
      maxSteps: 60,
    });
    manager.startWorker();
    manager.enqueue(run);
    const status = await waitForRun(manager, run.runId);
    manager.stopWorker();
    assert.strictEqual(status.status, "done", `expected done, got ${status.status} (${status.error})`);
    assert.ok(events.includes("done"), "the done event is emitted for the bus");
  });

  it("counts a skipped fill as one step and continues to DONE", async () => {
    const pi = makePiStub();
    const page = pageInfo({
      title: "Form",
      actions: [{ id: "e1", node: 1, kind: "fill", role: "combobox", label: "Where to?", value: "" }],
    });
    pi.browser.cdp = makeCdpStub({ page: () => page });
    // net.fetch returns TYPE_TEXT decision on first call, then DONE.
    let netCalls = 0;
    pi.net.fetch = async () => {
      netCalls += 1;
      const body = netCalls === 1
        ? { answers: { operation: { choice: "TYPE_TEXT", probabilities: { TYPE_TEXT: 1.0, DONE: 0.0, BLOCKED: 0.0 }, confidence: 1.0 }, type_text_target: { choice: "1", probabilities: { "1": 1.0 }, confidence: 1.0 } } }
        : { answers: { operation: { choice: "DONE", probabilities: { TYPE_TEXT: 0.0, DONE: 1.0, BLOCKED: 0.0 }, confidence: 1.0 } } };
      return { status: 200, bodyText: JSON.stringify({ model: "jev-latest", usage: {}, ...body }) };
    };
    // agent.complete always yields no text (the value is missing).
    pi.agent.complete = async (input) => ({ text: "{\"text\": null}", modelKey: input?.modelKey, usage: {} });
    pi.models.list = async () => [{ key: "test/model", modelId: "model" }];

    const { RunManager } = loadModule("lib/loop.js", pi);
    const manager = new RunManager();
    const run = manager.createRun({
      url: "https://example.com",
      goal: "Fill it",
      settings: { typesafeKey: "k", typesafeModel: "jev-latest", maxSteps: 10 },
      maxSteps: 10,
    });
    manager.startWorker();
    manager.enqueue(run);
    const status = await waitForRun(manager, run.runId);
    manager.stopWorker();
    assert.strictEqual(status.status, "done", `expected done, got ${status.status} (${status.error})`);
    assert.strictEqual(status.stepCount, 1, "one skipped fill step counted");
    assert.strictEqual(netCalls, 2, "TYPE_TEXT then DONE");
  });
});

// ---------------------------------------------------------------------------
// 3. Tool surface
// ---------------------------------------------------------------------------

describe("tools", () => {
  /** Load main.js with the given pi stub and collect the registered tools. */
  async function loadPlugin(pi) {
    const tools = {};
    pi.agent = pi.agent || {};
    pi.agent.registerTool = async (definition) => { tools[definition.name] = definition; };
    pi.agent.unregisterTool = async (name) => { delete tools[name]; };
    pi.services = { register: async () => {}, unregister: async () => {} };
    const plugin = loadModule("main.js", pi);
    await plugin.onLoad();
    return { plugin, tools };
  }

  it("re-applies the armed storage state during observation", async () => {
    const pi = makePiStub();
    let imported = false;
    pi.browser.cdp = makeCdpStub({
      other: ({ method }) => {
        if (method === "Network.setCookie") return { success: true };
        throw new Error(`unexpected ${method} in storage test`);
      },
      page: () => ({ url: "https://example.com/cart", title: "Cart", w: 800, h: 600, actions: [] }),
      evaluate: (expression) => {
        if (expression.includes("createObjectStore")) {
          imported = true;
          return { result: { value: { localStorage: 1, sessionStorage: 0, indexedDB: 0, notes: [] } } };
        }
        throw new Error(`unexpected evaluate in storage test: ${expression.slice(0, 40)}`);
      },
    });
    const { plugin, tools } = await loadPlugin(pi);
    try {
      // A plain import disarms whatever an earlier one armed (by design), so it
      // runs first here; the armed state must survive this one.
      const plain = await tools.storage_import.execute({ state: { origin: "https://example.com", localStorage: [["b", "c"]] } });
      assert.strictEqual(plain.ok, true);
      const armed = await tools.storage_import.execute({
        state: { origin: "https://example.com", localStorage: [["a", "b"]] },
        keep: true,
      });
      assert.strictEqual(armed.reapply.armed, true, "the state is armed after a verified complete import");
      const observed = await tools.jev_observe.execute({});
      // Reading info.url before observe() resolved threw, the catch swallowed it,
      // and the armed state was never applied during observation.
      assert.ok(observed.storageSync && observed.storageSync.reapplied === true, "observation applies the armed state");
      assert.strictEqual(imported, true, "the import page script ran");
    } finally {
      await plugin.onUnload();
    }
  });

  it("identifies the page through the allowlist, never through Target.*", async () => {
    const pi = makePiStub();
    let imported = false;
    const cdp = makeCdpStub({
      other: ({ method }) => {
        if (method === "Network.setCookie") return { success: true };
        throw new Error(`unexpected ${method} in storage test`);
      },
      page: () => ({ url: "https://example.com/cart", title: "Cart", w: 800, h: 600, actions: [] }),
      evaluate: (expression) => {
        if (expression.includes("createObjectStore")) {
          imported = true;
          return { result: { value: { localStorage: 1, sessionStorage: 0, indexedDB: 0, notes: [] } } };
        }
        throw new Error(`unexpected evaluate in storage test: ${expression.slice(0, 40)}`);
      },
    });
    pi.browser.cdp = cdp;
    const { plugin, tools } = await loadPlugin(pi);
    try {
      const state = { origin: "https://example.com", localStorage: [["a", "b"]] };
      const first = await tools.storage_import.execute({ state, clear: true });
      assert.strictEqual(first.pending, true, `the destructive clear is gated, not refused (${first.error || ""})`);
      assert.strictEqual(first.confirmed, false);
      const second = await tools.storage_import.execute({ state, clear: true });
      assert.strictEqual(second.ok, true, `the identical second call performs the clear (${second.error || ""})`);
      assert.strictEqual(second.confirmed, true);
      assert.strictEqual(imported, true, "the page write ran");
      // The app allowlist carries no Target.* method, so any Target call here
      // would have thrown PERMISSION_DENIED on the real host.
      const targetCalls = cdp.calls.filter((call) => String(call.method).startsWith("Target."));
      assert.deepStrictEqual(targetCalls, [], "no Target.* CDP method is used");
    } finally {
      await plugin.onUnload();
    }
  });

  it("returns the observation key from jev_observe and requires it in jev_act", async () => {
    const pi = makePiStub();
    pi.browser.cdp = makeCdpStub();
    const { plugin, tools } = await loadPlugin(pi);
    try {
      const observed = await tools.jev_observe.execute({});
      assert.strictEqual(typeof observed.pageKey, "string", "jev_observe returns the freshness key");
      assert.ok(observed.pageKey.length >= 8);

      // Without the key the index cannot be tied to what the model saw.
      await assert.rejects(
        () => tools.jev_act.execute({ target: "1" }),
        /pageKey/,
        "jev_act refuses a call that carries no observation key"
      );
      // A key from an older observation is refused instead of acting on a
      // re-resolved index in the same breath.
      const stale = await tools.jev_act.execute({ target: "1", pageKey: "0000000000000000" });
      assert.strictEqual(stale.ok, false);
      assert.match(String(stale.error), /observe/i);

      const acted = await tools.jev_act.execute({ target: "1", pageKey: observed.pageKey });
      assert.strictEqual(acted.ok, true, `act with the matching key executes (${acted.error || ""})`);
      assert.strictEqual(acted.executed, "e1");
    } finally {
      await plugin.onUnload();
    }
  });

  it("primes jev_run inside the tool call and refuses when no page is started", async () => {
    const pi = makePiStub();
    pi.plugin.getSettings = async () => ({ typesafeKey: "k", typesafeModel: "jev-latest", maxSteps: 5 });
    const cdp = makeCdpStub();
    pi.browser.cdp = cdp;
    pi.net.fetch = async () => ({
      status: 200,
      bodyText: JSON.stringify({ model: "jev-latest", usage: {}, answers: { operation: { choice: "DONE", probabilities: { DONE: 1.0 }, confidence: 1.0 } } }),
    });
    const navigations = [];
    pi.browser.navigate = async (args) => {
      navigations.push(args && args.url);
      return {};
    };
    const { plugin, tools } = await loadPlugin(pi);
    try {
      const started = await tools.jev_run.execute({ url: "https://example.com/inbox", goal: "find the invoice" });
      assert.strictEqual(started.ok, true, `jev_run starts (${started.error || ""})`);
      assert.ok(started.runId);
      // The navigate and the first observation happen while the tool invocation
      // is still in flight — that is the only context the host binds a browser
      // session to.
      assert.deepStrictEqual(navigations, ["https://example.com/inbox"], "navigate ran inside the tool call");
      assert.ok(cdp.calls.some((call) => String(call.params?.expression || "").includes("page_key[6]")),
        "the first observation ran inside the tool call");
      assert.ok(started.firstObservation && started.firstObservation.elementTable, "the first observation is returned");
      // Release the browser: a queued run holds the "one run at a time" lock, and
      // a run canceled while queued must not be started.
      const canceled = await tools.jev_cancel.execute({ runId: started.runId });
      assert.strictEqual(canceled.canceled, true, "a queued run is canceled");
      assert.strictEqual(canceled.status, "canceled");
      // Canceling it again reports a terminal run, not a fresh cancellation.
      const again = await tools.jev_cancel.execute({ runId: started.runId });
      assert.strictEqual(again.canceled, false);
      assert.strictEqual(again.reason, "terminal");

      // The same page is not started (the host answers UNAVAILABLE): refuse with
      // an instruction instead of a raw host error.
      pi.browser.navigate = async () => {
        throw new Error("UNAVAILABLE: browser guest is not available");
      };
      const refused = await tools.jev_run.execute({ url: "https://example.com/next", goal: "again" });
      assert.strictEqual(refused.ok, false);
      assert.match(String(refused.error), /work-panel Browser/i);
      assert.match(String(refused.error), /Open|open/);
      assert.strictEqual(refused.runId, undefined, "no run is created when the browser is not available");
      // The failed pre-flight must not leave a phantom active run behind: the
      // next call reaches navigate again instead of "A run is already active".
      const after = await tools.jev_run.execute({ url: "https://example.com/third", goal: "third" });
      assert.match(String(after.error), /work-panel Browser/i, "a later run is still accepted (the lock is free)");
    } finally {
      await plugin.onUnload();
    }
  });
});
