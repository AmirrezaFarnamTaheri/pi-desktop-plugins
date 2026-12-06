"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../main.js");

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("local.pi-canvas", () => {
  it("registers tools, publishes and lists canvases, and validates canvas.connect", async () => {
    const prevPi = globalThis.pi;
    const dataDir = makeTempDir("pi-canvas-");
    const tools = new Map();
    const commands = new Map();

    const manifest = require("../manifest.json");
    globalThis.pi = {
      plugin: {
        getDataPath: async () => dataDir,
        getSettings: async () => ({ enableSending: false }),
        getManifest: () => manifest,
      },
      app: {
        getLocale: async () => "en",
      },
      agent: {
        registerTool: async (t) => tools.set(t.name, t),
        unregisterTool: async (name) => tools.delete(name),
      },
      commands: {
        register: async (c) => commands.set(c.id, c),
        unregister: async (id) => commands.delete(id),
      },
      ui: {
        showToast: async () => {},
      },
      workspace: {
        get: async () => ({ path: dataDir }),
      },
      desktop: {
        listOperations: async () => [{ id: "agent/prompt" }],
        invoke: async () => ({ ok: true }),
      },
    };

    try {
      await plugin.onLoad();
      assert.ok(tools.has("canvas_publish"));
      assert.ok(tools.has("canvas_list"));
      assert.ok(tools.has("canvas_probe"));
      assert.ok(commands.has("pi-canvas.open"));

      const probe = await tools.get("canvas_probe").execute({});
      assert.equal(probe.isError, undefined);
      assert.equal(probe.status, "probe-ready");

      const published = await tools.get("canvas_publish").execute({
        title: "Test Canvas",
        source: [
          "import { Stack, H1, Text } from '@codex-canvas/sdk';",
          "export default function Demo() { return <Stack><H1>Hi</H1><Text>Canvas OK</Text></Stack>; }",
        ].join("\n"),
      });
      assert.equal(published.isError, undefined);
      assert.ok(published.manifest?.canvasId);

      const list = await tools.get("canvas_list").execute({});
      assert.equal(list.isError, undefined);
      assert.equal(list.canvases.length, 1);
      assert.equal(list.canvases[0].canvasId, published.manifest.canvasId);

      const connOk = await plugin.onPanelInvoke("canvas.connect", {
        instanceId: crypto.randomUUID(),
        surface: "panel",
      });
      assert.equal(connOk.ok, true);

      const connBad = await plugin.onPanelInvoke("canvas.connect", {
        instanceId: "not-a-uuid",
        surface: "panel",
      });
      assert.equal(connBad.ok, false);
    } finally {
      await plugin.onUnload();
      assert.equal(tools.size, 0);
      assert.equal(commands.size, 0);
      globalThis.pi = prevPi;
    }
  });
});
