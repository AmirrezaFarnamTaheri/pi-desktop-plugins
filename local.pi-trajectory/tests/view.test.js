"use strict";

// Renderer tests. `views/trajectory.js` is a self-executing browser script, so
// it is booted here inside a `vm` context with a minimal DOM and a bridge the
// test drives: overlapping `traj.snapshot` calls, bursts of refresh events and
// the record fetch the inspector needs.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const viewsDir = path.join(__dirname, "..", "views");
const messagesSource = fs.readFileSync(path.join(viewsDir, "messages.js"), "utf8");
const trajectorySource = fs.readFileSync(path.join(viewsDir, "trajectory.js"), "utf8");

const T0 = 1770000000000;

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.listeners = new Map();
    this.attrs = new Map();
    this.className = "";
    this.textContent = "";
    this.hidden = false;
    this.value = "";
    this.placeholder = "";
    this.scrollTop = 0;
    this.clientHeight = 600;
    this.style = {};
    this.dataset = {};
    this.classList = { toggle() {}, add() {}, remove() {} };
  }
  append(...kids) {
    for (const kid of kids) {
      if (kid !== null && kid !== undefined) this.children.push(kid);
    }
  }
  replaceChildren(...kids) {
    this.children = [];
    this.append(...kids);
  }
  setAttribute(name, value) {
    this.attrs.set(name, String(value));
  }
  getAttribute(name) {
    return this.attrs.get(name);
  }
  removeAttribute(name) {
    this.attrs.delete(name);
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  removeEventListener(type, handler) {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter((entry) => entry !== handler));
  }
  querySelector() {
    return null;
  }
  click() {
    for (const handler of this.listeners.get("click") ?? []) handler({ stopPropagation() {} });
  }
  get text() {
    let out = this.textContent ?? "";
    for (const kid of this.children) if (kid instanceof FakeElement) out += kid.text;
    return out;
  }
}

function snapshotFor(sessionId, title, records = []) {
  return {
    header: {
      sessionId,
      title,
      source: "desktop",
      originKind: "chat",
      projectPath: null,
      messageCount: records.length,
      createdAt: "",
      updatedAt: "",
    },
    records,
    turns: [],
    prompts: [],
    totals: {
      records: records.length,
      tools: 0,
      turns: 0,
      compactions: 0,
      prompts: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, durationMs: 0 },
      recordUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 },
      toolDurationMs: 0,
      toolSpans: [],
      peakToolConcurrency: 0,
    },
    notes: [],
    truncated: false,
    pageSize: 250,
    source: "host",
    stamp: { size: 1, mtimeMs: 1 },
  };
}

/** A list row shaped like the ones `traj.snapshot` now returns. */
function row(recordId, extra = {}) {
  return {
    index: 1,
    recordId,
    kind: "assistant",
    role: "assistant",
    timestamp: T0,
    summary: `summary ${recordId}`,
    contentTruncated: false,
    turnId: null,
    durationMs: null,
    usage: null,
    modelId: null,
    providerId: null,
    hasThinking: false,
    hasError: false,
    agentName: null,
    ...extra,
  };
}

