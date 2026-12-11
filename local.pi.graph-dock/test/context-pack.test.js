"use strict";

/**
 * The `context_pack` agent tool, driven through a stub host.
 *
 * Every case here is offline: a temporary workspace tree, a fake `pi` object that
 * answers `workspace.get()` and collects `registerTool`, and the real tool.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const chunker = require("../shared/chunk.cjs");
const plugin = require("../main");

const tools = new Map();

const APP = [
  "import { retry } from './retry';",
  "import { log } from './log';",
  "",
  "export function main(argv) {",
  "  log('start');",
  "  return retry(argv, 3);",
  "}",
  "",
].join("\n");

const HOUSEKEEPING = "Housekeeping notes about the build pipeline and the release checklist. ".repeat(18);
const RETRY_BODY = "When the retry budget expires, back off and retry with jitter. ".repeat(18);
const TOPICS = ["# Notes", "", HOUSEKEEPING, "", "## Retry policy", "", RETRY_BODY].join("\n");

function stubHost(root) {
  globalThis.pi = {
    workspace: { get: async () => (root ? { path: root } : null) },
    commands: { register: async () => {}, unregister: async () => {} },
    agent: {
      registerTool: async (tool) => {
        tools.set(tool.name, tool);
      },
      unregisterTool: async (name) => {
        tools.delete(name);
      },
    },
    ui: { revealView: async () => {} },
  };
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-pack-"));
  const write = (relative, body) => {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, "utf8");
  };
  write("src/app.js", APP);
  write("notes/topics.md", TOPICS);
  return root;
}

async function loadTool(root) {
  tools.clear();
  stubHost(root);
  await plugin.onLoad();
  const tool = tools.get("context_pack");
  assert.ok(tool, "context_pack is registered at load");
  return tool;
}

/** Unload first (it needs the stubbed host), then drop the tree. */
async function settle(root) {
  await plugin.onUnload();
  delete globalThis.pi;
  tools.clear();
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function chunkCountOfFile(root, relative) {
  return chunker.chunkText(fs.readFileSync(path.join(root, relative), "utf8")).chunks.length;
}

/** The first block of the packed text, i.e. the highest-ranked chunk. */
function firstBlock(text) {
  const at = text.indexOf("\n--- ");
  return at < 0 ? text : text.slice(0, at);
}

/* --------------------------------------------------------------- registration */

test("the tool is registered, and the manifest advertises the same surface", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    assert.equal(tool.name, "context_pack");
    assert.equal(tool.risk, "medium");
    assert.equal(typeof tool.execute, "function");
    assert.deepEqual(tool.schema.required, ["paths"]);
    assert.deepEqual(Object.keys(tool.schema.properties).sort(), ["budgetChars", "paths", "query"]);
    assert.equal(tool.schema.properties.paths.type, "array");

    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
    const declared = manifest.contributes.agentTools.find((entry) => entry.name === "context_pack");
    assert.ok(declared, "the manifest declares context_pack");
    assert.deepEqual(declared.schema, tool.schema, "the manifest schema mirrors the registered one");
    assert.ok(manifest.permissions.includes("agent.tool.register"), "the tool surface is a declared permission");
    assert.match(manifest.i18n.en.safetyNotes, /under the workspace root only/, "safety note names the boundary");
  } finally {
    await settle(root);
  }
});

/* --------------------------------------------------------------------- spans */

