"use strict";

/**
 * Panel smoke tests, driven through a dependency-free DOM stub.
 *
 * A panel window is a DOM page and the host does not run one in a test process,
 * so `renderer/panel.js` is loaded unchanged into a `node:vm` sandbox whose
 * `document` is a recording tree: every `getElementById` hands back a node
 * remembered under its id (so two lookups see the same node, as in a real
 * document), and every created node is registered, which is what lets a test
 * say "that poll rebuilt no chart".
 *
 * The behaviours pinned here are the ones the review named:
 *
 *   1. The panel reads its own small channel (`usage.stamp`) instead of the
 *      whole settings blob, and fetches the cube only when the revision moved.
 *   2. A scan-state change repaints the status line, not the ~2 900 chart nodes.
 *   3. A host without the plugin channel still works: the settings blob is the
 *      fallback, not a permanent error state.
 *   4. "all history" is only printed when the walk really reached the end.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const PANEL = fs.readFileSync(path.join(__dirname, "..", "renderer", "panel.js"), "utf8");
const AGGREGATE = fs.readFileSync(path.join(__dirname, "..", "lib", "aggregate.js"), "utf8");

/* ------------------------------------------------------------------ DOM stub */

function createDom() {
  const registry = [];
  const byId = new Map();
  let created = 0;
  let svgCreated = 0;

  function node(tag) {
    const element = {
      tagName: String(tag || "div").toUpperCase(),
      children: [],
      dataset: {},
      style: {},
      attrs: {},
      listeners: {},
      className: "",
      textContent: "",
      title: "",
      hidden: false,
      type: "",
      parent: null,
      appendChild(child) {
        child.parent = element;
        element.children.push(child);
        return child;
      },
      removeChild(child) {
        const index = element.children.indexOf(child);
        if (index >= 0) element.children.splice(index, 1);
        child.parent = null;
        return child;
      },
      setAttribute(name, value) {
        element.attrs[name] = String(value);
      },
      getAttribute(name) {
        return Object.hasOwn(element.attrs, name) ? element.attrs[name] : null;
      },
      removeAttribute(name) {
        delete element.attrs[name];
      },
      addEventListener(type, handler) {
        (element.listeners[type] = element.listeners[type] || []).push(handler);
      },
      removeEventListener() {},
      fire(type, event) {
        for (const handler of element.listeners[type] || []) handler(event || { target: element });
      },
      click() {
        element.fire("click");
      },
      focus() {},
      closest() {
        return null;
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains: () => false,
      },
    };
    Object.defineProperty(element, "firstChild", { get: () => element.children[0] || null });
    registry.push(element);
    return element;
  }

  const documentElement = node("html");
  const document = {
    hidden: false,
    title: "",
    documentElement,
    body: node("body"),
    listeners: {},
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, node("div"));
      return byId.get(id);
    },
    createElement(tag) {
      created += 1;
      return node(tag);
    },
    createElementNS(namespace, tag) {
      created += 1;
      svgCreated += 1;
      const element = node(tag);
      element.namespace = namespace;
      return element;
    },
    addEventListener(type, handler) {
      (document.listeners[type] = document.listeners[type] || []).push(handler);
    },
    removeEventListener() {},
  };

  return {
    document,
    created: () => created,
    svgCreated: () => svgCreated,
  };
}

/* ------------------------------------------------------------ panel sandbox */

/** A published cube, shaped exactly like the plugin's `aggregateCube` output. */
function makeCube(overrides = {}) {
  const agg = require("../lib/aggregate.js");
  const now = Date.now();
  const turns = [];
  for (let index = 0; index < 40; index += 1) {
    turns.push({
      turnId: `t-${index}`,
      sessionId: `session-${index % 5}`,
      modelId: index % 3 === 0 ? "claude-sonnet" : "gpt-5",
      endedAt: now - index * 3_600_000,
      inputTokens: 100 + index,
      outputTokens: 20,
    });
  }
  const cube = agg.aggregateCube(turns, now);
  cube.scan = {
    reason: "test",
    windowsWalked: 2,
    turnsScanned: turns.length,
    durationMs: 5,
    complete: true,
    truncated: false,
    truncation: null,
    coverageFrom: now - 40 * 3_600_000,
  };
  return { ...cube, ...overrides };
}