/** Boot `views/trajectory.js` on a stub DOM. `respond` answers every invoke. */
function bootView({ search = "?piViewOpen=sess-a", respond }) {
  const elements = new Map();
  const calls = [];
  const handlers = new Map();
  const timers = new Set();

  const elementFor = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement("div"));
    return elements.get(id);
  };
  const document = {
    documentElement: { lang: "", dataset: {} },
    title: "",
    visibilityState: "visible",
    getElementById: (id) => elementFor(id),
    createElement: (tag) => new FakeElement(tag),
    addEventListener: () => {},
  };
  const pluginBridge = {
    invoke: (channel, payload) => {
      calls.push({ channel, payload });
      return Promise.resolve().then(() => respond(channel, payload));
    },
    on: (event, handler) => handlers.set(event, handler),
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document,
    navigator: { language: "en" },
    window: {
      pluginBridge,
      location: { search },
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
    },
    ResizeObserver: class {
      observe() {}
    },
    URLSearchParams,
    setTimeout: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      timers.delete(timer);
      clearTimeout(timer);
    },
    setInterval: () => 0,
    clearInterval: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(messagesSource, sandbox, { filename: "messages.js" });
  vm.runInContext(trajectorySource, sandbox, { filename: "trajectory.js" });

  return {
    calls,
    handlers,
    elements,
    text: (id) => elementFor(id).text,
    rows: () => elementFor("rows-spacer").children,
    snapshotCalls: () => calls.filter((call) => call.channel === "traj.snapshot"),
    cleanup() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

describe("local.pi-trajectory renderer", () => {
  // -------------------------------------------------------------------------
  // P3: no request sequence guard — overlapping opens land out of order
  // -------------------------------------------------------------------------
  it("ignores a stale snapshot that lands after a newer session opened", async () => {
    const pending = new Map();
    const view = bootView({
      respond: (channel, payload) => {
        if (channel === "app.getAppearance") return { locale: "en" };
        if (channel === "traj.snapshot") {
          return new Promise((resolve) => pending.set(payload.sessionId, resolve));
        }
        if (channel === "traj.stamp") return { sessionId: payload.sessionId, stamp: { size: 1, mtimeMs: 1 } };
        return null;
      },
    });
    await settle(20);
    assert.ok(pending.has("sess-a"), "the view projects its subject at boot");
    view.handlers.get("session:activated")({ sessionId: "sess-b" });
    await settle(20);
    assert.ok(pending.has("sess-b"), "switching sessions starts a second projection");

    // The newer projection answers first, the older one last.
    pending.get("sess-b")(snapshotFor("sess-b", "B"));
    await settle(20);
    pending.get("sess-a")(snapshotFor("sess-a", "A"));
    await settle(20);

    assert.equal(view.text("title"), "B", "a stale response must not repaint the panel");
    view.cleanup();
  });

  // -------------------------------------------------------------------------
  // P3: every trigger projected on its own — no coalescing
  // -------------------------------------------------------------------------
  it("coalesces a burst of refresh triggers into one projection", async () => {
    const view = bootView({
      respond: (channel, payload) => {
        if (channel === "app.getAppearance") return { locale: "en" };
        if (channel === "traj.snapshot") return snapshotFor("sess-a", "A");
        if (channel === "traj.stamp") return { sessionId: payload.sessionId, stamp: { size: 1, mtimeMs: 1 } };
        return null;
      },
    });
    await settle(20);
    const before = view.snapshotCalls().length;
    const onTurnEnded = view.handlers.get("session:turnEnded");
    onTurnEnded({ sessionId: "sess-a" });
    onTurnEnded({ sessionId: "sess-a" });
    onTurnEnded({ sessionId: "sess-a" });
    await settle(400);
    const after = view.snapshotCalls().length;
    assert.equal(after - before, 1, `three triggers produced ${after - before} projections`);
    view.cleanup();
  });

  // -------------------------------------------------------------------------
  // P2 follow-up: the inspector reads the body from `traj.record`
  // -------------------------------------------------------------------------
  it("fetches the selected record from traj.record instead of the list row", async () => {
    const view = bootView({
      respond: (channel, payload) => {
        if (channel === "app.getAppearance") return { locale: "en" };
        if (channel === "traj.snapshot") return snapshotFor("sess-a", "A", [row("m1")]);
        if (channel === "traj.record") {
          return {
            sessionId: payload.sessionId,
            recordId: payload.recordId,
            available: true,
            content: "the full body of the message",
            contentTruncated: false,
            thinking: "",
            thinkingTruncated: false,
            tool: null,
            error: null,
            prompt: null,
          };
        }
        if (channel === "traj.stamp") return { sessionId: payload.sessionId, stamp: { size: 1, mtimeMs: 1 } };
        return null;
      },
    });
    await settle(20);
    const rendered = view.rows();
    assert.ok(rendered.length > 0, "the ledger renders a row for the record");
    rendered[0].click();
    await settle(30);
    assert.match(view.text("inspector"), /the full body of the message/);
    view.cleanup();
  });
});
