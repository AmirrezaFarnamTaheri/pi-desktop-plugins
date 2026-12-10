"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const readability = require(path.join(__dirname, "..", "lib", "readability.js"));

const PAYLOAD = {
  url: "https://example.com/post",
  title: "A post",
  meta: { description: "d", siteName: "example", author: "A", published: "2026-01-01", canonical: "", image: "", lang: "en", jsonLd: ["{}"] },
  blocks: [
    { t: "h1", text: "Title" },
    { t: "p", text: "First paragraph with a [link](https://example.com)." },
    { t: "h2", text: "Section" },
    { t: "li", text: "one", depth: 0 },
    { t: "li", text: "nested", depth: 1 },
    { t: "pre", text: "const a = 1;", lang: "js" },
    { t: "quote", text: "quoted" },
    { t: "img", text: "alt text", src: "https://example.com/i.png" },
    { t: "hr", text: "" },
    { t: "table", text: "", rows: [["a", "b"], ["1|2", "3"]] },
  ],
  stats: { blocks: 10, chars: 200, removed: 4, truncated: false },
};

/* ---------------------------------------------------------------- rendering */

test("blocks render to markdown", () => {
  const { markdown } = readability.renderMarkdown(PAYLOAD);
  assert.match(markdown, /^# Title/m);
  assert.match(markdown, /^## Section/m);
  assert.match(markdown, /^- one$/m);
  assert.match(markdown, /^  - nested$/m, "depth becomes indentation");
  assert.match(markdown, /```js\nconst a = 1;\n```/);
  assert.match(markdown, /^> quoted$/m);
  assert.match(markdown, /!\[alt text\]\(https:\/\/example\.com\/i\.png\)/);
  assert.match(markdown, /^---$/m);
  assert.match(markdown, /\[link\]\(https:\/\/example\.com\)/, "an inline link survives inside the paragraph");
});

test("a table gets a header row and escaped pipes", () => {
  const { markdown } = readability.renderMarkdown(PAYLOAD);
  assert.match(markdown, /\| a \| b \|/);
  assert.match(markdown, /\| --- \| --- \|/);
  assert.match(markdown, /\| 1\\\|2 \| 3 \|/);
});

test("unknown block types are skipped, not rendered as holes", () => {
  const { markdown } = readability.renderMarkdown({
    blocks: [{ t: "p", text: "keep" }, { t: "mystery", text: "drop" }, { t: "img", text: "no src" }],
  });
  assert.equal(markdown, "keep");
});

test("hostile payloads render to nothing instead of throwing", () => {
  for (const bad of [null, undefined, 42, "text", { blocks: "not a list" }]) {
    const result = readability.renderMarkdown(bad);
    assert.equal(result.markdown, "");
    assert.equal(result.blocks, 0);
  }
  const messy = readability.renderMarkdown({ blocks: [null, 7, { t: "p" }, { t: "h2", text: 9 }] });
  assert.equal(messy.markdown, "## 9", "a numeric heading body is coerced, not dropped");
});

test("maxChars cuts on a block boundary and says it did", () => {
  const long = {
    blocks: [
      { t: "p", text: "a".repeat(600) },
      { t: "p", text: "b".repeat(600) },
    ],
  };
  const result = readability.renderMarkdown(long, { maxChars: 700 });
  assert.equal(result.truncated, true);
  assert.equal(result.markdown.includes("b".repeat(600)), false, "the second block is cut short, not silently kept");
  const small = readability.renderMarkdown(long, { maxChars: 50 });
  assert.ok(small.markdown.length <= 50, "the cap is respected, ellipsis included");
  assert.equal(small.markdown.endsWith("…"), true, "a stub plus an ellipsis, not a silent overrun");
});

test("truncation flagged by the page script survives rendering", () => {
  const result = readability.renderMarkdown({ blocks: [{ t: "p", text: "x" }], stats: { truncated: true } });
  assert.equal(result.truncated, true);
});

/* ------------------------------------------------------------------- reading */

test("pageToMarkdown returns markdown plus metadata", async () => {
  const deps = { async evaluate() { return PAYLOAD; } };
  const result = await readability.pageToMarkdown(deps, { maxChars: 5000 });
  assert.equal(result.ok, true);
  assert.equal(result.title, "A post");
  assert.equal(result.meta.siteName, "example");
  assert.equal(result.meta.jsonLd, 1, "JSON-LD is counted, not inlined");
  assert.equal(result.stats.removed, 4);
  assert.ok(result.markdown.includes("# Title"));
});

test("a page with no readable blocks fails with a reason, not an empty success", async () => {
  const deps = { async evaluate() { return { url: "https://example.com", title: "App", blocks: [], stats: {} }; } };
  const result = await readability.pageToMarkdown(deps);
  assert.equal(result.ok, false);
  assert.match(result.error, /No readable content/);
  assert.equal(result.url, "https://example.com");
});

test("a page script that returns nothing is reported", async () => {
  const deps = { async evaluate() { return null; } };
  const result = await readability.pageToMarkdown(deps);
  assert.equal(result.ok, false);
});

test("the extractor script is self-contained", () => {
  const script = readability.extractScript();
  assert.equal(typeof script, "string");
  assert.match(script, /^\(\(\) => \{/);
  assert.equal(/\brequire\(/.test(script), false, "no Node APIs reach the page");
  assert.equal(/\bfetch\(/.test(script), false, "the extractor makes no network calls");
});

/* ------------------------------------------------------- extractor (DOM) */
// The renderer tests above certify payloads that `extractScript` must be able
// to produce. Nothing ever ran it, so blocks it *cannot* emit (tables, rules,
// alt-less images) and the ones it mangles (nested lists) went unnoticed. This
// shim is the smallest DOM that satisfies the extractor: elements with
// attributes and children, text nodes, and a tag/#id/.class/[attr="v"]
// querySelectorAll over descendants.

function textNode(value) {
  return { nodeType: 3, nodeValue: String(value) };
}

function element(tagName, attributes, children) {
  const node = {
    nodeType: 1,
    tagName: String(tagName).toUpperCase(),
    id: "",
    className: "",
    attrs: {},
    childNodes: [],
    parentElement: null,
  };
  for (const [name, value] of Object.entries(attributes || {})) {
    if (name === "id") node.id = String(value);
    if (name === "class") node.className = String(value);
    node.attrs[name] = String(value);
  }
  node.getAttribute = (name) => (Object.prototype.hasOwnProperty.call(node.attrs, name) ? node.attrs[name] : null);
  for (const child of children || []) {
    const childNode = typeof child === "string" ? textNode(child) : child;
    childNode.parentElement = node;
    node.childNodes.push(childNode);
  }
  Object.defineProperty(node, "children", {
    get: () => node.childNodes.filter((child) => child.nodeType === 1),
  });
  Object.defineProperty(node, "textContent", {
    get: () =>
      node.childNodes
        .map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent))
        .join(""),
  });
  node.querySelectorAll = (selector) => queryAll(node, selector);
  node.querySelector = (selector) => queryAll(node, selector)[0] || null;
  return node;
}

function selectorMatches(node, part) {
  const raw = String(part).trim();
  if (!raw || raw.includes(" ")) return false; // descendant combinators: unsupported
  if (raw === "*") return true;
  const attrOnly = /^\[([\w-]+)="([^"]*)"\]$/.exec(raw);
  if (attrOnly) return node.getAttribute(attrOnly[1]) === attrOnly[2];
  if (raw.startsWith("#")) return node.id === raw.slice(1);
  if (raw.startsWith(".")) return String(node.className).split(/\s+/).includes(raw.slice(1));
  const tagged = /^([a-zA-Z][\w-]*)\[([\w-]+)="([^"]*)"\]$/.exec(raw);
  if (tagged) return node.tagName === tagged[1].toUpperCase() && node.getAttribute(tagged[2]) === tagged[3];
  if (/^[a-zA-Z][\w-]*$/.test(raw)) return node.tagName === raw.toUpperCase();
  return false;
}

/** Counts traversals with the scoring selector, so the cap stays observable. */
const shimStats = { scoring: 0 };

function queryAll(root, selector) {
  if (String(selector).includes("blockquote")) shimStats.scoring += 1;
  const parts = String(selector).split(",");
  const found = [];
  const visit = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType !== 1) continue;
      if (parts.some((part) => selectorMatches(child, part))) found.push(child);
      visit(child);
    }
  };
  visit(root);
  return found;
}