async function loadPanel(options = {}) {
  const dom = createDom();
  const calls = [];
  const storage = new Map();
  let cube = options.cube === undefined ? makeCube() : options.cube;
  let revision = options.revision === undefined ? 1 : options.revision;
  let scanState = options.scanState === undefined ? { status: "ready" } : options.scanState;
  const mode = options.mode || "stamp";

  const bridge = {
    async invoke(channel) {
      calls.push(channel);
      if (channel === "usage.stamp") {
        if (mode !== "stamp") throw new Error("host does not route plugin channels");
        return { ok: true, revision, scanState };
      }
      if (channel === "usage.cube") {
        if (mode !== "stamp") throw new Error("host does not route plugin channels");
        return { ok: true, revision, cube };
      }
      if (channel === "plugin.getSettings") {
        if (mode === "broken") throw new Error("plugin settings unavailable");
        return { cubeStamp: { revision }, scanState, usageCube: cube };
      }
      throw new Error(`unexpected channel ${channel}`);
    },
    on() {
      return () => {};
    },
  };

  const sandbox = {
    document: dom.document,
    navigator: { language: "en-US" },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    pluginBridge: bridge,
    __appearance: {
      init() {},
      onAppearanceChange() {},
      current: () => ({ base: "light", locale: "en-US" }),
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  vm.runInContext(AGGREGATE, sandbox, { filename: "lib/aggregate.js" });
  if (!sandbox.UsageDashboardAggregate) sandbox.UsageDashboardAggregate = require("../lib/aggregate.js");
  vm.runInContext(PANEL, sandbox, { filename: "renderer/panel.js" });
  await flush();

  const api = sandbox.__usageDashboard;
  assert.ok(api && api.state, "the panel exposes its state for the harness");

  return {
    api,
    calls,
    dom,
    /** Move the publication on: the next poll must fetch the cube again. */
    publish(next) {
      revision += 1;
      cube = next === undefined ? makeCube() : next;
    },
    /** Change only the scan state: the cube revision stays put. */
    setScanState(next) {
      scanState = next;
    },
    count(channel) {
      return calls.filter((entry) => entry === channel).length;
    },
  };
}

/** Let every pending microtask and one macrotask turn settle. */
async function flush() {
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

/* --------------------------------------------------------------------- tests */

test("the panel renders the cube it is given", async () => {
  const panel = await loadPanel();
  assert.equal(panel.api.state.status, "ok", "the first read must not fail");
  assert.ok(panel.api.state.cube, "a cube reached the panel");

  const total = panel.dom.document.getElementById("cardTotal").textContent;
  assert.match(total, /^\d+(\.\d+)?[KMB]?$/, `the total card shows a figure, saw ${JSON.stringify(total)}`);
  assert.match(panel.dom.document.getElementById("cardTurns").textContent, /^[\d,]+$/);
  assert.ok(panel.dom.svgCreated() > 100, "the heatmap and trend were drawn");
  assert.equal(panel.dom.document.getElementById("stateBox").hidden, true, "no error state");
});

test("the panel polls its own stamp channel, never the whole settings blob", async () => {
  const panel = await loadPanel();
  const first = panel.count("usage.stamp");
  assert.ok(first >= 1, "the stamp channel is used");
  assert.equal(panel.count("plugin.getSettings"), 0, "the settings blob must not be polled when the channel works");

  await panel.api.poll(false);
  await flush();
  assert.equal(panel.count("usage.stamp"), first + 1);
  assert.equal(panel.count("usage.cube"), 1, "an unchanged revision costs no cube transfer");
});

test("the cube is fetched only when the revision moves", async () => {
  const panel = await loadPanel();
  assert.equal(panel.count("usage.cube"), 1);

  panel.publish();
  await panel.api.poll(false);
  await flush();
  assert.equal(panel.count("usage.cube"), 2, "a new revision fetches the cube once");
  assert.equal(panel.count("usage.cube"), 2, "and only once");
});

test("a scan-state change repaints the status line, not the charts", async () => {
  const panel = await loadPanel();
  const before = panel.dom.svgCreated();
  assert.ok(before > 100, "the charts were drawn first");

  panel.setScanState({ status: "scanning", windowsWalked: 2, turnsFound: 900 });
  await panel.api.poll(false);
  await flush();

  assert.equal(panel.dom.svgCreated(), before, "a progress tick must not rebuild the SVG charts");
  assert.match(
    panel.dom.document.getElementById("statusLine").textContent,
    /900/,
    "the progress figure is shown",
  );
});

test("a host without the plugin channel still renders through settings", async () => {
  const panel = await loadPanel({ mode: "settings" });
  assert.equal(panel.api.state.status, "ok", "the fallback must not leave the panel in its error state");
  assert.ok(panel.api.state.cube, "the cube came from the settings blob");
  assert.ok(panel.count("plugin.getSettings") >= 1);
  assert.equal(panel.dom.document.getElementById("stateBox").hidden, true);
});

test("an unreadable channel group shows the error state with a retry", async () => {
  const panel = await loadPanel({ mode: "broken" });
  assert.equal(panel.api.state.status, "error");
  assert.equal(panel.dom.document.getElementById("stateBox").hidden, false);
});

test("\"all history\" is printed only when the walk reached the end", async () => {
  const partial = makeCube();
  partial.scan = {
    reason: "test",
    windowsWalked: 8,
    turnsScanned: 40,
    durationMs: 5,
    complete: false,
    truncated: true,
    truncation: "usage.listTurns still returned a cursor after 64 pages in one window.",
    coverageFrom: new Date(2024, 0, 15, 12, 0, 0).getTime(),
  };
  const panel = await loadPanel({ cube: partial });

  const sessionsNote = panel.dom.document.getElementById("sessionsNote").textContent;
  const diagNote = panel.dom.document.getElementById("diagLine").textContent;
  const sessionsCard = panel.dom.document.getElementById("cardSessionsNote").textContent;

  for (const [label, text] of [
    ["sessions note", sessionsNote],
    ["diagnostics line", diagNote],
    ["sessions card", sessionsCard],
  ]) {
    assert.equal(/all history/i.test(text), false, `${label} must not claim the whole history: ${text}`);
    assert.match(text, /since/i, `${label} must state its coverage: ${text}`);
  }
  assert.match(
    panel.dom.document.getElementById("statusLine").textContent,
    /cursor|partial|incomplete/i,
    "the truncation itself is reported",
  );
});
