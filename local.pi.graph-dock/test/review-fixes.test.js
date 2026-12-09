"use strict";

/** Regressions for the symbol-layer findings in review. */

const test = require("node:test");
const assert = require("node:assert/strict");

const symbols = require("../shared/symbols.cjs");

const UTIL = { id: "util.js", ext: "js", source: "export function helper() {\n  return 1;\n}\n" };

test("two declarations of one name get distinct ids", () => {
  const built = symbols.buildSymbolGraph(
    [{ id: "app.js", ext: "js", source: "export class A {\n  render() {\n    return 1;\n  }\n}\nexport class B {\n  render() {\n    return 2;\n  }\n}\n" }],
    [],
  );
  const ids = built.symbols.filter((entry) => entry.name === "render").map((entry) => entry.id);
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, 2, `ids must differ: ${ids.join(", ")}`);
});

test("an aliased import still yields the call edge", () => {
  const app = {
    id: "app.js",
    ext: "js",
    source: [
      "import { helper as runHelper } from './util';",
      "export function run() {",
      "  return runHelper();",
      "}",
    ].join("\n"),
  };
  const built = symbols.buildSymbolGraph([app, UTIL], [{ from: "app.js", to: "util.js" }]);
  assert.deepEqual(
    built.calls.map((call) => `${call.from}->${call.to}:${call.confidence}`),
    ["app.js#run->util.js#helper:INFERRED"],
  );
});

test("a parameter shadows the import", () => {
  const app = {
    id: "app.js",
    ext: "js",
    source: [
      "import { helper } from './util';",
      "export function run(helper) {",
      "  return helper();",
      "}",
    ].join("\n"),
  };
  const built = symbols.buildSymbolGraph([app, UTIL], [{ from: "app.js", to: "util.js" }]);
  assert.deepEqual(built.calls, []);
});

test("a mention in a comment or string is not a call", () => {
  const app = {
    id: "app.js",
    ext: "js",
    source: [
      "import { helper } from './util';",
      "export function run() {",
      "  // helper() used to live here",
      "  const label = 'helper()';",
      "  return label;",
      "}",
    ].join("\n"),
  };
  const built = symbols.buildSymbolGraph([app, UTIL], [{ from: "app.js", to: "util.js" }]);
  assert.deepEqual(built.calls, []);
});

test("a real call in the body still produces the edge", () => {
  const app = {
    id: "app.js",
    ext: "js",
    source: ["import { helper } from './util';", "export function run() {", "  return helper();", "}"].join("\n"),
  };
  const built = symbols.buildSymbolGraph([app, UTIL], [{ from: "app.js", to: "util.js" }]);
  assert.equal(built.calls.length, 1);
});

test("privacy scan recognizes complete and unterminated private-key blocks and supported webhooks", () => {
  const privacy = require("../shared/privacy.cjs");
  const begin = "-----BEGIN " + "PRIVATE KEY-----";
  const end = "-----END " + "PRIVATE KEY-----";
  for (const input of [
    begin + "\nfixture-body\n" + end,
    begin + "\nfixture-body",
    "https://hooks.slack.com/services/fixture/a/b",
    "https://discord.com/api/webhooks/fixture/value",
    "https://discordapp.com/api/webhooks/fixture/value",
    "https://example.webhook.office.com/webhookb2/fixture",
  ]) {
    assert.equal(privacy.hasStrongSecret(input), true);
    assert.notEqual(privacy.redactSecrets(input).text, input);
  }
  assert.doesNotMatch(privacy.redactSecrets(begin + "\nfixture-body").text, /fixture-body/);
});

test("repeated URL prefixes do not cause repeated suffix scans", () => {
  const privacy = require("../shared/privacy.cjs");
  const input = "https://".repeat(32768);
  const started = performance.now();
  assert.equal(privacy.hasStrongSecret(input), false);
  assert.ok(performance.now() - started < 2500, "bounded 256 KiB privacy scan must not stall for seconds");
});
