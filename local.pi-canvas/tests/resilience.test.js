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
    // The report names the quarantine relative to the library, so it never leaks
    // the user's data path; resolve it against the data directory to check it.
    const quarantinePath = path.join(dataDir, entry.quarantinedAs);
    assert.ok(fs.existsSync(quarantinePath), "quarantined copy must exist on disk");
    assert.equal(fs.readFileSync(quarantinePath, "utf8"), "not json", "quarantine keeps the original bytes");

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

// ---------------------------------------------------------------------------
// Second audit round: P1 lock, P2 payload/serialisation/corruption, P3 detail.
// Every test below fails against the 0.1.5 bundle.
// ---------------------------------------------------------------------------

const V4_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function openPanel() {
  const connection = await plugin.onPanelInvoke("canvas.connect", {
    instanceId: crypto.randomUUID(),
    surface: "panel",
  });
  assert.equal(connection.ok, true, JSON.stringify(connection));
  return connection.data.session;
}

describe("local.pi-canvas audit round 2", () => {
  it("reclaims a stale unreadable write lock instead of failing every write", async () => {
    const dataDir = makeTempDir("pi-canvas-l1-");
    // A crashed writer left a 0-byte record behind: the old lock() could not
    // parse it, so it waited for the 30 s deadline and returned BUSY forever.
    const lockFile = path.join(dataDir, ".write.lock");
    fs.writeFileSync(lockFile, "", "utf8");
    const old = new Date(Date.now() - 120000);
    fs.utimesSync(lockFile, old, old);
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-l1-ws-") });

    await plugin.onLoad();
    const started = Date.now();
    const published = await tools.get("canvas_publish").execute({ title: "Locked", source: SOURCE });
    const ms = Date.now() - started;

    assert.equal(published.isError, undefined, `publish must not fail on a stale lock: ${JSON.stringify(published)}`);
    assert.ok(ms < 10000, `a stale lock must be reclaimed quickly, took ${ms} ms`);
    assert.equal(fs.existsSync(lockFile), false, "the reclaimed lock must be removed again");
  });

  it("quarantines a corrupt state.json instead of failing canvas_read, the panel and later writes", async () => {
    const dataDir = makeTempDir("pi-canvas-s1-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-s1-ws-") });
    await plugin.onLoad();
    const published = await tools.get("canvas_publish").execute({ title: "State", source: SOURCE });
    const canvasId = published.manifest.canvasId;
    fs.writeFileSync(path.join(dataDir, "canvases", canvasId, "state.json"), "{", "utf8");

    const read = await tools.get("canvas_read").execute({ canvasId });
    assert.equal(read.isError, undefined, `canvas_read must not fail: ${JSON.stringify(read).slice(0, 300)}`);
    assert.deepEqual(read.state, { stateRevision: 0, values: {} }, "a corrupt state falls back to the default");

    const list = await tools.get("canvas_list").execute({});
    const entry = list.recovery.find((r) => r && r.file === "state.json");
    assert.ok(entry, `the state recovery must be reported: ${JSON.stringify(list.recovery)}`);
    assert.ok(entry.quarantinedAs, "the corrupt state file must be quarantined, not overwritten");

    const session = await openPanel();
    const panelRead = await plugin.onPanelInvoke("canvas.operation", { session, op: "read", args: { canvasId } });
    assert.equal(panelRead.ok, true, `the panel read must not fail: ${JSON.stringify(panelRead).slice(0, 300)}`);
    const state = await plugin.onPanelInvoke("canvas.operation", {
      session,
      op: "state",
      args: { canvasId, baseStateRevision: 0, key: "draft", value: "x" },
    });
    assert.equal(state.ok, true, `state writes must survive the recovery: ${JSON.stringify(state).slice(0, 300)}`);
  });

  it("treats a corrupt build artifact as a missing build instead of failing the panel read", async () => {
    const dataDir = makeTempDir("pi-canvas-b1-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-b1-ws-") });
    await plugin.onLoad();
    const published = await tools.get("canvas_publish").execute({ title: "Build", source: SOURCE });
    const canvasId = published.manifest.canvasId;
    const build = path.join(dataDir, "canvases", canvasId, "builds", `${published.manifest.buildHash}.json`);
    fs.writeFileSync(build, "oops", "utf8");

    const session = await openPanel();
    const panelRead = await plugin.onPanelInvoke("canvas.operation", { session, op: "read", args: { canvasId } });
    assert.equal(panelRead.ok, true, `the panel read must not fail: ${JSON.stringify(panelRead).slice(0, 300)}`);
    assert.equal(panelRead.data.bundle, undefined, "an unreadable build must not be returned");
    assert.ok(
      Array.isArray(panelRead.data.rendererDiagnostics) && panelRead.data.rendererDiagnostics.length > 0,
      `the missing build must be reported: ${JSON.stringify(panelRead.data.rendererDiagnostics)}`,
    );
  });

  it("does not ship the compiled bundle when the panel already has that revision", async () => {
    const dataDir = makeTempDir("pi-canvas-p1-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-p1-ws-") });
    await plugin.onLoad();
    const published = await tools.get("canvas_publish").execute({ title: "Payload", source: SOURCE });
    const canvasId = published.manifest.canvasId;
    const session = await openPanel();

    const first = await plugin.onPanelInvoke("canvas.operation", { session, op: "read", args: { canvasId } });
    assert.equal(first.ok, true, JSON.stringify(first).slice(0, 300));
    assert.equal(typeof first.data.bundle, "string", "the first read must deliver the bundle");
    assert.ok(first.data.bundle.length > 1000);

    const second = await plugin.onPanelInvoke("canvas.operation", {
      session,
      op: "read",
      args: { canvasId, bundleRevision: published.manifest.publishedRevision },
    });
    assert.equal(second.ok, true, JSON.stringify(second).slice(0, 300));
    assert.equal(second.data.bundle, undefined, "an already delivered revision must not resend ~1 MB");
    assert.equal(second.data.css, undefined, "the matching stylesheet must not be resent either");
    assert.ok(JSON.stringify(second.data).length < 20000, `payload was ${JSON.stringify(second.data).length} chars`);
    assert.equal(second.data.manifest.publishedRevision, published.manifest.publishedRevision);
  });

  it("does not hold the write lock while the typecheck and transpile run", async () => {
    const dataDir = makeTempDir("pi-canvas-lk1-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-lk1-ws-") });
    await plugin.onLoad();
    const lockFile = path.join(dataDir, ".write.lock");

    // The compiler is bundled, so observe it through the large hash it makes of
    // its own output and record whether the write lock existed at that moment.
    const nodeCrypto = require("node:crypto");
    const realCreateHash = nodeCrypto.createHash;
    const lockDuringCompile = [];
    nodeCrypto.createHash = function spyCreateHash(...args) {
      const hash = realCreateHash.apply(this, args);
      const realUpdate = hash.update;
      hash.update = function spyUpdate(data, ...rest) {
        if (typeof data === "string" && data.length > 20000) {
          lockDuringCompile.push(fs.existsSync(lockFile));
        }
        return realUpdate.call(this, data, ...rest);
      };
      return hash;
    };
    restores.push(() => {
      nodeCrypto.createHash = realCreateHash;
    });

    const published = await tools.get("canvas_publish").execute({ title: "Compile", source: SOURCE });
    assert.equal(published.isError, undefined, JSON.stringify(published).slice(0, 300));
    assert.ok(lockDuringCompile.length > 0, "the spy must observe the compile");
    assert.deepEqual(lockDuringCompile, lockDuringCompile.map(() => false), "the compiler must run outside the lock");
  });

  it("does not queue a read-only tool behind a publish", async () => {
    const dataDir = makeTempDir("pi-canvas-q1-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-q1-ws-") });
    await plugin.onLoad();

    // Delay one of the writes a publish makes and keep it pending, then prove a
    // read does not wait for the whole publish (0.1.5 took the publish's time).
    const realWriteFile = fsp.writeFile;
    fsp.writeFile = async function slowWriteFile(target, ...rest) {
      if (String(target).endsWith(".tsx")) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
      return realWriteFile.call(this, target, ...rest);
    };
    restores.push(() => {
      fsp.writeFile = realWriteFile;
    });

    const publishing = tools.get("canvas_publish").execute({ title: "Queued", source: SOURCE });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = Date.now();
    const list = await tools.get("canvas_list").execute({});
    const elapsed = Date.now() - started;
    const published = await publishing;

    assert.equal(list.isError, undefined, JSON.stringify(list).slice(0, 300));
    assert.equal(published.isError, undefined, JSON.stringify(published).slice(0, 300));
    assert.ok(elapsed < 1500, `canvas_list waited ${elapsed} ms behind an in-flight publish`);
  });

  it("rejects an import that escapes the workspace through a junction", async () => {
    const dataDir = makeTempDir("pi-canvas-j1-");
    const workspacePath = makeTempDir("pi-canvas-j1-ws-");
    const outside = makeTempDir("pi-canvas-j1-out-");
    fs.writeFileSync(path.join(outside, "secret.tsx"), SOURCE, "utf8");
    const link = path.join(workspacePath, "junc");
    try {
      fs.symlinkSync(outside, link, "junction");
    } catch (error) {
      assert.fail(`the junction fixture must be creatable on this host: ${error.code ?? error.message}`);
    }
    const { tools } = installHost({ dataDir, workspacePath });
    await plugin.onLoad();

    const opened = await tools.get("canvas_open_file").execute({ path: "junc/secret.tsx" });
    assert.equal(opened.isError, true, `a junction must not import: ${JSON.stringify(opened).slice(0, 300)}`);
    assert.equal(opened.code, "OUTSIDE_WORKSPACE", JSON.stringify(opened).slice(0, 300));
  });

  it("prunes superseded builds and sources", async () => {
    const dataDir = makeTempDir("pi-canvas-g1-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-g1-ws-") });
    await plugin.onLoad();
    const first = await tools.get("canvas_publish").execute({ title: "Prune", source: SOURCE });
    const canvasId = first.manifest.canvasId;
    let latest = first;
    for (let revision = 2; revision <= 7; revision += 1) {
      latest = await tools.get("canvas_update").execute({
        canvasId,
        baseRevision: latest.manifest.sourceRevision,
        title: "Prune",
        source: SOURCE.replace("Canvas OK", `Canvas OK revision ${revision}`),
      });
      assert.equal(latest.isError, undefined, JSON.stringify(latest).slice(0, 300));
    }
    const builds = fs.readdirSync(path.join(dataDir, "canvases", canvasId, "builds"));
    const sources = fs.readdirSync(path.join(dataDir, "canvases", canvasId, "source"));
    assert.ok(builds.length <= 2, `superseded builds must be pruned, found ${builds.join(",")}`);
    assert.ok(builds.includes(`${latest.manifest.buildHash}.json`), "the published build must survive");
    assert.ok(sources.length <= 6, `old sources must be pruned, found ${sources.join(",")}`);
    assert.ok(sources.includes(`${latest.manifest.sourceRevision}.tsx`), "the current source must survive");
  });

  it("refuses a no-op delete or restore instead of reporting ok", async () => {
    const dataDir = makeTempDir("pi-canvas-d1-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-d1-ws-") });
    await plugin.onLoad();
    const published = await tools.get("canvas_publish").execute({ title: "Twice", source: SOURCE });
    const canvasId = published.manifest.canvasId;

    const removed = await tools.get("canvas_delete").execute({ canvasId, baseRevision: 1 });
    assert.equal(removed.isError, undefined, JSON.stringify(removed).slice(0, 300));
    const removedAgain = await tools.get("canvas_delete").execute({ canvasId, baseRevision: 1 });
    assert.equal(removedAgain.isError, true, `the second delete must not be a silent no-op: ${JSON.stringify(removedAgain).slice(0, 300)}`);
    assert.equal(removedAgain.code, "ALREADY_DELETED");

    const live = await tools.get("canvas_publish").execute({ title: "Live", source: SOURCE });
    const restored = await tools.get("canvas_restore").execute({
      canvasId: live.manifest.canvasId,
      baseRevision: live.manifest.sourceRevision,
    });
    assert.equal(restored.isError, true, `restoring a live canvas must not be a silent no-op: ${JSON.stringify(restored).slice(0, 300)}`);
    assert.equal(restored.code, "NOT_DELETED");
  });

  it("speaks the host locale for error messages and names the code", async () => {
    const dataDir = makeTempDir("pi-canvas-i1-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-i1-ws-") });
    await plugin.onLoad();
    const published = await tools.get("canvas_publish").execute({ title: "Locale", source: SOURCE });
    const conflict = await tools.get("canvas_update").execute({
      canvasId: published.manifest.canvasId,
      baseRevision: 99,
      title: "Locale",
      source: SOURCE,
    });
    assert.equal(conflict.isError, true);
    assert.equal(conflict.code, "REVISION_CONFLICT");
    assert.match(String(conflict.message), /REVISION_CONFLICT/, "the message must name the code");
    assert.ok(
      !/[\u3400-\u9fff]/.test(String(conflict.message)),
      `an en-US host must not receive Chinese: ${conflict.message}`,
    );
    const extra = await tools.get("canvas_publish").execute({ title: "Locale", source: SOURCE, extra: 1 });
    assert.equal(extra.code, "INVALID_INPUT");
    assert.ok(!String(extra.message).startsWith(":"), `empty zod path segment: ${extra.message}`);
  });

  it("keeps quarantine names relative and prunes old copies", async () => {
    const dataDir = makeTempDir("pi-canvas-w1-");
    const { tools } = installHost({ dataDir, workspacePath: makeTempDir("pi-canvas-w1-ws-") });
    await plugin.onLoad();
    let list;
    for (let round = 0; round < 4; round += 1) {
      await plugin.onUnload();
      fs.writeFileSync(path.join(dataDir, "workspace.json"), `not json ${round}`, "utf8");
      await plugin.onLoad();
      list = await tools.get("canvas_list").execute({});
      assert.equal(list.isError, undefined, JSON.stringify(list).slice(0, 300));
    }
    const copies = fs.readdirSync(dataDir).filter((name) => name.includes(".corrupt-"));
    assert.ok(copies.length >= 1, "the corrupt file must be quarantined");
    assert.ok(copies.length <= 3, `quarantined copies must be pruned, found ${copies.join(",")}`);
    const entry = list.recovery.find((r) => r && r.file === "workspace.json");
    assert.ok(entry, JSON.stringify(list.recovery));
    assert.equal(path.basename(String(entry.quarantinedAs)), String(entry.quarantinedAs), "the recovery must not leak an absolute path");
  });

  it("adopts the library workspaceId after recovering workspace.json", async () => {
    const dataDir = makeTempDir("pi-canvas-w2-");
    const workspacePath = makeTempDir("pi-canvas-w2-ws-");
    const { tools } = installHost({ dataDir, workspacePath });
    await plugin.onLoad();
    const published = await tools.get("canvas_publish").execute({ title: "Workspace", source: SOURCE });
    const before = await tools.get("canvas_list").execute({});
    assert.equal(published.manifest.workspaceId, before.workspaceId, "the canvas records the library workspaceId");
    await plugin.onUnload();

    fs.writeFileSync(path.join(dataDir, "workspace.json"), "not json", "utf8");
    const reloaded = installHost({ dataDir, workspacePath });
    await plugin.onLoad();
    const after = await reloaded.tools.get("canvas_list").execute({});
    assert.equal(after.workspaceId, before.workspaceId, "a recovered library must keep the workspaceId its canvases use");
  });

  it("maps non-domain file errors to SOURCE_MISSING and UNSUPPORTED_FILE without leaking paths", async () => {
    const dataDir = makeTempDir("pi-canvas-e1-");
    const workspacePath = makeTempDir("pi-canvas-e1-ws-");
    const { tools } = installHost({ dataDir, workspacePath });
    await plugin.onLoad();

    const missing = await tools.get("canvas_open_file").execute({ path: "missing.tsx" });
    assert.equal(missing.isError, true);
    assert.equal(missing.code, "SOURCE_MISSING", JSON.stringify(missing).slice(0, 300));
    assert.ok(!String(missing.message).includes(workspacePath), `message leaks the workspace path: ${missing.message}`);
    assert.ok(!/ENOENT/.test(JSON.stringify(missing)), `message leaks a raw Node error: ${JSON.stringify(missing).slice(0, 300)}`);

    fs.writeFileSync(path.join(workspacePath, "latin.tsx"), Buffer.from([0x61, 0xe9, 0x62, 0x63]), "utf8");
    const latin = await tools.get("canvas_open_file").execute({ path: "latin.tsx" });
    assert.equal(latin.isError, true);
    assert.equal(latin.code, "UNSUPPORTED_FILE", JSON.stringify(latin).slice(0, 300));
    assert.ok(!/ERR_ENCODING/.test(JSON.stringify(latin)), `message leaks an encoding error: ${JSON.stringify(latin).slice(0, 300)}`);
  });

  it("declares canvas ids as v4 UUIDs in the manifest schema", () => {
    for (const tool of manifest.contributes.agentTools) {
      const canvasId = tool.schema?.properties?.canvasId;
      if (!canvasId) continue;
      assert.ok(canvasId.pattern, `${tool.name} must constrain canvasId to the v4 form the bundle accepts`);
      assert.ok(V4_UUID.test(crypto.randomUUID()), "the pattern must accept a generated v4 id");
      const v1 = "f47ac10b-58cc-1372-a567-0e02b2c3d479";
      assert.equal(new RegExp(canvasId.pattern, "i").test(v1), false, `${tool.name} must reject a v1 UUID`);
    }
    const source = manifest.contributes.agentTools.find((tool) => tool.name === "canvas_publish").schema.properties.source;
    assert.match(String(source.description), /bytes/i, "the source limit is bytes at runtime and must say so");
  });
});
});