/** Run the real extractor against a shimmed document. */
function runExtract(body, options = {}) {
  const vm = require("node:vm");
  const documentElement = element("html", { lang: "en" });
  const document = {
    title: options.title || "A post",
    body,
    documentElement,
    querySelector: (selector) => queryAll({ childNodes: [body] }, selector)[0] || null,
    querySelectorAll: (selector) => queryAll({ childNodes: [body] }, selector),
  };
  documentElement.childNodes.push(body);
  const sandbox = { document, location: { href: options.url || "https://example.com/post" } };
  return vm.runInNewContext(readability.extractScript(), sandbox);
}

test("a table, a rule and an alt-less image reach the blocks", () => {
  const article = element("article", {}, [
    element("p", {}, ["Intro paragraph long enough to be the article container."]),
    element("table", {}, [
      element("tr", {}, [element("th", {}, ["A"]), element("th", {}, ["B"])]),
      element("tr", {}, [element("td", {}, ["1"]), element("td", {}, ["2"])]),
    ]),
    element("hr", {}),
    element("img", { src: "https://example.com/x.png" }),
    element("img", { src: "https://example.com/y.png", alt: "chart" }),
  ]);
  const payload = runExtract(article);
  const types = payload.blocks.map((block) => block.t);
  assert.ok(types.includes("table"), `table block missing: ${JSON.stringify(types)}`);
  assert.deepEqual(payload.blocks.find((block) => block.t === "table").rows, [["A", "B"], ["1", "2"]]);
  assert.ok(types.includes("hr"), `hr block missing: ${JSON.stringify(types)}`);
  const images = payload.blocks.filter((block) => block.t === "img");
  assert.equal(images.length, 2, `both images emitted: ${JSON.stringify(images)}`);
  assert.ok(images.some((block) => block.text === "" && block.src === "https://example.com/x.png"));
  const { markdown } = readability.renderMarkdown(payload);
  assert.match(markdown, /^\| A \| B \|$/m, "the table renders");
  assert.match(markdown, /^---$/m, "the rule renders");
  assert.match(markdown, /!\[\]\(https:\/\/example\.com\/x\.png\)/, "an alt-less image renders with an empty alt");
});

