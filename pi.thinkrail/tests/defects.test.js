"use strict";

// Failing-first regression tests for the pi.thinkrail real-host report.
// Each `it` pins one defect from reports/pi.thinkrail.md.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const plugin = require("../main.js");
const { SPEC_TOOLS, scaffoldBody } = require("../lib/tools/spec-tools.js");
const { buildGraph, graphSlice } = require("../lib/spec/index.js");
const { parseFile, updateFrontmatterText } = require("../lib/spec/parse.js");
const { SpecIndex } = require("../lib/spec/store.js");
const { grepSpecs, MAX_GREP_LIMIT } = require("../lib/spec/query.js");
const { setLocale } = require("../lib/messages.js");
const { indexFor, resetIndexes } = require("../lib/tools/shared.js");
const { pathToFileURL } = require("node:url");

function findTool(name) {
  return SPEC_TOOLS.find((t) => t.name === name);
}

function specText(id, title, type = "module-design") {
  return ["---", `id: ${id}`, `type: ${type}`, `title: ${title}`, "---", "", "## Body", ""].join("\n");
}

function missing(rel) {
  const error = new Error(`ENOENT: no such file or directory, open '${rel}'`);
  error.code = "ENOENT";
  return error;
}

/** In-memory workspace with the app-shaped fs facade (PluginFileEntry objects). */
function createWorkspace(seed) {
  const files = new Map(Object.entries(seed));
  const meta = new Map();
  const unreadable = new Set();
  let clock = 1000;

  const statOf = (rel) => {
    if (!files.has(rel)) throw missing(rel);
    const entry = meta.get(rel);
    if (entry) return entry;
    const content = files.get(rel);
    return { size: content.length, mtimeMs: clock, ctimeMs: clock };
  };

  const listOf = (dir) => {
    const prefix = dir === "" ? "" : `${dir}/`;
    const entries = [];
    const subdirs = new Set();
    for (const rel of files.keys()) {
      if (!rel.startsWith(prefix)) continue;
      const rest = rel.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) {
        const info = statOf(rel);
        entries.push({ name: rest, path: rel, isDirectory: false, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs });
      } else {
        const name = rest.slice(0, slash);
        if (subdirs.has(name)) continue;
        subdirs.add(name);
        entries.push({ name, path: `${prefix}${name}`, isDirectory: true });
      }
    }
    return entries;
  };

  const fio = {
    glob: async () => [...files.keys()],
    list: async (dir) => listOf(dir ?? ""),
    stat: async (rel) => statOf(rel),
    readText: async (rel) => {
      if (unreadable.has(rel)) {
        const error = new Error(`EACCES: permission denied, open '${rel}'`);
        error.code = "EACCES";
        throw error;
      }
      if (!files.has(rel)) throw missing(rel);
      return files.get(rel);
    },
    writeText: async (rel, content) => {
      clock += 1;
      files.set(rel, content);
      meta.delete(rel);
    },
    remove: async (rel) => {
      files.delete(rel);
      meta.delete(rel);
    },
    writeIfAbsent: async (rel, content) => {
      if (files.has(rel)) return false;
      clock += 1;
      files.set(rel, content);
      meta.delete(rel);
      return true;
    },
  };

  return { files, meta, unreadable, fio, statOf };
}

function hostFor(workspace) {
  return {
    app: { getLocale: async () => "en" },
    agent: { registerTool: async () => {}, unregisterTool: async () => {} },
    commands: { register: async () => {}, unregister: async () => {} },
    ui: { showToast: async () => {} },
    workspace: { get: async () => ({ path: "/tmp/thinkrail-defects" }) },
    fs: workspace.fio,
  };
}

async function withHost(host, run) {
  const prev = globalThis.pi;
  globalThis.pi = host;
  try {
    return await run();
  } finally {
    globalThis.pi = prev;
  }
}

