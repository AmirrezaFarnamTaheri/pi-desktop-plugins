"use strict";

/**
 * Graph scanner checks, offline: specifier extraction, resolution to project
 * files, and the working-tree state mapping. A tiny fixture project is written
 * to a temp folder so the walk and the resolver are exercised for real.
 *
 * Markdown files are part of this graph — a document that names code is evidence
 * a reader will follow — so a `.md` file is a node with `docs: true` and its
 * references are `kind: "citation"` edges. The walk test below pins that.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { __internals } = require("../main");
const { specifiersOf, changeState, buildGraph } = __internals;

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-"));
  const write = (rel, body) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf8");
  };
  write("src/app.ts", "import { run } from './run';\nimport x from '../lib/util';\nimport fs from 'node:fs';\n");
  write("src/run.ts", "import { helper } from '@/lib/util';\nexport const run = () => helper();\n");
  write("lib/util.ts", "export const helper = () => 1;\n");
  write("src/deep/index.ts", "import '../../lib/util';\n");
  write("README.md", "# not source\n");
  write("node_modules/pkg/index.js", "module.exports = 1;\n");
  return root;
}

test("import specifiers are extracted from JS/TS", () => {
  const specs = specifiersOf(
    "import a from './a';\nimport { b } from \"../b\";\nconst c = require('./c');\nconst d = await import('./d');\nexport * from './e';\n",
    ".ts",
  );
  assert.deepEqual(specs.sort(), ["./a", "../b", "./c", "./d", "./e"].sort());
});

test("python relative imports are extracted", () => {
  const specs = specifiersOf("from .utils import thing\nfrom ..pkg.mod import other\nimport os\n", ".py");
  assert.deepEqual(specs, [".utils", "..pkg.mod"]);
});

test("the walk skips vendored and hidden directories, but keeps documentation", () => {
  const root = fixture();
  try {
    const graph = buildGraph(root);
    const ids = graph.nodes.map((node) => node.id).sort();
    assert.deepEqual(ids, ["README.md", "lib/util.ts", "src/app.ts", "src/deep/index.ts", "src/run.ts"]);
    assert.equal(graph.nodes.some((node) => node.id.startsWith("node_modules")), false);
    // Reversal of the old contract. This test used to assert there were no `.md`
    // nodes at all; the graph now carries documentation, because a README that
    // names code ("the retry logic lives in `src/net/retry.rs:42`") is evidence of
    // a dependency a reader will follow. The two marks that keep that honest: a
    // markdown file is a node with `docs: true`, and every edge it creates carries
    // `kind: "citation"`, so the analyses that reason about imports can — and do —
    // leave it out (see shared/analysis.cjs).
    const readme = graph.nodes.find((node) => node.id === "README.md");
    assert.ok(readme, "documentation is a node");
    assert.equal(readme.docs, true, "marked so code and docs are distinguishable");
    assert.equal(readme.ext, "md");
    assert.equal(graph.edges.some((edge) => edge.from === "README.md"), false, "a README naming nothing has no edges");
    assert.equal(graph.nodes.filter((node) => node.docs).length, 1);
    assert.deepEqual(graph.unsupportedLanguages, [], "markdown is handled, not an unsupported language");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("relative, extensionless, index and @/ imports all resolve", () => {
  const root = fixture();
  try {
    const graph = buildGraph(root);
    const edges = graph.edges.map((edge) => `${edge.from}->${edge.to}`).sort();
    assert.ok(edges.includes("src/app.ts->src/run.ts"), "extensionless relative");
    assert.ok(edges.includes("src/app.ts->lib/util.ts"), "../ relative");
    assert.ok(edges.includes("src/run.ts->lib/util.ts"), "@/ alias");
    assert.ok(edges.includes("src/deep/index.ts->lib/util.ts"), "parent traversal");
    assert.equal(edges.some((edge) => edge.includes("node:fs")), false, "built-ins are not nodes");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("package imports are counted, not drawn", () => {
  const root = fixture();
  try {
    const graph = buildGraph(root);
    assert.ok(graph.external >= 0);
    assert.equal(
      graph.edges.some((edge) => edge.to.includes("node_modules")),
      false,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("node ids are project-relative and groups are top-level folders", () => {
  const root = fixture();
  try {
    const graph = buildGraph(root);
    for (const node of graph.nodes) {
      assert.equal(node.id.startsWith(root), false, "no absolute paths in ids");
      assert.equal(node.id.includes("\\"), false, "ids use forward slashes");
    }
    const app = graph.nodes.find((node) => node.id === "src/app.ts");
    assert.equal(app.group, "src");
    assert.equal(app.dir, "src");
    assert.equal(app.ext, "ts");
    assert.ok(app.loc > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("git porcelain codes map to one change state", () => {
  assert.equal(changeState("??"), "untracked");
  assert.equal(changeState(" M"), "modified");
  assert.equal(changeState("M "), "modified");
  assert.equal(changeState("A "), "added");
  assert.equal(changeState(" D"), "deleted");
  assert.equal(changeState("R "), "renamed");
  assert.equal(changeState("UU"), "conflict");
  assert.equal(changeState("  "), null);
});


test("Graph Dock uses the shared host appearance and has Chinese localization for core view labels", () => {
  const html = require("node:fs").readFileSync(require("node:path").join(__dirname, "../views/index.html"), "utf8");
  assert.match(html, /appearance-boot\.js/);
  assert.match(html, /__appearance\.onLocaleChange/);
  assert.match(html, /:root\[data-theme="dark"\]/);
  assert.match(html, /"Project overview":"项目总览"/);
  assert.match(html, /data-i18n="Working tree"/);
});

test("scanner excludes sensitive paths, strong credential contents and malformed UTF-8 from source evidence", () => {
  const root = fixture();
  try {
    fs.mkdirSync(path.join(root, "secrets"));
    fs.writeFileSync(path.join(root, "secrets", "private.js"), "export const confidential = 1;");
    fs.writeFileSync(path.join(root, "credentials.js"), "export const credential = 1;");
    fs.writeFileSync(path.join(root, "token.js"), "const value = 'sk-" + "A".repeat(32) + "';\nimport './src/app';");
    fs.writeFileSync(path.join(root, "invalid.js"), Buffer.from([0xff, 0x00, 0xfe]));
    const graph = buildGraph(root, { captureSymbols: true });
    assert.ok(!graph.nodes.some(n => n.id === "secrets/private.js" || n.id === "credentials.js"));
    assert.ok(!graph.symbolSources.some(n => ["token.js", "invalid.js"].includes(n.id)));
    assert.ok(!graph.edges.some(e => ["token.js", "invalid.js"].includes(e.from)));
    assert.ok(graph.scanDiagnostics.credentialContent >= 1);
    assert.ok(graph.scanDiagnostics.invalidText >= 1);
    assert.equal(graph.partial, true);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test("scanner has deterministic traversal and reports aggregate source budget omissions", () => {
  const root = fixture();
  try {
    const first = buildGraph(root, { maxInputBytes: 64 });
    const second = buildGraph(root, { maxInputBytes: 64 });
    assert.deepEqual(first.nodes.map(n => n.id), second.nodes.map(n => n.id));
    assert.ok(first.scanDiagnostics.inputBytes <= 64);
    assert.ok(first.scanDiagnostics.budgetSkipped > 0);
    assert.equal(first.partial, true);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test("panel graph requests cannot select a different workspace root", async () => {
  const root = fixture(), other = fixture();
  const old = globalThis.pi;
  globalThis.pi = { workspace: { get: async () => ({ path: root }) } };
  try {
    const result = await require("../main").onPanelInvoke("graph.data", { root: other });
    assert.equal(result.ok, false);
    assert.match(result.error, /workspace/i);
  } finally {
    globalThis.pi = old;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(other, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("ordinary excluded implementation directories do not falsely mark an otherwise complete scan as partial", () => {
  const root = fixture();
  try {
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, ".git", "config"), "fixture");
    const graph = buildGraph(root);
    assert.equal(graph.partial, false);
    assert.equal(graph.scanDiagnostics.pathSkipped, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test("reveal refuses an alias that points outside the verified workspace", async () => {
  const root = fixture(), other = fixture();
  const old = globalThis.pi;
  const revealed = [];
  globalThis.pi = { workspace: { get: async () => ({ path: root }) }, fs: { reveal: async file => revealed.push(file) } };
  try {
    fs.symlinkSync(other, path.join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    const result = await require("../main").onPanelInvoke("graph.reveal", { root, path: "alias/README.md" });
    assert.equal(result.ok, false);
    assert.equal(revealed.length, 0);
  } finally {
    globalThis.pi = old;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(other, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
