"use strict";

// Failing-first regression tests for the real-host defect report on
// local.pi-canvas (reports/local.pi-canvas.md, defects C1-C6).
// Each test fails against the plugin as reported and passes only when the
// library is resilient to single corrupt data files and skips rebuilds for
// unchanged source.

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../main.js");
const manifest = require("../manifest.json");

const SOURCE = [
  "import { Stack, H1, Text } from '@codex-canvas/sdk';",
  "export default function Demo() { return <Stack><H1>Hi</H1><Text>Canvas OK</Text></Stack>; }",
].join("\n");

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function installHost({ dataDir, workspacePath, manifestSync = true, workspaceShape = "path", settings = {} }) {
  const tools = new Map();
  const commands = new Map();
  const host = { tools, commands };
  globalThis.pi = {
    plugin: {
      getDataPath: async () => dataDir,
      getSettings: async () => settings,
      // The installed app returns the manifest synchronously; older harnesses
      // returned a Promise. The plugin must tolerate both.
      getManifest: manifestSync ? () => manifest : async () => manifest,
    },
    app: { getLocale: async () => "en" },
    agent: {
      registerTool: async (t) => tools.set(t.name, t),
      unregisterTool: async (name) => tools.delete(name),
    },
    commands: {
      register: async (c) => commands.set(c.id, c),
      unregister: async (id) => commands.delete(id),
    },
    ui: { showToast: async () => {} },
    workspace: {
      get: async () =>
        workspaceShape === "path"
          ? { path: workspacePath, name: "ws" }
          : { root: workspacePath, name: "ws" },
    },
    desktop: { listOperations: async () => [{ id: "agent/prompt" }], invoke: async () => ({ ok: true }) },
    fs: {
      stat: async (p) => ({ size: (await fsp.stat(p)).size }),
      readRange: async (p) => {
        const bytes = await fsp.readFile(p);
        return { bytes: new Uint8Array(bytes), totalSize: bytes.byteLength };
      },
    },
  };
  return host;
}

// The compiler is bundled, so a test cannot hook it directly. It is observable
// instead: compiling a canvas hashes the ~790 KB bundle it just produced on the
// shared node:crypto module object, while every other hash in the plugin covers
// a short string (canvas source, request fingerprint). Counting the large
// updates therefore counts real compiler invocations without timing anything.
function spyCompilerInvocations() {
  const nodeCrypto = require("node:crypto");
  const realCreateHash = nodeCrypto.createHash;
  const seen = { count: 0 };
  nodeCrypto.createHash = function spyCreateHash(...args) {
    const hash = realCreateHash.apply(this, args);
    const realUpdate = hash.update;
    let counted = false;
    hash.update = function spyUpdate(data, ...rest) {
      // One compilation hashes the bundle and then the stylesheet, so count
      // each hash at most once.
      if (!counted && typeof data === "string" && data.length > 20000) {
        counted = true;
        seen.count += 1;
      }
      return realUpdate.call(this, data, ...rest);
    };
    return hash;
  };
  restores.push(() => {
    nodeCrypto.createHash = realCreateHash;
  });
  return seen;
}

const restores = [];