describe("pi.thinkrail defects from the real-host report", () => {
  // Defect 1 (P2): both commands were silent because `ui.showToast` needs `notify`.
  it("declares the notify permission and surfaces a refused toast instead of swallowing it", async () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../manifest.json"), "utf8"));
    assert.ok(
      manifest.permissions.includes("notify"),
      "main.js calls pi.ui.showToast, which the host gate-keeps behind the `notify` permission",
    );

    const commands = new Map();
    const host = {
      app: { getLocale: async () => "en" },
      agent: { registerTool: async () => {}, unregisterTool: async () => {} },
      commands: { register: async (c) => commands.set(c.id, c), unregister: async (id) => commands.delete(id) },
      ui: {
        showToast: async () => {
          throw new Error('ui.showToast requires the "notify" permission');
        },
      },
      workspace: { get: async () => ({ path: "/tmp/thinkrail-defects" }) },
      fs: createWorkspace({}).fio,
    };

    const warnings = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (message) => warnings.push(String(message));
    console.log = () => {};
    try {
      await withHost(host, async () => {
        await plugin.onLoad();
        await commands.get("thinkrail.open").run();
      });
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
      plugin.__test.resetHint();
    }
    assert.equal(warnings.length, 1, "a refused toast must be reported, not silently dropped");
    assert.match(warnings[0], /notify/);
  });

  // Defect 2 (P2): `addList: {"depends-on": "root-goal"}` wrote one entry per character.
  it("refuses a string addList instead of splitting it into characters", async () => {
    const text = specText("mod-a", "Module A");
    const refused = updateFrontmatterText(text, { addList: { "depends-on": "root-goal" } });
    assert.equal(typeof refused.error, "string");
    assert.match(refused.error, /array/i);
    assert.equal(refused.content, undefined, "a refused edit must not produce file content");

    const removeRefused = updateFrontmatterText(text, { removeList: { tags: "core" } });
    assert.match(removeRefused.error, /array/i);

    const accepted = updateFrontmatterText(text, { addList: { "depends-on": ["root-goal"] } });
    assert.equal(parseFile(accepted.content).frontmatter["depends-on"].join(","), "root-goal");
  });

  it("leaves the spec file untouched when spec_update gets a string addList", async () => {
    const workspace = createWorkspace({ "docs/a/SPEC.md": specText("mod-a", "Module A") });
    const result = await withHost(hostFor(workspace), () =>
      findTool("spec_update").execute(
        { id: "mod-a", addList: { "depends-on": "root-goal" } },
        { sessionId: "s-addlist-string" },
      ),
    );
    assert.match(result.error, /array/i);
    assert.equal(workspace.files.get("docs/a/SPEC.md"), specText("mod-a", "Module A"), "the file must not be rewritten");
  });

  // Defect 3 (P2): `set: {title: {nested: 1}}` wrote a YAML map the reader then dropped.
  it("refuses non-scalar values for scalar fields", async () => {
    const text = specText("mod-a", "Module A");
    const refused = updateFrontmatterText(text, { set: { title: { nested: 1 } } });
    assert.match(refused.error, /scalar/i);
    assert.equal(refused.content, undefined);

    const arrayRefused = updateFrontmatterText(text, { set: { status: ["active"] } });
    assert.match(arrayRefused.error, /scalar/i);

    const accepted = updateFrontmatterText(text, { set: { title: "Renamed", status: "active" } });
    const fm = parseFile(accepted.content).frontmatter;
    assert.equal(fm.title, "Renamed");
    assert.equal(fm.status, "active");
  });

  // Defect 4 (P3): a same-size edit with a restored mtime left the cached graph stale.
  it("re-reads a spec when only ctime moved", async () => {
    const before = specText("mod-a", "Module B");
    const after = specText("mod-a", "module Z");
    assert.equal(before.length, after.length, "the fixture edit keeps the file size");

    const workspace = createWorkspace({ "docs/a/SPEC.md": before });
    workspace.meta.set("docs/a/SPEC.md", { size: before.length, mtimeMs: 5000, ctimeMs: 9000 });

    const index = new SpecIndex("ctime-root", workspace.fio);
    const first = await index.graph();
    assert.equal(first.nodes.get("mod-a").title, "Module B");

    workspace.files.set("docs/a/SPEC.md", after);
    workspace.meta.set("docs/a/SPEC.md", { size: after.length, mtimeMs: 5000, ctimeMs: 9500 });

    const second = await index.graph();
    assert.equal(second.nodes.get("mod-a").title, "module Z");
  });

  // Defect 4 again, on a host that exposes only size+mtime (the app-shaped list entry):
  // a bounded graph slice must still see a same-size edit whose mtime was restored.
  it("spec_graph sees a same-size edit even when the host reports no ctime", async () => {
    const before = specText("mod-a", "Module B");
    const workspace = createWorkspace({ "docs/a/SPEC.md": before });
    workspace.meta.set("docs/a/SPEC.md", { size: before.length, mtimeMs: 5000 });
    const session = { sessionId: "s-stale-graph" };

    await withHost(hostFor(workspace), async () => {
      const first = await findTool("spec_graph").execute({ root: "mod-a", direction: "neighbors" }, session);
      assert.match(first.content, /Module B/);

      const after = specText("mod-a", "module Z");
      workspace.files.set("docs/a/SPEC.md", after);
      workspace.meta.set("docs/a/SPEC.md", { size: after.length, mtimeMs: 5000 });

      const second = await findTool("spec_graph").execute({ root: "mod-a", direction: "neighbors" }, session);
      assert.match(second.content, /module Z/);
    });
  });

  // Defect 5 (P3): a cached scan hid an unreadable spec, so spec_validate claimed completeness.
  it("reports an incomplete index when a spec becomes unreadable", async () => {
    const workspace = createWorkspace({
      "docs/a/SPEC.md": specText("mod-a", "Module A"),
      "docs/b/SPEC.md": specText("mod-b", "Module B"),
    });
    const session = { sessionId: "s-unreadable-spec" };

    await withHost(hostFor(workspace), async () => {
      const first = await findTool("spec_validate").execute({}, session);
      assert.match(first.content, /\[thinkrail-state\] specs=2/);

      workspace.unreadable.add("docs/b/SPEC.md");
      const second = await findTool("spec_validate").execute({}, session);
      assert.match(String(second.error ?? ""), /incomplete/i);
      assert.equal(second.content, undefined, "an incomplete scan must not report a valid graph");
    });
  });

  // Defect 6 (P3): `edge: "covers"` leaked a raw TypeError.
  it("refuses an out-of-enum edge with a readable error", async () => {
    const graph = buildGraph([
      { path: "docs/a/SPEC.md", frontmatter: { id: "mod-a", type: "module-design", title: "A" } },
    ]);
    assert.throws(
      () => graphSlice(graph, { root: "mod-a", direction: "neighbors", edge: "covers" }),
      /Unknown edge kind "covers"/,
    );

    const workspace = createWorkspace({ "docs/a/SPEC.md": specText("mod-a", "Module A") });
    const result = await withHost(hostFor(workspace), () =>
      findTool("spec_graph").execute(
        { root: "mod-a", direction: "neighbors", edge: "covers" },
        { sessionId: "s-bad-edge" },
      ),
    );
    assert.match(result.error, /`edge` to be one of/);
  });

  // Defect 7 (P3): ids containing spaces or newlines were accepted.
  it("refuses ids with spaces or newlines and accepts a plain id", async () => {
    const workspace = createWorkspace({});
    await withHost(hostFor(workspace), async () => {
      const badId = await findTool("spec_create").execute(
        { path: "docs/new/SPEC.md", id: "id with space\nand newline", type: "task-spec", title: "T" },
        { sessionId: "s-bad-id" },
      );
      assert.match(badId.error, /`id`/);
      assert.equal(workspace.files.has("docs/new/SPEC.md"), false, "nothing is written for a refused id");

      const goodId = await findTool("spec_create").execute(
        { path: "docs/new/SPEC.md", id: "mod.v2_part:1", type: "task-spec", title: "T" },
        { sessionId: "s-good-id" },
      );
      assert.match(goodId.content, /Created docs\/new\/SPEC.md/);
    });
  });

  // Defect 8 (P3): a missing exec context leaked `Cannot read properties of undefined`.
  it("does not leak a TypeError when the host omits the exec context", async () => {
    const workspace = createWorkspace({ "docs/a/SPEC.md": specText("mod-a", "Module A") });
    await withHost(hostFor(workspace), async () => {
      const validate = await findTool("spec_validate").execute({}, undefined);
      assert.match(validate.content, /\[thinkrail-state\] specs=1/);

      const grep = await findTool("spec_grep").execute({ pattern: "Module A" });
      assert.match(grep.content, /1 match/);
    });
  });
});

