"use strict";

// Failing-first regression tests for the pi.thinkrail real-host report.
// Each `it` pins one defect from reports/pi.thinkrail.md.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const plugin = require("../main.js");
const { SPEC_TOOLS } = require("../lib/tools/spec-tools.js");
const { buildGraph, graphSlice } = require("../lib/spec/index.js");
const { parseFile, updateFrontmatterText } = require("../lib/spec/parse.js");
const { SpecIndex } = require("../lib/spec/store.js");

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
