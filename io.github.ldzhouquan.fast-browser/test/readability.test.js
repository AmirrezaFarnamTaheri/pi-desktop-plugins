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
