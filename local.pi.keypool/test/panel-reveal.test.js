"use strict";

/**
 * Panel reveal regressions, driven through a dependency-free DOM stub.
 *
 * A panel window is a DOM page and the host does not run one in a test process,
 * so `renderer/panel.js` is loaded unchanged into a `node:vm` sandbox whose
 * `document`/`window` are a recording tree: every `querySelector` hands back a
 * node remembered under its selector (so two lookups see the same node, as in a
 * real document) and every created node is registered, which is what lets a test
 * say "no element ever carried the key in a data attribute".
 *
 * The two behaviours pinned here:
 *
 *   1. Keys are hidden until an operator asks for them. The panel used to
 *      default `revealKeys` to true and fire `keypool.revealAll` for every card
 *      on every render — a two-second poll, with no click anywhere.
 *   2. A reveal never parks the plaintext in `dataset` (or in any other
 *      attribute): the value lives in the text of the cell, and the copy button
 *      asks the plugin at click time.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const PANEL = fs.readFileSync(path.join(__dirname, "..", "renderer", "panel.js"), "utf8");
const DOCK = fs.readFileSync(path.join(__dirname, "..", "views", "dock.js"), "utf8");

const SECRET = "sk-fixture-panel-secret-1";
const KEY_ID = "k1";
const PROVIDER_ID = "openai";

/* ------------------------------------------------------------------ DOM stub */

/**
 * One recording node. Children are created lazily per selector and cached, so
 * `card.querySelector(".keys-body")` is the same node every time — the panel
 * relies on that identity to paint into what it looked up earlier.
 */
function createNode(registry, selector, tag) {
  const node = {
    selector,
    tagName: String(tag || "div").toUpperCase(),
    dataset: {},
    style: {},
    attrs: {},
    children: [],
    listeners: {},
    hidden: false,
    className: "",
    textContent: "",
    title: "",
    value: "",
    checked: false,
    disabled: false,
    parent: null,
    appendChild(child) {
      child.parent = node;
      node.children.push(child);
      return child;
    },
    insertBefore(child) {
      child.parent = node;
      node.children.push(child);
      return child;
    },
    removeChild(child) {
      const index = node.children.indexOf(child);
      if (index >= 0) node.children.splice(index, 1);
      if (child) child.parent = null;
      return child;
    },
    remove() {
      if (node.parent) node.parent.removeChild(node);
    },
    setAttribute(name, value) {
      node.attrs[name] = String(value);
    },
    removeAttribute(name) {
      delete node.attrs[name];
    },
    getAttribute(name) {
      return Object.hasOwn(node.attrs, name) ? node.attrs[name] : null;
    },
    addEventListener(type, handler) {
      (node.listeners[type] = node.listeners[type] || []).push(handler);
    },
    removeEventListener() {},
    focus() {},
    select() {},
    reset() {},
    contains() {
      return false;
    },
    closest() {
      return null;
    },
    click() {
      node.fire("click");
    },
    fire(type, event) {
      for (const handler of node.listeners[type] || []) handler(event || { target: node, preventDefault() {} });
    },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  };
  // `clear()` walks `firstChild`, so it has to reflect the child list.
  Object.defineProperty(node, "firstChild", {
    get: () => node.children[0] || null,
    enumerable: true,
  });
  const cache = new Map();
  const lists = new Map();
  node.querySelector = (child) => {
    if (!cache.has(child)) {
      const created = createNode(registry, child);
      cache.set(child, created);
    }
    return cache.get(child);
  };
  node.querySelectorAll = (child) => {
    // The only group the renderer reads is the health traffic light.
    if (!lists.has(child)) {
      const created =
        child === ".card-health .dot"
          ? ["ok", "cooldown", "dead"].map((kind) => {
              const dot = createNode(registry, `${child}[${kind}]`, "i");
              dot.dataset.health = kind;
              return dot;
            })
          : [];
      lists.set(child, created);
    }
    return lists.get(child);
  };
  node.cloneNode = () => createNode(registry, selector, tag);
  if (registry && selector) {
    if (!registry.has(selector)) registry.set(selector, []);
    registry.get(selector).push(node);
  }
  return node;
}

