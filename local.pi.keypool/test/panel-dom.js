"use strict";

/**
 * A dependency-free DOM stub for the Key Pool renderer.
 *
 * The panel is a browser page: nothing in it can be exercised without a
 * `document`. Instead of hand-building a fake tree (which lets a test "click" a
 * button the page does not have), this harness **parses the real
 * `renderer/index.html` / `views/index.html`** into nodes, so a template that
 * loses a button, an attribute or a `hidden` default loses it here too.
 *
 * What it models, because the renderer relies on it:
 *   - `<template>` content and `cloneNode(true)` (every card is a fresh copy),
 *   - `hidden` as a reflected attribute,
 *   - class lists, `dataset` (proxied onto `data-*` attributes),
 *   - `closest` / `contains` / bubbling events, so a delegated handler sees a
 *     click the same way a browser would,
 *   - a submit button dispatching `submit` on its owning form, and
 *   - `form.reset()` restoring the parsed defaults.
 *
 * It deliberately does NOT model layout, CSS or scrolling: a test asserts the
 * channel call and payload, not pixels.
 */

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

/* ------------------------------------------------------------------ parsing */

function camel(name) {
  return String(name).replace(/-([a-z0-9])/g, (_, char) => char.toUpperCase());
}

function kebab(name) {
  return String(name).replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);
}

const ATTR_RE = /([^\s=/>]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function parseAttributes(source, node) {
  ATTR_RE.lastIndex = 0;
  let match = ATTR_RE.exec(source);
  while (match) {
    const name = match[1].toLowerCase();
    const value = match[3] !== undefined ? match[3] : match[4] !== undefined ? match[4] : match[5] !== undefined ? match[5] : "";
    node.setAttribute(name, value);
    match = ATTR_RE.exec(source);
  }
}

/** Find the `>` that closes a tag, skipping quoted `>` characters. */
function tagEnd(html, start) {
  let quote = null;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ">") return index;
  }
  return html.length;
}

function parseHtml(html, document) {
  const root = document.createElement("body-root");
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const container = () => (top().tagName === "TEMPLATE" ? top().content : top());

  const addText = (text) => {
    if (!text.trim()) return;
    container().appendChild(document.createTextNode(text));
  };

  let index = 0;
  while (index < html.length) {
    const lt = html.indexOf("<", index);
    if (lt === -1) {
      addText(html.slice(index));
      break;
    }
    if (lt > index) addText(html.slice(index, lt));

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt);
      index = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<!", lt)) {
      const end = html.indexOf(">", lt);
      index = end === -1 ? html.length : end + 1;
      continue;
    }
    if (html.startsWith("</", lt)) {
      const end = html.indexOf(">", lt);
      const name = html.slice(lt + 2, end).trim().toUpperCase();
      for (let depth = stack.length - 1; depth >= 1; depth -= 1) {
        if (stack[depth].tagName === name) {
          stack.length = depth;
          break;
        }
      }
      index = end === -1 ? html.length : end + 1;
      continue;
    }

    const end = tagEnd(html, lt + 1);
    const raw = html.slice(lt + 1, end);
    const selfClosing = raw.trimEnd().endsWith("/");
    const body = selfClosing ? raw.trimEnd().slice(0, -1) : raw;
    const nameMatch = /^[^\s/>]+/.exec(body);
    const name = nameMatch[0].toLowerCase();
    const node = document.createElement(name);
    parseAttributes(body.slice(nameMatch[0].length), node);
    container().appendChild(node);
    if (name === "template") node.content = document.createFragment();
    if (!VOID_TAGS.has(name) && !selfClosing) stack.push(node);
    index = end === -1 ? html.length : end + 1;
  }

  return root;
}

/* -------------------------------------------------------------------- nodes */

