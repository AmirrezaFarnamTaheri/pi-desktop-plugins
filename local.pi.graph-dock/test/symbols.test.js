"use strict";

/**
 * Symbol layer checks: declaration extraction per language, and the call-edge
 * matching that has to stay conservative (a wrong "who calls this" is worse than
 * no answer). All fixtures are inline strings — no filesystem, no parser.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const symbols = require("../shared/symbols.cjs");

const names = (extracted) => extracted.symbols.map((symbol) => symbol.name);
const find = (extracted, name) => extracted.symbols.find((symbol) => symbol.name === name);

test("extracts JS/TS functions, classes, methods and arrow functions", () => {
  const source = [
    "export function alpha(x) {",
    "  return x;",
    "}",
    "function beta() {",
    "  return 1;",
    "}",
    "export class Widget {",
    "  render() {",
    "    return 1;",
    "  }",
    "}",
    "export const gamma = () => 2;",
  ].join("\n");

  const extracted = symbols.extractSymbols(source, "ts");
  assert.deepEqual(names(extracted).sort(), ["Widget", "alpha", "beta", "gamma", "render"]);
  assert.equal(find(extracted, "alpha").kind, "function");
  assert.equal(find(extracted, "alpha").exported, true);
  assert.equal(find(extracted, "beta").exported, false);
  assert.equal(find(extracted, "Widget").kind, "class");
  assert.equal(find(extracted, "render").kind, "method");
  assert.equal(find(extracted, "gamma").kind, "arrow-fn");
  assert.equal(find(extracted, "alpha").line, 1);
  assert.equal(find(extracted, "alpha").endLine, 3, "alpha ends on its own brace, not inside beta");
});

test("extracts Python definitions with indentation-scoped bodies", () => {
  const source = [
    "def public_fn():",
    "    return 1",
    "",
    "def _private():",
    "    pass",
    "",
    "class Thing:",
    "    def method(self):",
    "        return 2",
  ].join("\n");

  const extracted = symbols.extractSymbols(source, "py");
  assert.deepEqual(names(extracted).sort(), ["Thing", "_private", "method", "public_fn"]);
  assert.equal(find(extracted, "public_fn").exported, true);
  assert.equal(find(extracted, "_private").exported, false);
  assert.equal(find(extracted, "method").kind, "method");
  assert.equal(find(extracted, "public_fn").endLine, 2, "the body ends at the first dedent");
});

test("extracts Go functions and types with export casing", () => {
  const source = ["package main", "", "func Exported() {", "}", "", "func hidden() {", "}", "", "type Config struct {", "}"].join("\n");
  const extracted = symbols.extractSymbols(source, "go");
  assert.deepEqual(names(extracted).sort(), ["Config", "Exported", "hidden"]);
  assert.equal(find(extracted, "Exported").exported, true);
  assert.equal(find(extracted, "hidden").exported, false);
  assert.equal(find(extracted, "Config").kind, "class");
});

test("extracts Rust functions and types, pub marks export", () => {
  const source = ["pub fn visible() {", "}", "", "fn hidden() {", "}", "", "pub struct State {", "}"].join("\n");
  const extracted = symbols.extractSymbols(source, "rs");
  assert.deepEqual(names(extracted).sort(), ["State", "hidden", "visible"]);
  assert.equal(find(extracted, "visible").exported, true);
  assert.equal(find(extracted, "hidden").exported, false);
});

test("unsupported extensions and hostile input yield no throw", () => {
  assert.deepEqual(symbols.extractSymbols("body { color: red }", "css").symbols, []);
  assert.deepEqual(symbols.extractSymbols("", "js").symbols, []);
  assert.doesNotThrow(() => symbols.extractSymbols("function ( { { { unbalanced", "js"));
  assert.doesNotThrow(() => symbols.extractSymbols(null, "js"));
});

/* ------------------------------------------------------------- call edges */

const APP = {
  id: "app.js",
  ext: "js",
  source: [
    "import { helper } from './util';",
    "export function run() {",
    "  return helper();",
    "}",
  ].join("\n"),
};

const UTIL = {
  id: "util.js",
  ext: "js",
  source: ["export function helper() {", "  return 1;", "}", ""].join("\n"),
};

