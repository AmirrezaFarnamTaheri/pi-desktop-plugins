"use strict";

/**
 * Audit regressions for `shared/symbols.cjs`:
 *
 *   1. Only ESM `export { … }` was understood, so a CommonJS project reported
 *      symbols with zero exports and therefore zero call edges — the one JS style
 *      most of this repository is written in.
 *   2. `stripNoise` was line-local and had no regex/template state, so a brace
 *      inside `/[}]/` closed a body early and a brace inside `/\{/` extended it.
 *
 * Plus the two costs the audit measured: a fresh RegExp per candidate name, and
 * an export surface nothing could reach.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const symbols = require("../shared/symbols.cjs");

const APP = {
  id: "app.js",
  ext: "js",
  source: [
    "const { helper } = require('./lib');",
    "function run() {",
    "  return helper();",
    "}",
    "module.exports = { run };",
  ].join("\n"),
};

test("CommonJS module.exports object literals mark their names exported", () => {
  const lib = {
    id: "lib.js",
    ext: "js",
    source: [
      "function helper() {",
      "  return 1;",
      "}",
      "function other() {",
      "  return 2;",
      "}",
      "module.exports = { helper, renamed: other };",
    ].join("\n"),
  };
  const extracted = symbols.extractSymbols(lib.source, "js");
  assert.equal(extracted.symbols.find((symbol) => symbol.name === "helper").exported, true);
  assert.equal(extracted.symbols.find((symbol) => symbol.name === "other").exported, true);
  assert.ok(extracted.exports, "the extractor reports what it marked");
  assert.equal(extracted.exports.cjs, 2, "two CommonJS exports were read");
  assert.ok(extracted.exports.marked >= 2, `marked ${extracted.exports.marked}`);

  const built = symbols.buildSymbolGraph([APP, lib], [{ from: "app.js", to: "lib.js" }]);
  assert.deepEqual(built.calls, [
    { from: "app.js#run", to: "lib.js#helper", confidence: "INFERRED", line: 2 },
  ], "the CommonJS export is reachable, so the call edge exists");
  assert.ok(built.stats.exportsCommonJs >= 2, `counted ${built.stats.exportsCommonJs} CommonJS exports`);
});

test("exports.name assignments are CommonJS exports too", () => {
  const lib = {
    id: "lib.js",
    ext: "js",
    source: [
      "function helper() {",
      "  return 1;",
      "}",
      "exports.helper = helper;",
    ].join("\n"),
  };
  const extracted = symbols.extractSymbols(lib.source, "js");
  assert.equal(extracted.exports.cjs, 1);
  assert.equal(extracted.symbols.find((symbol) => symbol.name === "helper").exported, true);
});

test("a brace inside a regex literal does not end or extend a body", () => {
  const source = [
    "function closer() {",
    "  const close = /[}]/;",
    "  return close;",
    "}",
    "function opener() {",
    "  const open = /\\{/;",
    "  return open;",
    "}",
    "function last() {",
    "  return 3;",
    "}",
  ].join("\n");

  const extracted = symbols.extractSymbols(source, "js");
  const find = (name) => extracted.symbols.find((symbol) => symbol.name === name);
  assert.equal(find("closer").endLine, 4, "the regex `}` must not close the body at line 2");
  assert.equal(find("opener").endLine, 8, "the regex `{` must not swallow the next declarations");
  assert.equal(find("last").endLine, 11);
});

test("a brace inside a multi-line template literal does not move the body", () => {
  const source = [
    "function render() {",
    "  const text = `one {",
    "  two }",
    "  `;",
    "  return text;",
    "}",
    "function after() {",
    "  return 1;",
    "}",
  ].join("\n");

  const extracted = symbols.extractSymbols(source, "js");
  const find = (name) => extracted.symbols.find((symbol) => symbol.name === name);
  assert.equal(find("render").endLine, 6, "the template's braces are text, not blocks");
  assert.equal(find("after").endLine, 9);
});

test("a comment opened inside a body does not count its braces", () => {
  const source = [
    "function guarded() {",
    "  /* }",
    "     still a comment } */",
    "  return 1;",
    "}",
  ].join("\n");
  const extracted = symbols.extractSymbols(source, "js");
  assert.equal(extracted.symbols.find((symbol) => symbol.name === "guarded").endLine, 5);
});

test("one regex per symbol body, not one per candidate name", () => {
  const lib = {
    id: "lib.js",
    ext: "js",
    source: [
      "export function alpha() { return 1; }",
      "export function beta() { return 2; }",
      "export function gamma() { return 3; }",
    ].join("\n"),
  };
  const RealRegExp = global.RegExp;
  let constructed = 0;
  global.RegExp = new Proxy(RealRegExp, {
    construct(target, args) {
      constructed += 1;
      return new target(...args);
    },
  });
  try {
    constructed = 0;
    symbols.buildSymbolGraph([APP, lib], [{ from: "app.js", to: "lib.js" }]);
  } finally {
    global.RegExp = RealRegExp;
  }
  assert.ok(constructed <= 1, `one body is scanned once, not once per candidate (built ${constructed})`);
});

test("the dead export surface is gone", () => {
  const exported = Object.keys(symbols);
  for (const name of ["MAX_SOURCE_LINES", "MAX_BODY_LINES"]) {
    assert.equal(exported.includes(name), false, `${name} has no caller outside this module`);
  }
  for (const name of ["supported", "extractSymbols", "buildSymbolGraph", "callersOf", "isPartial"]) {
    assert.equal(exported.includes(name), true, `${name} is still used`);
  }
});