function createDom() {
  const registry = new Map();
  const byId = new Map();
  const html = createNode(registry, "html", "html");
  const body = createNode(registry, "body", "body");
  const fragment = () => createNode(registry, "fragment", "template");
  const document = {
    hidden: false,
    activeElement: null,
    documentElement: html,
    body,
    listeners: {},
    getElementById(id) {
      if (id.endsWith("Template")) {
        const key = `#${id}`;
        if (!byId.has(key)) byId.set(key, { content: fragment() });
        return byId.get(key);
      }
      if (!byId.has(id)) byId.set(id, createNode(registry, `#${id}`));
      return byId.get(id);
    },
    createElement(tag) {
      return createNode(registry, `<created:${tag}>`, tag);
    },
    querySelectorAll: () => [],
    addEventListener(type, handler) {
      (document.listeners[type] = document.listeners[type] || []).push(handler);
    },
    removeEventListener() {},
  };
  return { document, registry };
}

/* -------------------------------------------------------------- panel sandbox */

function overview() {
  return {
    providers: [
      {
        providerId: PROVIDER_ID,
        name: "OpenAI key pool",
        baseUrl: "https://api.openai.com/v1",
        apiStyle: "responses",
        origin: "app",
        appHasKey: false,
        connected: true,
        pinnedSessions: 0,
        strategies: ["round_robin", "least_recently_used", "least_used", "weighted"],
        error: null,
        recovery: null,
        pool: {
          providerId: PROVIDER_ID,
          strategy: "round_robin",
          total: 1,
          ready: 1,
          benched: 0,
          health: { ok: 1, cooldown: 0, dead: 0 },
          nextRecoveryAt: null,
          keys: [
            {
              id: KEY_ID,
              label: "primary",
              masked: "sha256:abcdef",
              weight: 1,
              enabled: true,
              state: "ready",
              health: "ok",
              cooldownMs: 0,
              cooldownUntil: null,
              backoffLevel: 0,
              assignedCount: 0,
              lastUsedAt: null,
              lastOutcome: null,
              quota: { limitRequests: null, remainingRequests: null, resetAt: null, limitTokens: null, remainingTokens: null },
              remainingShare: null,
            },
          ],
        },
      },
    ],
    probeSupported: true,
    dataDir: "C:\\fixture\\keypool",
    sync: null,
    limits: { maxKeysPerProvider: 50, minSecretLength: 8, maxWeight: 100 },
  };
}