afterEach(async () => {
  await plugin.onUnload().catch(() => {});
  for (const restore of restores.splice(0)) {
    restore();
  }
  globalThis.pi = undefined;
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("local.pi-canvas library resilience", () => {
  it("recovers from a corrupt workspace.json instead of failing the whole load", async () => {
    const dataDir = makeTempDir("pi-canvas-c1-");
    fs.writeFileSync(path.join(dataDir, "workspace.json"), "not json", "utf8");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-c1-ws-") });

    await plugin.onLoad();

    assert.equal(
      tools.size,
      manifest.contributes.agentTools.length,
      "every declared tool must register even when workspace.json is unreadable",
    );

    const list = await tools.get("canvas_list").execute({});
    assert.equal(list.isError, undefined, `canvas_list must not fail: ${JSON.stringify(list)}`);
    assert.deepEqual(list.canvases, [], "recovery starts from an empty library");
    assert.ok(Array.isArray(list.recovery), "the recovery must be reported");
    const entry = list.recovery.find((r) => r && r.file === "workspace.json");
    assert.ok(entry, `workspace.json recovery missing: ${JSON.stringify(list.recovery)}`);
    assert.ok(entry.quarantinedAs, "the corrupt file must be quarantined, not overwritten");
    assert.ok(fs.existsSync(entry.quarantinedAs), "quarantined copy must exist on disk");
    assert.equal(fs.readFileSync(entry.quarantinedAs, "utf8"), "not json", "quarantine keeps the original bytes");

    const restored = JSON.parse(fs.readFileSync(path.join(dataDir, "workspace.json"), "utf8"));
    assert.equal(typeof restored.workspaceId, "string");
    assert.ok(restored.workspaceId.length > 0);
  });

  it("keeps listing canvases when preferences.json is corrupt", async () => {
    const dataDir = makeTempDir("pi-canvas-c2-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-c2-ws-") });
    await plugin.onLoad();
    const published = await tools.get("canvas_publish").execute({ title: "Prefs", source: SOURCE });
    assert.equal(published.isError, undefined);
    await plugin.onUnload();

    fs.writeFileSync(path.join(dataDir, "preferences.json"), "{", "utf8");
    const reloaded = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-c2-ws-") });
    await plugin.onLoad();

    const list = await reloaded.tools.get("canvas_list").execute({});
    assert.equal(list.isError, undefined, `canvas_list must not fail: ${JSON.stringify(list)}`);
    assert.equal(list.preferences.theme, "system", "a corrupt preferences.json falls back to the default theme");
    assert.equal(list.canvases.length, 1, "the library must still list the good canvas");
  });

  it("skips one corrupt canvas manifest and reports it instead of failing the listing", async () => {
    const dataDir = makeTempDir("pi-canvas-c3-");
    const workspacePath = makeTempDir("pi-canvas-c3-ws-");
    const { tools } = installHost({ dataDir, workspacePath });
    await plugin.onLoad();
    const good = await tools.get("canvas_publish").execute({ title: "Good", source: SOURCE });
    const bad = await tools.get("canvas_publish").execute({ title: "Bad", source: SOURCE });
    await plugin.onUnload();

    fs.writeFileSync(path.join(dataDir, "canvases", bad.manifest.canvasId, "manifest.json"), "{\n", "utf8");

    const reloaded = installHost({ dataDir, workspacePath });
    await plugin.onLoad();

    const list = await reloaded.tools.get("canvas_list").execute({});
    assert.equal(list.isError, undefined, `canvas_list must not fail: ${JSON.stringify(list)}`);
    assert.deepEqual(
      list.canvases.map((c) => c.canvasId),
      [good.manifest.canvasId],
      "the intact canvas must still be listed",
    );
    assert.ok(Array.isArray(list.skipped), "skipped canvases must be reported");
    assert.equal(list.skipped.length, 1);
    assert.equal(list.skipped[0].canvasId, bad.manifest.canvasId);
    assert.ok(list.skipped[0].code, "the skipped entry carries a code");

    const readBad = await reloaded.tools.get("canvas_read").execute({ canvasId: bad.manifest.canvasId });
    assert.equal(readBad.isError, true);
    assert.notEqual(readBad.code, "ERROR", "a corrupt manifest is a domain error, not a raw parse failure");

    const deleted = await reloaded.tools.get("canvas_list").execute({ deleted: true });
    assert.equal(deleted.isError, undefined);

    // Importing a file reads the whole library too: one bad neighbour must not
    // stop the import.
    fs.writeFileSync(path.join(workspacePath, "follow.tsx"), SOURCE, "utf8");
    const opened = await reloaded.tools.get("canvas_open_file").execute({ path: "follow.tsx" });
    assert.equal(opened.isError, undefined, `canvas_open_file must not fail: ${JSON.stringify(opened).slice(0, 400)}`);
  });

  it("reports SOURCE_MISSING for a vanished revision without leaking the library path", async () => {
    const dataDir = makeTempDir("pi-canvas-c4-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-c4-ws-") });
    await plugin.onLoad();
    const published = await tools.get("canvas_publish").execute({ title: "Missing", source: SOURCE });
    const canvasId = published.manifest.canvasId;
    fs.rmSync(path.join(dataDir, "canvases", canvasId, "source", "1.tsx"));

    const read = await tools.get("canvas_read").execute({ canvasId, revision: 1 });
    assert.equal(read.isError, true);
    assert.equal(read.code, "SOURCE_MISSING", `expected SOURCE_MISSING, got ${JSON.stringify(read)}`);
    assert.ok(!String(read.message).includes(dataDir), `message must not leak the library path: ${read.message}`);
    assert.ok(!/ENOENT/.test(String(read.message)), `message must not leak a raw Node error: ${read.message}`);
  });

  it("skips the typecheck and the build write when the source hash is unchanged", async () => {
    const dataDir = makeTempDir("pi-canvas-c5-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-c5-ws-") });
    await plugin.onLoad();

    // Compiler invocations are counted instead of timed: a wall-clock budget
    // fails a correct cache hit whenever the machine is under load.
    const compiles = spyCompilerInvocations();

    const first = await tools.get("canvas_publish").execute({ title: "Cached", source: SOURCE });
    assert.equal(first.isError, undefined);
    assert.equal(compiles.count, 1, "the first publish invokes the compiler once");
    const buildPath = path.join(dataDir, "canvases", first.manifest.canvasId, "builds", `${first.manifest.buildHash}.json`);
    assert.ok(fs.existsSync(buildPath), "the first publish writes the build");
    const buildMtime = fs.statSync(buildPath).mtimeMs;
    const compilesBeforeCacheHit = compiles.count;

    const cached = await tools.get("canvas_update").execute({
      canvasId: first.manifest.canvasId,
      baseRevision: first.manifest.sourceRevision,
      title: "Cached",
      source: SOURCE,
    });

    assert.equal(cached.isError, undefined, JSON.stringify(cached));
    assert.equal(cached.manifest.buildHash, first.manifest.buildHash, "identical source keeps the same build");
    assert.equal(cached.manifest.sourceRevision, first.manifest.sourceRevision + 1, "the revision still advances");
    assert.deepEqual(cached.diagnostics, [], "the stored diagnostics are reused");
    assert.equal(
      compiles.count,
      compilesBeforeCacheHit,
      "identical source must not invoke the compiler again",
    );
    assert.equal(
      fs.statSync(buildPath).mtimeMs,
      buildMtime,
      "the 1 MB build artifact must not be rewritten when the hash is unchanged",
    );

    // A genuinely changed source must still compile.
    const compilesBeforeChange = compiles.count;
    const changed = await tools.get("canvas_update").execute({
      canvasId: cached.manifest.canvasId,
      baseRevision: cached.manifest.sourceRevision,
      title: "Cached",
      source: SOURCE.replace("Canvas OK", "Canvas changed"),
    });
    assert.equal(changed.isError, undefined, JSON.stringify(changed));
    assert.equal(compiles.count, compilesBeforeChange + 1, "changed source invokes the compiler once");
    assert.notEqual(changed.manifest.buildHash, first.manifest.buildHash, "changed source produces a new build");
  });

  it("tolerates an async getManifest() and a root-shaped workspace.get()", async () => {
    const workspacePath = makeTempDir("pi-canvas-c6-ws-");
    fs.writeFileSync(path.join(workspacePath, "card.tsx"), SOURCE, "utf8");
    const dataDir = makeTempDir("pi-canvas-c6-");
    const host = installHost({ dataDir, workspacePath, manifestSync: false, workspaceShape: "root" });

    await plugin.onLoad();
    assert.equal(host.tools.size, manifest.contributes.agentTools.length);
    const result = await host.tools.get("canvas_open_file").execute({ path: "card.tsx" });
    assert.equal(result.isError, undefined, `canvas_open_file failed: ${JSON.stringify(result).slice(0, 600)}`);
    assert.equal(path.basename(result.manifest.sourceFile.path), "card.tsx");
  });

  it("declares only permissions it uses and drops the dead sending toggle", async () => {
    assert.ok(!manifest.permissions.includes("agent.prompt.inject"), "agent.prompt.inject is never used");
    assert.ok(
      manifest.permissions.includes("clipboard.write"),
      "clipboard.write backs the panel clipboard.writeText bridge",
    );
    const settings = manifest.contributes.settings ?? [];
    assert.ok(
      !settings.some((entry) => entry && entry.key === "enableSending"),
      "enableSending can never take effect without desktop.control",
    );
    assert.deepEqual(manifest.permissions.filter((p) => p === "desktop.control"), []);
  });

  it("does not cache a failed compilation as a published build", async () => {
    // A failed compile used to keep the previous buildHash while storing the new
    // source hash. Re-submitting the identical invalid source then reused that
    // hash, advanced publishedRevision and let saveFeedback accept a revision
    // whose source never compiled.
    const dataDir = makeTempDir("pi-canvas-c8-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-c8-ws-") });
    await plugin.onLoad();

    const good = await tools.get("canvas_publish").execute({ title: "Stable", source: SOURCE });
    assert.equal(good.isError, undefined, JSON.stringify(good).slice(0, 300));
    const canvasId = good.manifest.canvasId;
    assert.equal(good.manifest.sourceRevision, 1);
    assert.equal(good.manifest.publishedRevision, 1, "the valid source is the published revision");
    assert.ok(good.manifest.buildHash, "the valid source produces a build");
    assert.deepEqual(good.manifest.diagnostics, []);

    // Rejected by the SDK import policy, so the diagnostics are deterministic.
    const invalid = SOURCE.replace("from '@codex-canvas/sdk'", "from 'react'");

    const failed = await tools.get("canvas_update").execute({
      canvasId,
      baseRevision: 1,
      title: "Stable",
      source: invalid,
    });
    assert.equal(failed.isError, undefined, JSON.stringify(failed).slice(0, 300));
    assert.equal(failed.manifest.sourceRevision, 2, "the invalid source gets its own revision");
    assert.ok(failed.manifest.diagnostics.length > 0, "the invalid source reports diagnostics");
    assert.equal(failed.manifest.buildHash, null, "a failed compile must not keep the previous build");
    assert.equal(failed.manifest.publishedRevision, 1, "a failed compile does not publish its revision");

    const again = await tools.get("canvas_update").execute({
      canvasId,
      baseRevision: 2,
      title: "Stable",
      source: invalid,
    });
    assert.equal(again.isError, undefined, JSON.stringify(again).slice(0, 300));
    assert.equal(again.manifest.sourceRevision, 3, "the identical invalid source still advances the source revision");
    assert.deepEqual(again.manifest.diagnostics, failed.manifest.diagnostics, "the failed diagnostics are reused");
    assert.equal(again.manifest.buildHash, null, "reusing failed diagnostics leaves buildHash unset");
    assert.equal(again.manifest.publishedRevision, 1, "reusing failed diagnostics must not publish a revision");

    // The panel is bound to this canvas, and feedback for the revision that
    // never compiled must be refused.
    const connection = await plugin.onPanelInvoke("canvas.connect", {
      instanceId: crypto.randomUUID(),
      surface: "panel",
    });
    assert.equal(connection.ok, true, JSON.stringify(connection));
    const session = connection.data.session;
    const bound = await plugin.onPanelInvoke("canvas.operation", { session, op: "read", args: { canvasId } });
    assert.equal(bound.ok, true, JSON.stringify(bound).slice(0, 400));
    const feedback = await plugin.onPanelInvoke("canvas.operation", {
      session,
      op: "feedback",
      args: {
        canvasId,
        sourceRevision: 3,
        publishedRevision: 3,
        selection: { domPath: "#root", tag: "div", text: "Canvas", label: "Root" },
        request: "this revision never compiled",
      },
    });
    assert.equal(feedback.ok, false, `the invalid revision must not accept feedback: ${JSON.stringify(feedback).slice(0, 400)}`);
    assert.equal(feedback.error.code, "STALE_SELECTION");
  });

  it("keeps canvas.send unavailable without desktop.control", async () => {
    const dataDir = makeTempDir("pi-canvas-c7-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-c7-ws-"), settings: { enableSending: true } });
    await plugin.onLoad();
    const published = await tools.get("canvas_publish").execute({ title: "Send", source: SOURCE });
    assert.equal(published.isError, undefined);
    const canvasId = published.manifest.canvasId;

    // Bind a chat first: with no chat binding `canSend` is already false, so the
    // permission assertion below could not fail even without the check.
    const sessionId = crypto.randomUUID();
    const opened = await tools.get("canvas_open").execute({ canvasId }, { sessionId });
    assert.equal(opened.isError, undefined, JSON.stringify(opened).slice(0, 400));

    const connection = await plugin.onPanelInvoke("canvas.connect", {
      instanceId: crypto.randomUUID(),
      surface: "panel",
    });
    assert.equal(connection.ok, true, JSON.stringify(connection));
    assert.ok(
      String(connection.data.sessionLabel).includes(sessionId.slice(-8)),
      `the panel must be bound to the chat session: ${connection.data.sessionLabel}`,
    );
    assert.equal(connection.data.canSend, false, "without desktop.control sending stays impossible");
    assert.match(
      String(connection.data.sendReason),
      /desktop\.control/,
      `the refusal must name the missing permission: ${connection.data.sendReason}`,
    );
  });
});