class FakeNode {
  constructor(tagName, document) {
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = document;
    this.children = [];
    this.parentNode = null;
    this.attrs = new Map();
    this.listeners = new Map();
    this.style = {};
    this._classes = new Set();
    this._text = "";
    this.hidden = false;
    this.value = "";
    this.defaultValue = "";
    this.checked = false;
    this.disabled = false;
    this.title = "";
    this.content = null;
    this.selected = false;
    const self = this;
    this.dataset = new Proxy(
      {},
      {
        get(target, prop) {
          if (typeof prop !== "string") return undefined;
          return self.attrs.get(`data-${kebab(prop)}`);
        },
        set(target, prop, value) {
          self.attrs.set(`data-${kebab(prop)}`, String(value));
          return true;
        },
        has(target, prop) {
          return typeof prop === "string" && self.attrs.has(`data-${kebab(prop)}`);
        },
        deleteProperty(target, prop) {
          self.attrs.delete(`data-${kebab(prop)}`);
          return true;
        },
        ownKeys() {
          return [...self.attrs.keys()].filter((key) => key.startsWith("data-"));
        },
        getOwnPropertyDescriptor() {
          return { enumerable: true, configurable: true };
        },
      },
    );
    this.classList = {
      add: (...names) => {
        for (const name of names) if (name) self._classes.add(String(name));
      },
      remove: (...names) => {
        for (const name of names) self._classes.delete(String(name));
      },
      toggle: (name, force) => {
        const on = force === undefined ? !self._classes.has(String(name)) : Boolean(force);
        if (on) self._classes.add(String(name));
        else self._classes.delete(String(name));
        return on;
      },
      contains: (name) => self._classes.has(String(name)),
      get length() {
        return self._classes.size;
      },
    };
  }

  /* ------------------------------------------------------------- attributes */

  get className() {
    return [...this._classes].join(" ");
  }