async function loadPanel() {
  const { document, registry } = createDom();
  const calls = [];
  const storage = new Map();

  const window = {
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    confirm: () => true,
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    pluginBridge: {
      async invoke(channel, payload) {
        calls.push({ channel, payload: payload || {} });
        if (channel === "keypool.overview") return { ok: true, data: overview() };
        if (channel === "keypool.revealAll") return { ok: true, data: { secrets: { [KEY_ID]: SECRET } } };
        if (channel === "keypool.revealKey") return { ok: true, data: { secret: SECRET } };
        return { ok: true, data: {} };
      },
    },
  };

  const sandbox = {
    window,
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PANEL, sandbox, { filename: "renderer/panel.js" });

  const api = window.__keyPool;
  assert.ok(api && api.state, "the panel exposes its state for the harness");
  for (let attempt = 0; attempt < 50 && api.state.status === "loading"; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await new Promise((resolve) => setImmediate(resolve));
  return { api, calls, document, registry, flush };
}

/** Let every pending microtask and one macrotask turn settle. */
async function flush() {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

function nodesFor(registry, selector) {
  return registry.get(selector) || [];
}

function revealCalls(calls) {
  return calls.filter((call) => call.channel === "keypool.revealAll");
}

/* --------------------------------------------------------------------- tests */

test("the panel renders a provider card at all", async () => {
  // Before the collapse helpers existed, `providerCard` threw
  // "isPoolCollapsed is not defined" on the first card and `refresh` swallowed
  // it into the status line: no card, no keys, an unreadable panel.
  const panel = await loadPanel();
  assert.equal(panel.api.state.status, "ready", "the first render must not fail");
  assert.ok(nodesFor(panel.registry, ".card").length > 0, "a provider card was built");
  assert.ok(nodesFor(panel.registry, ".key-value").length > 0, "and one row per key");
});

test("keys are hidden by default: the first render reveals nothing", async () => {
  const panel = await loadPanel();
  assert.equal(panel.api.state.prefs.revealKeys, false, "revealKeys must default to false");
  assert.deepEqual(revealCalls(panel.calls), [], "no card may ask for the secrets on its own");

  const cells = nodesFor(panel.registry, ".key-value");
  assert.ok(cells.length > 0, "the row really was painted");
  for (const cell of cells) {
    assert.notEqual(cell.textContent, SECRET, "the key must not be in the DOM");
    assert.equal(cell.textContent, "sha256:abcdef", "the digest is what a hidden key shows");
  }
});

test("a poll never reveals: only a click does", async () => {
  const panel = await loadPanel();
  for (let index = 0; index < 3; index += 1) {
    await panel.api.refresh(true);
    await flush();
  }
  assert.deepEqual(revealCalls(panel.calls), [], "three polls, zero reveal requests");

  panel.document.getElementById("keysBtn").fire("click");
  await flush();
  const afterClick = revealCalls(panel.calls);
  assert.equal(afterClick.length, 1, "one explicit click, one bulk reveal per card");

  // Polling again while shown reuses what the click already fetched.
  await panel.api.refresh(true);
  await flush();
  assert.equal(revealCalls(panel.calls).length, afterClick.length, "and polling adds none");
});

test("a revealed key is text, never a data attribute", async () => {
  const panel = await loadPanel();
  panel.document.getElementById("keysBtn").fire("click");
  await flush();

  const cells = nodesFor(panel.registry, ".key-value");
  assert.ok(
    cells.some((cell) => cell.textContent === SECRET),
    "the click puts the key in the cell's text",
  );
  for (const cell of cells) {
    assert.ok(!Object.hasOwn(cell.dataset, "secret"), "no node may carry the secret in dataset");
    for (const [name, value] of Object.entries(cell.attrs)) {
      assert.ok(!String(value).includes(SECRET), `attribute ${name} must not hold the key`);
    }
  }
});

test("hiding the keys again removes the plaintext from the DOM", async () => {
  const panel = await loadPanel();
  const button = panel.document.getElementById("keysBtn");
  button.fire("click");
  await flush();
  const beforeHide = nodesFor(panel.registry, ".key-value").length;
  assert.ok(
    nodesFor(panel.registry, ".key-value").some((cell) => cell.textContent === SECRET),
    "the switch really did reveal them",
  );

  button.fire("click");
  await flush();

  assert.equal(panel.api.state.prefs.revealKeys, false);
  assert.equal(panel.api.state.revealed.size, 0, "the session copy is dropped, not just hidden");
  const repainted = nodesFor(panel.registry, ".key-value").slice(beforeHide);
  assert.ok(repainted.length > 0, "masking repaints the rows");
  for (const cell of repainted) {
    assert.equal(cell.textContent, "sha256:abcdef", "hiding paints the digest back");
  }
});

test("the stored preference is honoured only when it was explicitly turned on", () => {
  // `parsed.revealKeys !== false` treated a missing field — every panel that has
  // never been clicked — as "show the keys".
  assert.ok(!/revealKeys:\s*true/.test(PANEL), "no default may turn the reveal on");
  assert.match(PANEL, /revealKeys:\s*parsed\.revealKeys\s*===\s*true/, "only an explicit true reveals");
});

test("the dock does not ask for keys from its render path", () => {
  // The dock has no reveal control at all, so its old bulk call was a reveal
  // nobody asked for: it printed every key of the pool into a tooltip on each
  // three-second poll. Its rows show the digest; only "copy" fetches a key.
  assert.ok(!DOCK.includes("keypool.revealAll"), "the dock must not bulk-reveal");
  assert.ok(!/state\.revealKeys|revealKeys:/.test(DOCK), "and hold no reveal preference");
  assert.match(DOCK, /secretCell\.textContent = row\.masked/, "the row shows the digest instead");
});