test("a unique exported name called in an imported file makes an INFERRED edge", () => {
  const built = symbols.buildSymbolGraph([APP, UTIL], [{ from: "app.js", to: "util.js" }]);
  assert.equal(built.calls.length, 1);
  assert.deepEqual(built.calls[0], {
    from: "app.js#run",
    to: "util.js#helper",
    confidence: "INFERRED",
    line: 2,
  });
  assert.equal(built.stats.files, 2);
  assert.equal(built.stats.symbols, 2);
});

test("the same name exported by two imports is AMBIGUOUS, not guessed", () => {
  const other = { id: "other.js", ext: "js", source: "export function helper() {\n  return 2;\n}\n" };
  const built = symbols.buildSymbolGraph(
    [APP, UTIL, other],
    [{ from: "app.js", to: "util.js" }, { from: "app.js", to: "other.js" }],
  );
  assert.equal(built.calls.length, 2);
  assert.equal(built.calls.every((call) => call.confidence === "AMBIGUOUS"), true);
});

test("a local declaration shadows the import, so no edge is invented", () => {
  const shadow = {
    id: "app.js",
    ext: "js",
    source: [
      "import { helper } from './util';",
      "export function run(helper) {",
      "  return helper();",
      "}",
    ].join("\n"),
  };
  const built = symbols.buildSymbolGraph([shadow, UTIL], [{ from: "app.js", to: "util.js" }]);
  assert.equal(built.calls.some((call) => call.from === "app.js#run" && call.to === "util.js#helper"), false);
});

test("a renamed export is still reachable under the name callers see", () => {
  const renamed = {
    id: "util.js",
    ext: "js",
    source: [
      "function internal() {",
      "  return 1;",
      "}",
      "export { internal as helper };",
      "",
    ].join("\n"),
  };
  const built = symbols.buildSymbolGraph([APP, renamed], [{ from: "app.js", to: "util.js" }]);
  // The caller writes `helper()`; the body lives in `internal`, so the edge must
  // land on the declaration rather than be dropped for a missing name.
  assert.deepEqual(built.calls, [
    { from: "app.js#run", to: "util.js#internal", confidence: "INFERRED", line: 2 },
  ]);
});

test("files that are not imported are never call targets", () => {
  const built = symbols.buildSymbolGraph([APP, UTIL], []);
  assert.deepEqual(built.calls, []);
});

test("callersOf returns callers and callees for a known symbol", () => {
  const built = symbols.buildSymbolGraph([APP, UTIL], [{ from: "app.js", to: "util.js" }]);
  const target = symbols.callersOf(built, "util.js#helper");
  assert.equal(target.symbol.name, "helper");
  assert.deepEqual(target.callers.map((call) => call.id), ["app.js#run"]);
  assert.deepEqual(target.callees, []);

  const caller = symbols.callersOf(built, "app.js#run");
  assert.deepEqual(caller.callees.map((call) => call.id), ["util.js#helper"]);
  assert.equal(symbols.callersOf(built, "nope.js#nothing"), null);
});

test("caps are honoured and the skipped count stays honest", () => {
  const built = symbols.buildSymbolGraph([APP, UTIL, { id: "x.css", ext: "css", source: "a{}" }], [], {
    maxFiles: 1,
  });
  assert.equal(built.stats.files, 1);
  assert.equal(built.stats.skipped, 2);
});

test("a capped build reports partial coverage through isPartial", () => {
  const built = symbols.buildSymbolGraph([APP, UTIL], [], { maxSymbols: 1 });
  assert.equal(built.stats.truncated, true, "the builder reports the cap inside stats");
  // The response read a top-level `truncated`, which the builder never sets, so a
  // capped scan claimed to be complete. isPartial is the single place that knows.
  assert.equal(symbols.isPartial(false, built), true);
  assert.equal(symbols.isPartial(true, built), true);
  assert.equal(symbols.isPartial(true, null), true, "a truncated collection is enough on its own");
  assert.equal(symbols.isPartial(false, { stats: { truncated: false } }), false);
  assert.equal(symbols.isPartial(false, null), false);
  assert.equal(symbols.isPartial(false, { truncated: true }), true, "an older shape is still honoured");
});