test("a nested list stays nested and a real depth 0 is not turned into 1", () => {
  const article = element("article", {}, [
    element("p", {}, ["Nested list container paragraph long enough."]),
    element("ul", {}, [
      element("li", {}, ["outer one", element("ul", {}, [element("li", {}, ["nested one"])])]),
      element("li", {}, ["outer two"]),
    ]),
  ]);
  const payload = runExtract(article);
  const items = payload.blocks.filter((block) => block.t === "li");
  assert.deepEqual(
    items.map((item) => [item.text, item.depth]),
    [["outer one", 0], ["nested one", 1], ["outer two", 0]],
    `nested items are separate blocks with the right depth: ${JSON.stringify(items)}`,
  );
  const { markdown } = readability.renderMarkdown(payload);
  assert.match(markdown, /^- outer one$/m);
  assert.match(markdown, /^ {2}- nested one$/m);
});

test("a code block inside a list item is reachable", () => {
  const article = element("article", {}, [
    element("p", {}, ["List with a code block, container paragraph long."]),
    element("ul", {}, [element("li", {}, ["run this:", element("pre", {}, ["line1\nline2"])])]),
  ]);
  const payload = runExtract(article);
  const pre = payload.blocks.find((block) => block.t === "pre");
  assert.ok(pre, `pre block missing: ${JSON.stringify(payload.blocks)}`);
  assert.match(pre.text, /line1\nline2/);
});

test("page text cannot forge headings, lists or fences", () => {
  const { markdown } = readability.renderMarkdown({
    blocks: [
      { t: "p", text: "# not a heading\n- not a list\n> not a quote" },
      { t: "pre", text: "```\nconst a = 1;" },
    ],
  });
  assert.doesNotMatch(markdown, /^# not a heading$/m, "a page paragraph must not become a heading");
  assert.doesNotMatch(markdown, /^- not a list$/m, "a page paragraph must not become a list item");
  assert.doesNotMatch(markdown, /^> not a quote$/m, "a page paragraph must not become a quote");
  assert.match(markdown, /\\# not a heading/);
  // A body that already contains a fence must not close the fence it is wrapped in.
  const fence = markdown.split("\n").filter((line) => /^`{3,}/.test(line));
  assert.equal(fence.length, 2, `exactly one code fence pair: ${JSON.stringify(fence)}`);
  assert.equal(fence[0], fence[1], "opening and closing fence are the same length");
});


test("candidate scoring is capped instead of traversing every selector hit", () => {
  const articles = [];
  for (let i = 0; i < 12; i += 1) {
    articles.push(element("article", { class: "post" }, [element("p", {}, [`article ${i} `.padEnd(200, "x")])]));
  }
  const body = element("body", {}, articles);
  shimStats.scoring = 0;
  const payload = runExtract(body);
  assert.ok(payload.blocks.length > 0);
  assert.ok(
    shimStats.scoring <= 10,
    `container scoring ran ${shimStats.scoring} candidate traversals; it must be capped at 10`,
  );
});

test("markdown output is labelled as untrusted page content", async () => {
  const deps = { async evaluate() { return PAYLOAD; } };
  const result = await readability.pageToMarkdown(deps, { maxChars: 5000 });
  assert.equal(result.untrusted, true);
  assert.match(result.markdown, /untrusted page content/i);
  assert.match(result.markdown, /# Title/, "the banner does not replace the content");
});