test("returns span-carrying chunks with a citation header for each", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["src/app.js"] });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.root, path.resolve(root));
    assert.equal(result.budgetChars, 12000, "the default budget");
    assert.equal(result.query, "");
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].path, "src/app.js", "paths are workspace-relative and slash-separated");

    const chunk = result.files[0].chunks[0];
    for (const key of ["id", "index", "startByte", "endByte", "startLine", "endLine", "heading", "chars"]) {
      assert.ok(key in chunk, `chunk carries ${key}`);
    }
    assert.equal(chunk.startByte, 0);
    assert.equal(chunk.startLine, 1);
    assert.equal(chunk.heading, null, "a source file has no markdown heading");
    assert.equal(chunk.chars, chunk.endByte - chunk.startByte, "ASCII: characters and bytes agree");

    assert.ok(
      result.text.startsWith(`--- src/app.js [bytes ${chunk.startByte}-${chunk.endByte}]\n`),
      `header is the first line: ${JSON.stringify(result.text.slice(0, 80))}`,
    );
    assert.ok(result.text.includes("export function main"));
    assert.equal(result.usedChars, result.text.length, "usedChars is what the caller actually receives");
    assert.equal(result.included, 1);
    assert.equal(result.omitted, 0);
    assert.equal(result.truncated, false);
  } finally {
    await settle(root);
  }
});

test("a chunk's span slices the file it came from", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["notes/topics.md"] });
    assert.equal(result.ok, true, result.error);

    const bytes = fs.readFileSync(path.join(root, "notes/topics.md"));
    const joined = [];
    for (const chunk of result.files[0].chunks) {
      const slice = bytes.subarray(chunk.startByte, chunk.endByte).toString("utf8");
      assert.equal(Buffer.byteLength(slice, "utf8"), chunk.endByte - chunk.startByte);
      joined.push(slice);
    }
    // Every returned span is real text from the file, and a heading is attached.
    assert.ok(joined.some((slice) => slice.includes("Housekeeping notes")));
    assert.ok(result.files[0].chunks.some((chunk) => chunk.heading !== null));
  } finally {
    await settle(root);
  }
});

/* --------------------------------------------------------------- containment */

test("refuses a path outside the workspace and names it", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const outside = ["../outside.txt", path.join(os.tmpdir(), "graphdock-not-in-workspace.txt")];

    for (const requested of outside) {
      const result = await tool.execute({ paths: [requested] });
      assert.equal(result.ok, false);
      assert.match(result.error, /outside the workspace root/);
      assert.ok(result.error.includes(requested), `the error names the path it refused: ${result.error}`);
    }

    // One good path does not launder a bad one: chunks returned under a refused
    // request would look like the caller asked for that file.
    const mixed = await tool.execute({ paths: ["src/app.js", "../outside.txt"] });
    assert.equal(mixed.ok, false);
    assert.ok(mixed.error.includes("../outside.txt"));
  } finally {
    await settle(root);
  }
});

/* -------------------------------------------------------------------- ranking */

test("ranking puts the query-matching chunk first", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);

    const plain = await tool.execute({ paths: ["notes/topics.md"] });
    assert.equal(plain.ok, true, plain.error);
    assert.match(firstBlock(plain.text), /Housekeeping notes/, "no query: document order");
    const ranked = await tool.execute({ paths: ["notes/topics.md"], query: "retry jitter" });
    assert.equal(ranked.ok, true, ranked.error);
    assert.equal(ranked.query, "retry jitter");
    assert.match(firstBlock(ranked.text), /retry/i, "the chunk that mentions the query comes first");
    assert.notEqual(
      ranked.files[0].chunks[0].id,
      plain.files[0].chunks[0].id,
      "ranking moved a different chunk to the front",
    );
    assert.ok(ranked.files[0].chunks[0].startByte > plain.files[0].chunks[0].startByte);

    // A query the first chunk does answer leaves document order alone.
    const samechunk = await tool.execute({ paths: ["notes/topics.md"], query: "housekeeping" });
    assert.equal(samechunk.ok, true, samechunk.error);
    assert.equal(samechunk.files[0].chunks[0].id, plain.files[0].chunks[0].id);
  } finally {
    await settle(root);
  }
});

/* --------------------------------------------------------------------- budget */