  set className(value) {
    this._classes = new Set(String(value ?? "").split(/\s+/).filter(Boolean));
  }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    if (key === "class") {
      this.className = value;
      return;
    }
    if (key === "hidden") {
      this.hidden = true;
      return;
    }
    if (key === "value") {
      this.value = String(value);
      this.defaultValue = String(value);
    }
    if (key === "checked") this.checked = true;
    if (key === "disabled") this.disabled = true;
    this.attrs.set(key, String(value));
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === "class") return this.className || null;
    if (key === "hidden") return this.hidden ? "" : null;
    if (key === "value") return this.value;
    return this.attrs.has(key) ? this.attrs.get(key) : null;
  }

  hasAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === "class") return this._classes.size > 0;
    if (key === "hidden") return this.hidden;
    return this.attrs.has(key);
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === "class") {
      this._classes = new Set();
      return;
    }
    if (key === "hidden") {
      this.hidden = false;
      return;
    }
    this.attrs.delete(key);
  }

  /* ------------------------------------------------------------------ style */

  get style_() {
    return this.style;
  }

  /* ------------------------------------------------------------------- text */

  get textContent() {
    if (this.children.length === 0) return this._text;
    return this.children.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this.children = [];
    this._text = value === undefined || value === null ? "" : String(value);
  }

  get firstChild() {
    return this.children[0] || null;
  }

  get lastChild() {
    return this.children[this.children.length - 1] || null;
  }

  /* ------------------------------------------------------------------- tree */

  appendChild(child) {
    if (child && child.__fragment) {
      for (const kid of [...child.children]) this.appendChild(kid);
      child.children = [];
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  append(...kids) {
    for (const kid of kids) this.appendChild(kid);
  }

  insertBefore(child, reference) {
    if (child && child.__fragment) {
      for (const kid of [...child.children]) this.insertBefore(kid, reference);
      child.children = [];
      return child;
    }
    const index = reference ? this.children.indexOf(reference) : -1;
    if (index === -1) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.splice(index, 0, child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    if (child) child.parentNode = null;
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  replaceChildren(...kids) {
    this.children = [];
    for (const kid of kids) this.appendChild(kid);
  }

  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  closest(selector) {
    const parts = splitSelector(selector).map(parseCompound);
    let current = this;
    while (current) {
      if (matchesChain(current, parts)) return current;
      current = current.parentNode;
    }
    return null;
  }

  /* --------------------------------------------------------------- querying */

  querySelector(selector) {
    const found = search(this, selector, true);
    return found.length > 0 ? found[0] : null;
  }

  querySelectorAll(selector) {
    return search(this, selector, false);
  }

  cloneNode(deep) {
    const copy = new FakeNode(this.tagName, this.ownerDocument);
    copy._classes = new Set(this._classes);
    copy.attrs = new Map(this.attrs);
    copy.hidden = this.hidden;
    copy.title = this.title;
    copy.value = this.value;
    copy.defaultValue = this.defaultValue;
    copy.checked = this.checked;
    copy.disabled = this.disabled;
    copy._text = this._text;
    copy.style = { ...this.style };
    if (this.content && deep) copy.content = this.content.cloneNode(true);
    if (deep) for (const child of this.children) copy.appendChild(child.cloneNode(true));
    return copy;
  }

  /* --------------------------------------------------------------- behavior */

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((entry) => entry !== handler),
    );
  }

  dispatchEvent(event) {
    const shaped = {
      ...event,
      type: event.type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() {
        shaped.defaultPrevented = true;
        if (typeof event.preventDefault === "function") event.preventDefault();
      },
      stopPropagation() {
        shaped._stopped = true;
        if (typeof event.stopPropagation === "function") event.stopPropagation();
      },
    };
    // Capture the propagation path before dispatch: a listener may detach the
    // dialog, but its event still reaches the original ancestors in a browser.
    const ancestors = [];
    for (let current = this; current; current = current.parentNode) ancestors.push(current);
    for (const current of ancestors) {
      shaped.currentTarget = current;
      for (const handler of [...(current.listeners.get(shaped.type) || [])]) handler(shaped);
      if (shaped._stopped) break;
    }
    return shaped;
  }

  fire(type, event) {
    return this.dispatchEvent({ ...(event || {}), type: type || event && event.type || "event" });
  }

  click() {
    const event = this.dispatchEvent({ type: "click" });
    const form = this.closest("form");
    const type = String(this.getAttribute("type") || this.type || "").toLowerCase();
    if (form && type === "submit" && !event.defaultPrevented) form.dispatchEvent({ type: "submit" });
    return event;
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }

  select() {}

  reset() {
    for (const field of this.querySelectorAll("input, textarea, select")) {
      field.value = field.defaultValue;
    }
  }
}

/* --------------------------------------------------------------- selectors */

function parseCompound(source) {
  const compound = { tag: null, classes: [], id: null, attrs: [] };
  const pattern = /([.#][\w-]+|\[[^\]]+\]|[a-zA-Z][\w-]*)/g;
  let match = pattern.exec(source);
  while (match) {
    const piece = match[0];
    if (piece.startsWith(".")) compound.classes.push(piece.slice(1));
    else if (piece.startsWith("#")) compound.id = piece.slice(1);
    else if (piece.startsWith("[")) compound.attrs.push(piece.slice(1, -1));
    else compound.tag = piece.toUpperCase();
    match = pattern.exec(source);
  }
  return compound;
}

function matchesCompound(node, compound) {
  if (!node || node.nodeType === "document" || node.nodeType === "text" || node.__text) return false;
  if (compound.tag && node.tagName !== compound.tag) return false;
  if (compound.id && node.getAttribute("id") !== compound.id) return false;
  for (const className of compound.classes) if (!node.classList.contains(className)) return false;
  for (const attr of compound.attrs) {
    const [name, value] = attr.split("=");
    const key = name.trim();
    if (!node.hasAttribute(key)) return false;
    if (value !== undefined && node.getAttribute(key) !== value.trim().replace(/^["']|["']$/g, "")) return false;
  }
  return true;
}

/** Split a descendant selector on whitespace, outside of brackets. */
function splitSelector(selector) {
  const parts = [];
  let current = "";
  let depth = 0;
  for (const char of String(selector)) {
    if (char === "[") depth += 1;
    if (char === "]") depth -= 1;
    if (/\s/.test(char) && depth === 0) {
      if (current) parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

/** `a b` — the last compound matches the node, the earlier ones its ancestors. */
function matchesChain(node, parts) {
  if (!matchesCompound(node, parts[parts.length - 1])) return false;
  let index = parts.length - 2;
  let current = node.parentNode;
  while (index >= 0 && current) {
    if (matchesCompound(current, parts[index])) index -= 1;
    current = current.parentNode;
  }
  return index < 0;
}

function search(root, selector, firstOnly) {
  const alternatives = String(selector).split(",").map((part) => splitSelector(part.trim()).map(parseCompound));
  const results = [];
  const walk = (node) => {
    for (const child of node.children || []) {
      if (child.nodeType === "text" || child.__text) continue;
      if (alternatives.some((parts) => matchesChain(child, parts))) {
        results.push(child);
        if (firstOnly) return true;
      }
      if (walk(child)) return true;
    }
    return false;
  };
  walk(root);
  return results;
}

/* ---------------------------------------------------------------- document */

function createDocument(html) {
  const document = {
    nodeType: "document",
    hidden: false,
    activeElement: null,
    listeners: new Map(),
    byId: new Map(),
    parsedIds: new Set(),
    createElement(tag) {
      return new FakeNode(tag, document);
    },
    createTextNode(text) {
      const node = new FakeNode("#text", document);
      node.nodeType = "text";
      node.__text = true;
      node.textContent = text;
      return node;
    },
    createFragment() {
      const fragment = new FakeNode("#fragment", document);
      fragment.__fragment = true;
      fragment.nodeType = "fragment";
      return fragment;
    },
    getElementById(id) {
      if (document.byId.has(id)) return document.byId.get(id);
      // Not in the page: hand back a node and remember that it was invented, so a
      // test can tell "the page has this control" from "the renderer asked for an
      // id that no template defines".
      const node = document.createElement("div");
      node.setAttribute("id", id);
      node.synthetic = true;
      document.byId.set(id, node);
      return node;
    },
    has(id) {
      return document.parsedIds.has(id);
    },
    querySelector(selector) {
      return document.root ? document.root.querySelector(selector) : null;
    },
    querySelectorAll(selector) {
      const fromRoot = document.root ? document.root.querySelectorAll(selector) : [];
      const fromBody = document.body ? document.body.querySelectorAll(selector) : [];
      return [...fromRoot, ...fromBody];
    },
    addEventListener(type, handler) {
      if (!document.listeners.has(type)) document.listeners.set(type, []);
      document.listeners.get(type).push(handler);
    },
    removeEventListener(type, handler) {
      const list = document.listeners.get(type);
      if (list) document.listeners.set(type, list.filter((entry) => entry !== handler));
    },
    dispatchEvent(event) {
      return FakeNode.prototype.dispatchEvent.call(document, event);
    },
  };

  document.documentElement = document.createElement("html");
  const root = parseHtml(html, document);
  // `<html>` and `<body>` come out of the parse as real elements; keep the two
  // handles the renderer uses pointing at them.
  for (const child of root.children) {
    if (child.tagName === "HTML") {
      document.documentElement = child;
      for (const grandchild of child.children) if (grandchild.tagName === "BODY") document.body = grandchild;
    }
  }
  document.root = root;
  root.parentNode = document;
  if (!document.body) {
    document.body = document.createElement("body");
    root.appendChild(document.body);
  }
  const index = (node) => {
    const id = node.getAttribute && node.getAttribute("id");
    if (id) {
      document.byId.set(id, node);
      document.parsedIds.add(id);
    }
    for (const child of node.children || []) index(child);
    if (node.content) index(node.content);
  };
  index(root);
  return document;
}

/* ------------------------------------------------------------------ sandbox */

function createTimers() {
  const intervals = [];
  return {
    intervals,
    setInterval(handler, ms) {
      intervals.push({ handler, ms });
      return intervals.length;
    },
    clearInterval(id) {
      if (id) intervals[id - 1] = null;
    },
  };
}

/**
 * Load one of the two pages in a `vm` sandbox with the parsed document and a
 * bridge that records every channel call.
 *
 * `answers` maps a channel to a handler; a channel with no handler answers the
 * way `main.js` does today: `{ ok: false, error: "unknown channel <name>" }`.
 */
function loadPage(options) {
  const { html, script, answers = {}, overview } = options;
  const markup = fs.readFileSync(path.join(ROOT, html), "utf8");
  const source = fs.readFileSync(path.join(ROOT, script), "utf8");
  const document = createDocument(markup);
  const calls = [];
  const copied = [];
  const storage = new Map();
  const timers = createTimers();

  const sandbox = {
    document,
    URL,
    navigator: {
      clipboard: {
        async writeText(text) {
          copied.push(String(text));
        },
      },
    },
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    confirm: () => true,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.pluginBridge = {
    async invoke(channel, payload) {
      calls.push({ channel, payload: payload === undefined ? {} : payload });
      const answer = answers[channel];
      if (typeof answer === "function") return answer(payload === undefined ? {} : payload, calls);
      if (answers[channel] !== undefined) return answers[channel];
      if (channel === "keypool.overview") return { ok: true, data: typeof overview === "function" ? overview() : overview };
      return { ok: false, error: `unknown channel ${channel}` };
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: script });

  return {
    sandbox,
    document,
    calls,
    copied,
    timers,
    element: (id) => document.getElementById(id),
    selectors: (selector) => document.querySelectorAll(selector),
    find: (selector) => document.querySelector(selector),
    callsTo: (channel) => calls.filter((entry) => entry.channel === channel),
    text: (node) => (node ? node.textContent : ""),
  };
}

/** Let every pending microtask and one macrotask turn settle. */
async function flush(rounds = 6) {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Wait until `predicate()` is true, or fail after the attempts run out. */
async function settle(predicate, rounds = 60) {
  for (let index = 0; index < rounds; index += 1) {
    if (predicate()) return true;
    await flush(1);
  }
  return Boolean(predicate());
}

module.exports = { loadPage, flush, settle, createDocument, FakeNode };