/**
 * Failing-first tests for the two-plugin audit: what `spec_validate` swallows,
 * the name-based containment bypass, the unbounded matcher, and the drift
 * between the tool descriptions the model reads and the manifest copy.
 */
describe("pi.thinkrail audit fixes", () => {
  const session = (id) => ({ sessionId: id });

  // P2 (spec-graph table, 5 silent classes): an unparseable frontmatter made a
  // spec-looking file invisible, so its dependents read as "dangling" and the
  // file itself was never named.
  it("reports spec-like files it cannot parse instead of dropping them silently", async () => {
    const workspace = createWorkspace({
      "docs/a/SPEC.md": specText("mod-a", "Module A"),
      "docs/b/SPEC.md": ["---", "id: mod-b", 'type: "module-design', "title: Module B", "---", ""].join("\n"),
      "docs/c/SPEC.md": ["---", "id: mod-c", "id: mod-c-again", "type: task-spec", "title: C", "---", ""].join("\n"),
      "docs/d/SPEC.md": ["", "---", "id: mod-d", "type: task-spec", "title: D", "---", ""].join("\n"),
      "docs/e/SPEC.md": ["---", "id: mod-e", "type: task-spec", "title: E", ""].join("\n"),
      "docs/f/SPEC.md": ["---", "id: mod-f", "type: module-design", "title: F", "parent: [mod-a]", "---", ""].join("\n"),
      "docs/g/SPEC.md": ["---", 'id: "mod g"', "type: not-a-type", "status: shipped", "title: G", "---", ""].join("\n"),
      "docs/h/SPEC.md": ["---", "id: mod-h", "type: module-design", "title: H", "covers: [mod-ghost]", "---", ""].join("\n"),
      "notes/README.md": "# Notes\n\nNo frontmatter here.\n",
    });

    const result = await withHost(hostFor(workspace), () =>
      findTool("spec_validate").execute({}, session("s-unparseable")),
    );
    const text = result.content;

    assert.match(text, /^\[thinkrail-state\] specs=4/, "mod-a, mod-f, mod-g and mod-h stay nodes");
    assert.match(text, /Unparseable spec-like files \(4\)/, "malformed YAML, duplicate keys, a leading blank line and an unclosed fence are all named");
    for (const rel of ["docs/b/SPEC.md", "docs/c/SPEC.md", "docs/d/SPEC.md", "docs/e/SPEC.md"]) {
      assert.ok(text.includes(rel), `the report must name ${rel}`);
    }
    assert.equal(text.includes("notes/README.md"), false, "a file with no frontmatter at all is not a spec and must not be reported");

    // `parent:` as a list silently dropped the tree edge.
    assert.match(text, /Invalid frontmatter fields/);
    assert.match(text, /mod-f \(docs\/f\/SPEC.md\)[\s\S]*?parent/);
    // Unknown type / invalid status / an id with spaces, only checked on create before.
    assert.match(text, /`?type`? .*not-a-type/);
    assert.match(text, /`?status`? .*shipped/);
    assert.match(text, /`?id`? .*mod g/);

    // `covers` is a link kind, so a dangling target is reported (it used to be skipped).
    assert.match(text, /--covers--> mod-ghost \[missing\]/);
  });

  it("resolves covers in spec_get and spec_graph now that it is a link kind", async () => {
    const workspace = createWorkspace({
      "docs/h/SPEC.md": ["---", "id: mod-h", "type: module-design", "title: H", "covers: [mod-ghost]", "---", ""].join("\n"),
    });
    await withHost(hostFor(workspace), async () => {
      const got = await findTool("spec_get").execute({ id: "mod-h" }, session("s-covers-get"));
      assert.match(got.content, /covers -> mod-ghost \(missing\)/);

      const slice = await findTool("spec_graph").execute({ root: "mod-h", direction: "neighbors", edge: "covers" }, session("s-covers-graph"));
      assert.match(slice.content, /missing targets: mod-ghost/);
    });
  });

  // P2: containment was name-based, so a directory junction inside the project
  // let spec_create write outside the root.
  function linkHost({ entry, realpaths = null }) {
    const files = new Map();
    const fio = {
      glob: async () => [],
      list: async (dir) => (dir === "" ? [entry] : []),
      stat: async (rel) => {
        throw missing(rel);
      },
      readText: async (rel) => {
        throw missing(rel);
      },
      writeText: async (rel, content) => {
        files.set(rel, content);
      },
      remove: async () => {},
    };
    if (realpaths) fio.realpath = async (rel) => realpaths[rel] ?? realpaths[""];
    return {
      files,
      host: {
        app: { getLocale: async () => "en" },
        agent: { registerTool: async () => {}, unregisterTool: async () => {} },
        commands: { register: async () => {}, unregister: async () => {} },
        ui: { showToast: async () => {} },
        workspace: { get: async () => ({ path: "C:\\ws" }) },
        fs: fio,
      },
    };
  }

  it("refuses a create whose parent directory is a link out of the project", async () => {
    const { files, host } = linkHost({ entry: { name: "link", path: "link", isDirectory: true, isSymbolicLink: true } });
    const result = await withHost(host, () =>
      findTool("spec_create").execute({ path: "link/evil.md", id: "mod-evil", type: "task-spec", title: "E" }, session("s-link")),
    );
    assert.match(result.error, /link/i);
    assert.equal(files.has("link/evil.md"), false, "nothing may be written through a link");
  });

  it("refuses a create whose resolved real path leaves the project root", async () => {
    const { files, host } = linkHost({
      entry: { name: "link", path: "link", isDirectory: true },
      realpaths: { "": "C:\\ws", link: "C:\\outside" },
    });
    const result = await withHost(host, () =>
      findTool("spec_create").execute({ path: "link/evil.md", id: "mod-evil", type: "task-spec", title: "E" }, session("s-realpath")),
    );
    assert.match(result.error, /outside the project root/i);
    assert.equal(files.has("link/evil.md"), false);
  });

  // P2: the regex ran with no limit ceiling and no time budget.
  it("caps the grep limit at 500 and reports the truncation", () => {
    const entries = [{ path: "docs/a/SPEC.md", frontmatter: { id: "mod-a", type: "task-spec" }, content: "match\n".repeat(600) }];
    const result = grepSpecs(entries, { pattern: "match", limit: 1e9 });
    assert.equal(MAX_GREP_LIMIT, 500);
    assert.equal(result.matches.length, 500);
    assert.equal(result.truncated, true);
  });

  it("refuses a catastrophic regex instead of running it", () => {
    const entries = [{ path: "docs/a/SPEC.md", frontmatter: { id: "mod-a", type: "task-spec" }, content: `${"a".repeat(40)}\n` }];
    const started = Date.now();
    assert.throws(
      () => grepSpecs(entries, { pattern: "^(a+)+$", regex: true }),
      /quantifier|backtrack/i,
    );
    assert.ok(Date.now() - started < 1000, "the refusal must not evaluate the pattern");
  });

  it("stops the matcher at its wall-clock budget", () => {
    const entries = [{ path: "docs/a/SPEC.md", frontmatter: { id: "mod-a", type: "task-spec" }, content: "needle\n".repeat(40000) }];
    const started = Date.now();
    const result = grepSpecs(entries, { pattern: "needle", budgetMs: 1 });
    assert.equal(result.truncated, true);
    assert.equal(result.reason, "budget");
    assert.ok(result.matches.length < 40000);
    assert.ok(Date.now() - started < 2000);
  });

  it("surfaces the regex refusal through spec_grep as a normal error", async () => {
    const workspace = createWorkspace({ "docs/a/SPEC.md": specText("mod-a", "Module A") });
    const result = await withHost(hostFor(workspace), () =>
      findTool("spec_grep").execute({ pattern: "^(a+)+$", regex: true }, session("s-bad-regex")),
    );
    assert.match(String(result.error ?? ""), /Invalid search pattern/);
  });

  // P2: the registered description dropped the state-line contract the model needs.
  it("keeps each tool description identical to its manifest copy and documents the state line", async () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../manifest.json"), "utf8"));
    const declared = new Map(manifest.contributes.agentTools.map((tool) => [tool.name, tool.description]));
    for (const tool of SPEC_TOOLS) {
      assert.equal(declared.get(tool.name), tool.description, `${tool.name}: manifest.json and the tool must not drift`);
    }

    const validate = findTool("spec_validate").description;
    assert.match(validate, /\[thinkrail-state\] specs=N/, "the model must be told the exact state line");
    assert.match(validate, /workspace/i, "the tool needs an open project");
    assert.match(validate, /no state line[\s\S]*continue without onboarding/i, "the remedy for a result with no state line must be in the description the model reads");
  });

  // P2: ANY spec_validate result without a state line opens the gate for the
  // session. That is deliberate; the remedy now has to be visible to the model.
  it("documents the fail-open rule in the gate text and keeps it open", async () => {
    const extUrl = pathToFileURL(path.resolve(__dirname, "../extensions/workflow-rule.mjs")).href;
    const mod = await import(extUrl);
    assert.equal(typeof mod.NO_STATE_LINE_RULE, "string");
    assert.ok(mod.WORKFLOW_RULE.includes(mod.NO_STATE_LINE_RULE), "the standing rule carries the fail-open remedy");
    assert.match(mod.NO_STATE_LINE_RULE, /no state line/i);

    const hooks = new Map();
    mod.default({ on: (event, fn) => hooks.set(event, fn) });
    const refusal = hooks.get("tool_call")({ toolName: "write" });
    assert.equal(refusal.block, true);
    assert.ok(refusal.reason.includes(mod.NO_STATE_LINE_RULE), "a refusal must name the way out");

    // A result with no state line (no workspace, rejected args, an error) opens the gate.
    hooks.get("tool_result")({ toolName: "spec_validate", content: "", isError: false });
    assert.equal(hooks.get("tool_call")({ toolName: "write" }), undefined);
  });

  // P3: fresh:true re-read every spec file; it should only re-stat.
  it("re-stats on a fresh scan instead of re-reading unchanged files", async () => {
    const workspace = createWorkspace({
      "docs/a/SPEC.md": specText("mod-a", "Module A"),
      "docs/b/SPEC.md": specText("mod-b", "Module B"),
    });
    let reads = 0;
    const original = workspace.fio.readText;
    workspace.fio.readText = async (rel) => {
      reads += 1;
      return original(rel);
    };
    const index = new SpecIndex("fresh-root", workspace.fio);
    await index.graph({ fresh: true });
    assert.equal(reads, 2, "the first scan reads both files");
    await index.graph({ fresh: true });
    assert.equal(reads, 2, "a fresh scan of unchanged files must not re-read them");

    workspace.files.set("docs/a/SPEC.md", specText("mod-a", "Module A v2"));
    const second = await index.graph({ fresh: true });
    assert.equal(reads, 3, "a changed file is still re-read");
    assert.equal(second.nodes.get("mod-a").title, "Module A v2");
  });

  // P3: the index cache was keyed by session only, so a session that switched
  // project reused the other project's SpecIndex.
  it("keys the tool index cache by workspace as well as session", async () => {
    resetIndexes();
    const workspace = createWorkspace({ "docs/a/SPEC.md": specText("mod-a", "Module A") });
    const hostA = hostFor(workspace);
    const hostB = { ...hostA, workspace: { get: async () => ({ path: "/tmp/thinkrail-other" }) } };
    await withHost(hostA, async () => {
      const first = await indexFor(session("s-same"), hostA);
      assert.equal(await indexFor(session("s-same"), hostA), first, "same session and workspace share the index");
      assert.notEqual(await indexFor(session("s-same"), hostB), first, "the same session in another workspace must not reuse it");
    });
    resetIndexes();
  });

  // P3: duplicate and malformed ids could not be repaired with the tools, and the
  // refusal did not say so.
  it("names the remedy when spec_update is asked to change an id", () => {
    const refused = updateFrontmatterText(specText("mod-a", "Module A"), { set: { id: "mod-z" } });
    assert.match(refused.error, /no spec_rename/i);
    assert.match(refused.error, /edit/i);
  });

  // P3: no parent-directory creation, and the ENOENT message leaked the host path.
  it("reports a missing parent directory without leaking the host path", async () => {
    const workspace = createWorkspace({});
    const host = hostFor(workspace);
    host.fs = {
      ...workspace.fio,
      writeText: async () => {
        const error = new Error("ENOENT: no such file or directory, open 'C:\\host\\ws\\docs\\new\\deep\\SPEC.md'");
        error.code = "ENOENT";
        throw error;
      },
    };
    const result = await withHost(host, () =>
      findTool("spec_create").execute({ path: "docs/new/deep/SPEC.md", id: "mod-new", type: "task-spec", title: "N" }, session("s-enoent")),
    );
    assert.match(result.error, /parent directory/i);
    assert.match(result.error, /docs\/new\/deep\/SPEC\.md/, "the root-relative path is enough to act on");
    assert.equal(/C:\\host/i.test(result.error), false, "the host's absolute path must not reach the model");
  });

  it("creates the parent directory when the host offers mkdir", async () => {
    const workspace = createWorkspace({});
    const host = hostFor(workspace);
    const made = [];
    host.fs = {
      ...workspace.fio,
      mkdir: async (rel) => {
        made.push(rel);
      },
    };
    const result = await withHost(host, () =>
      findTool("spec_create").execute({ path: "docs/new/deep/SPEC.md", id: "mod-new", type: "task-spec", title: "N" }, session("s-mkdir")),
    );
    assert.match(result.content, /Created docs\/new\/deep\/SPEC\.md/);
    assert.deepEqual(made, ["docs/new/deep"]);
  });

  // P3: scaffold headings were hard-coded Chinese in an i18n'd plugin.
  it("scaffolds headings in the app language", async () => {
    setLocale("en");
    assert.equal(/[\u4e00-\u9fff]/.test(scaffoldBody("module-design")), false, "the English scaffold must not contain CJK");
    assert.match(scaffoldBody("module-design"), /Responsibilities/);
    setLocale("zh-CN");
    assert.match(scaffoldBody("module-design"), /职责/);
    setLocale("en");

    const workspace = createWorkspace({});
    const result = await withHost(hostFor(workspace), () =>
      findTool("spec_create").execute({ path: "docs/new/SPEC.md", id: "mod-new", type: "module-design", title: "N" }, session("s-scaffold")),
    );
    assert.match(result.content, /Created docs\/new\/SPEC\.md/);
    assert.match(workspace.files.get("docs/new/SPEC.md"), /## Responsibilities/);
    assert.equal(/[\u4e00-\u9fff]/.test(workspace.files.get("docs/new/SPEC.md")), false);
  });

  // P2 (doc): the README cited a test file that is not in this checkout and a
  // test count that cannot be reproduced here.
  it("does not cite tests or counts this checkout does not contain", () => {
    const readme = fs.readFileSync(path.resolve(__dirname, "../README.md"), "utf8");
    assert.equal(readme.includes("manifest-host-check.test.mjs"), false, "that file is not part of this checkout");
    assert.equal(/85 tests|42 core/.test(readme), false, "this checkout has two test files");
    assert.match(readme, /tests\/thinkrail\.test\.js/);
    assert.match(readme, /tests\/defects\.test\.js/);
  });
});