test("the budget is respected and omitted is honest", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const total = chunkCountOfFile(root, "notes/topics.md");
    assert.ok(total > 1, "the fixture needs more than one chunk");

    const result = await tool.execute({ paths: ["notes/topics.md"], budgetChars: 1300 });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.budgetChars, 1300);
    assert.ok(result.usedChars <= 1300, `usedChars ${result.usedChars} <= budget`);
    assert.equal(result.usedChars, result.text.length);
    assert.equal(result.included, result.files[0].chunks.length);
    assert.equal(result.included + result.omitted, total, "every chunk is either included or counted as omitted");
    assert.ok(result.omitted > 0, "the budget dropped something");
    assert.equal(result.truncated, true, "a dropped chunk is a truncation");
    assert.ok(result.text.length > 0, "never ok with an empty pack");
  } finally {
    await settle(root);
  }
});

test("a budget too small for the smallest chunk fails with a stated reason", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["src/app.js"], budgetChars: 10 });
    assert.equal(result.ok, false);
    assert.match(result.error, /cannot fit/);
    assert.match(result.error, /budgetChars/);
    assert.equal(result.text, undefined, "a failure carries no half-built text");
  } finally {
    await settle(root);
  }
});

test("budgetChars is clamped to the documented cap", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["src/app.js"], budgetChars: 10_000_000 });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.budgetChars, 40000);
  } finally {
    await settle(root);
  }
});

/* ------------------------------------------------------------------ refusals */

test("fails cleanly when every file is over the read limit", async () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(300_000), "utf8");
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["big.txt"] });

    assert.equal(result.ok, false);
    assert.ok(result.error.includes("big.txt"), "the error names the file");
    assert.match(result.error, /read limit/);
    assert.equal(result.files, undefined);
  } finally {
    await settle(root);
  }
});

test("fails cleanly with no workspace and with no paths", async () => {
  const root = fixture();
  try {
    stubHost(null);
    await plugin.onLoad();
    const tool = tools.get("context_pack");
    const noWorkspace = await tool.execute({ paths: ["src/app.js"] });
    assert.equal(noWorkspace.ok, false);
    assert.match(noWorkspace.error, /No verified workspace/);

    stubHost(root);
    const empty = await tool.execute({ paths: [] });
    assert.equal(empty.ok, false);
    assert.match(empty.error, /non-empty array/);
    const junk = await tool.execute({ paths: [42, "", null] });
    assert.equal(junk.ok, false);
  } finally {
    await settle(root);
  }
});

/* ------------------------------------------------------------- de-duplication */

test("the same file requested twice is returned once", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const once = await tool.execute({ paths: ["notes/topics.md"], budgetChars: 40000 });
    const twice = await tool.execute({ paths: ["notes/topics.md", "notes/topics.md"], budgetChars: 40000 });

    assert.equal(twice.ok, true, twice.error);
    assert.equal(twice.files.length, 1, "one file, not two");
    assert.deepEqual(
      twice.files[0].chunks.map((chunk) => chunk.id),
      once.files[0].chunks.map((chunk) => chunk.id),
    );
    const ids = twice.files[0].chunks.map((chunk) => chunk.id);
    assert.equal(new Set(ids).size, ids.length, "no duplicated provenance id");
    assert.equal(twice.usedChars, once.usedChars, "the duplicate did not spend budget");
  } finally {
    await settle(root);
  }
});

test("several files keep their own spans and their own order", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["src/app.js", "notes/topics.md"], budgetChars: 40000 });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.files.map((file) => file.path), ["src/app.js", "notes/topics.md"]);
    assert.ok(result.text.indexOf("--- src/app.js") < result.text.indexOf("--- notes/topics.md"), "blocks follow file order");
  } finally {
    await settle(root);
  }
});

