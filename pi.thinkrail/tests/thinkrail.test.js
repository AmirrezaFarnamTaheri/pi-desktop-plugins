"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const plugin = require("../main.js");
const { SPEC_TOOLS } = require("../lib/tools/spec-tools.js");

function findTool(name) {
  return SPEC_TOOLS.find((t) => t.name === name);
}

describe("pi.thinkrail spec tools validation & workflow gate", () => {
  it("returns clean { error } on missing or invalid arguments across spec tools", async () => {
    const prevPi = globalThis.pi;
    globalThis.pi = {
      fs: {
        glob: async () => [],
        readText: async () => "",
        writeText: async () => {},
        stat: async () => {
          const err = new Error("ENOENT");
          err.code = "ENOENT";
          throw err;
        },
      },
      workspace: { get: async () => ({ path: "/tmp/thinkrail-ws" }) },
    };

    try {
      const ctx = { sessionId: "s-empty-args" };
      const grepErr = await findTool("spec_grep").execute({}, ctx);
      assert.match(grepErr.error, /non-empty `pattern`/);

      const getErr = await findTool("spec_get").execute({}, ctx);
      assert.match(getErr.error, /non-empty `id`/);

      const graphRootErr = await findTool("spec_graph").execute({}, ctx);
      assert.match(graphRootErr.error, /non-empty `root`/);

      const graphDirErr = await findTool("spec_graph").execute({ root: "goal", direction: "sideways" }, ctx);
      assert.match(graphDirErr.error, /`direction` to be one of/);

      const createPathErr = await findTool("spec_create").execute({}, ctx);
      assert.match(createPathErr.error, /non-empty `path`/);

      const createTypeErr = await findTool("spec_create").execute(
        { path: "specs/a.md", id: "a", type: "bad-type", title: "A" },
        ctx,
      );
      assert.match(createTypeErr.error, /`type` to be one of/);

      const updateErr = await findTool("spec_update").execute({}, ctx);
      assert.match(updateErr.error, /non-empty `id`/);

      const deleteErr = await findTool("spec_delete").execute({}, ctx);
      assert.match(deleteErr.error, /non-empty `id`/);
    } finally {
      globalThis.pi = prevPi;
    }
  });

  it("validates specs and runs lifecycle commands cleanly", async () => {
    const prevPi = globalThis.pi;
    const tools = new Map();
    const commands = new Map();
    const toasts = [];
    const files = new Map([
      [
        "docs/SPEC.md",
        [
          "---",
          "id: root-goal",
          "type: goal-and-requirements",
          "title: Root Goal",
          "---",
          "## Goal",
          "Keep tests passing.",
        ].join("\n"),
      ],
    ]);

    globalThis.pi = {
      app: { getLocale: async () => "en" },
      agent: {
        registerTool: async (t) => tools.set(t.name, t),
        unregisterTool: async (name) => tools.delete(name),
      },
      commands: {
        register: async (c) => commands.set(c.id, c),
        unregister: async (id) => commands.delete(id),
      },
      ui: {
        showToast: async (msg) => toasts.push(msg),
      },
      workspace: { get: async () => ({ path: "/tmp/thinkrail-ok" }) },
      fs: {
        glob: async () => [...files.keys()],
        readText: async (rel) => {
          if (!files.has(rel)) {
            const err = new Error("ENOENT");
            err.code = "ENOENT";
            throw err;
          }
          return files.get(rel);
        },
        stat: async (rel) => {
          if (!files.has(rel)) {
            const err = new Error("ENOENT");
            err.code = "ENOENT";
            throw err;
          }
          return { size: files.get(rel).length };
        },
      },
    };

    try {
      await plugin.onLoad();
      assert.equal(tools.size, 7);
      assert.ok(commands.has("thinkrail.open"));
      await commands.get("thinkrail.open").run();
      assert.equal(toasts.length, 1);

      const validateRes = await findTool("spec_validate").execute({}, { sessionId: "s-valid" });
      assert.match(validateRes.content, /\[thinkrail-state\] specs=1/);
      assert.match(validateRes.content, /Spec-graph is valid/);
    } finally {
      await plugin.onUnload();
      plugin.__test.resetHint();
      plugin.__test.resetProjectMemory();
      assert.equal(tools.size, 0);
      assert.equal(commands.size, 0);
      globalThis.pi = prevPi;
    }
  });

  it("enforces workflow-rule extension section injection and tool gate", async () => {
    const extUrl = pathToFileURL(path.resolve(__dirname, "../extensions/workflow-rule.mjs")).href;
    const mod = await import(extUrl);

    const hooks = new Map();
    mod.default({
      on: (event, fn) => hooks.set(event, fn),
    });

    const sections = {};
    hooks.get("before_agent_start")({ systemPromptOptions: { sections } });
    assert.ok(sections[mod.WORKFLOW_SECTION].includes("spec_validate"));

    const promptRes = hooks.get("before_agent_start")({ systemPrompt: "Base prompt" });
    assert.ok(promptRes.systemPrompt.includes(`<${mod.WORKFLOW_SECTION}>`));

    // Before spec_validate runs, mutating tools like write are blocked.
    const blocked = hooks.get("tool_call")({ toolName: "write" });
    assert.equal(blocked.block, true);
    assert.match(blocked.reason, /spec_validate/);

    // Once spec_validate reports >= 1 durable specs, write is allowed.
    hooks.get("tool_result")({
      toolName: "spec_validate",
      content: "[thinkrail-state] specs=2\nSpec-graph is valid",
      isError: false,
    });
    assert.equal(hooks.get("tool_call")({ toolName: "write" }), undefined);
  });
});