test("identical contents in different requested files retain both paths and spans", async () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, "src/copy.js"), APP, "utf8");
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["src/app.js", "src/copy.js", "src/app.js"], budgetChars: 40000 });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.files.map((file) => file.path), ["src/app.js", "src/copy.js"]);
    for (const file of result.files) {
      assert.equal(file.chunks[0].startByte, 0);
      assert.equal(file.chunks[0].endByte, Buffer.byteLength(APP));
      assert.ok(result.text.includes("--- " + file.path + " [bytes "));
    }
    assert.equal(result.included, 2);
    assert.equal(result.usedChars, result.text.length);
  } finally {
    await settle(root);
  }
});

test("refuses a workspace symlink or junction to an external directory", async () => {
  const root = fixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "graphdock-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "private.txt"), "outside-test-data");
    fs.symlinkSync(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["src/app.js", "linked/private.txt"] });
    assert.equal(result.ok, false);
    assert.match(result.error, /outside the workspace root/);
    assert.ok(result.error.includes("linked/private.txt"));
    assert.equal(result.text, undefined);
  } finally {
    await settle(root);
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("an internal directory link retains its requested attribution", async () => {
  const root = fixture();
  try {
    fs.symlinkSync(path.join(root, "src"), path.join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["alias/app.js"], budgetChars: 40000 });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.files.map((file) => file.path), ["alias/app.js"]);
  } finally {
    await settle(root);
  }
});

test("reports missing files when other files are successfully packed", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["src/app.js", "missing.js"] });
    assert.equal(result.ok, true);
    assert.equal(result.truncated, true);
    assert.ok(result.skippedFiles.some(entry => entry.path === "missing.js"));
  } finally { await settle(root); }
});

test("rejects malformed UTF-8 rather than returning invalid byte spans", async () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, "bad.txt"), Buffer.from([0xff, 0xfe, 0x80]));
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["bad.txt"] });
    assert.equal(result.ok, false);
  } finally { await settle(root); }
});

test("does not return sensitive workspace configuration", async () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, ".env"), "PASSWORD=synthetic-test-value");
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: [".env"] });
    assert.equal(result.ok, false);
  } finally { await settle(root); }
});

test("rejects requests exceeding the aggregate path limit", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: Array.from({length: 1000}, (_, i) => "missing-" + i + ".js").concat("src/app.js") });
    assert.equal(result.ok, false);
    assert.match(result.error, /limit/i);
  } finally { await settle(root); }
});

test("sensitive canonical targets cannot be read through an innocuous alias", async () => {
  const root = fixture();
  try {
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, ".git", "config"), "synthetic private config");
    fs.symlinkSync(path.join(root, ".git"), path.join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["alias/config"] });
    assert.equal(result.ok, false);
  } finally { await settle(root); }
});

test("valid UTF-8 BOM and multibyte offsets preserve exact original bytes", async () => {
  const root = fixture();
  try {
    const source = "\uFEFFUnicode: café 🌿\r\n";
    fs.writeFileSync(path.join(root, "unicode.txt"), source);
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["unicode.txt"] });
    assert.equal(result.ok, true);
    assert.equal(result.files[0].chunks[0].endByte, Buffer.byteLength(source));
  } finally { await settle(root); }
});

test("supports cancellation before opening any workspace files", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["src/app.js"] }, { signal: AbortSignal.abort() });
    assert.equal(result.ok, false);
    assert.match(result.error, /cancel/i);
  } finally { await settle(root); }
});

test("reports per-file provenance including a source digest and budget omissions", async () => {
  const root = fixture();
  try {
    const tool = await loadTool(root);
    const result = await tool.execute({ paths: ["src/app.js", "notes/topics.md", "missing.js"], budgetChars: 40000 });
    assert.equal(result.ok, true);
    assert.equal(result.fileResults.length, 3);
    const app = result.fileResults.find(entry => entry.path === "src/app.js");
    assert.equal(app.sourceHash, require("node:crypto").createHash("sha256").update(APP, "utf8").digest("hex"));
    assert.ok(app.included > 0);
    assert.equal(result.fileResults.find(entry => entry.path === "missing.js").status, "skipped");
  } finally { await settle(root); }
});
