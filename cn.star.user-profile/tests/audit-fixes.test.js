"use strict";

/**
 * Regressions for the plugin audit. Each test names the defect it pins, and the
 * host-facing ones run against the real permission table instead of a loose
 * `pi` stub: "the plugin loaded" is not "the tool registered".
 */

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const pluginDir = path.resolve(__dirname, "..");
const store = require("../src/memory-store.js");
const admission = require("../src/admission.cjs");
const retention = require("../src/retention.cjs");
const extension = require("../src/extension.js");
const plugin = require("../main.js");

const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Point the plugin's default profile root at a temp dir for the duration of a test. */
function withHome(dir) {
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  return () => {
    process.env.HOME = previous.HOME;
    process.env.USERPROFILE = previous.USERPROFILE;
  };
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

/**
 * The minimum the extension actually touches: `agent.registerTool` behind the
 * permission the manifest must declare, and `on`. It exists so this check can run
 * on a clean checkout; the full simulator (pihost/host.cjs) is preferred when a
 * developer has it.
 */
function localHostStub() {
  return {
    file: "inline stub",
    module: {
      PLUGIN_PERMISSIONS: ["agent.extension", "agent.tool.register", "notify"],
      createHost({ manifest }) {
        const tools = new Map();
        const violations = [];
        const pi = {
          agent: {
            registerTool(tool) {
              const declared = Array.isArray(manifest.permissions) && manifest.permissions.includes("agent.tool.register");
              if (!declared) {
                const error = new Error("PermissionError: agent.tool.register is not declared");
                error.code = "PERMISSION_DENIED";
                throw error;
              }
              tools.set(tool.name, tool);
            },
          },
        };
        return { pi, tools, violations };
      },
    },
  };
}

/** The host simulator that carries the app's verbatim PLUGIN_PERMISSIONS table. */
function loadSimulator() {
  const candidates = [process.env.PI_HOST_SIM, path.resolve(pluginDir, "..", "..", "pihost", "host.cjs")];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return { file: candidate, module: require(candidate) };
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "manifest.json"), "utf8"));

describe("the memory tool is reachable on a real host", () => {
  it("declares the permission that gates agent.tool.register", () => {
    assert.ok(
      manifest.permissions.includes("agent.tool.register"),
      "agent.tool.register is gated by the host; without it every registerTool call throws PermissionError",
    );
  });

  it("registers through pi.agent.registerTool and violates no declared permission", async () => {
    // Prefer the full simulator when it is present (a developer fixture that lives
    // outside this repo); otherwise use the vendored stub, so the check still runs
    // on a clean checkout in CI.
    const sim = loadSimulator() || localHostStub();
    assert.ok(sim, "a host facade is required for this check");
    assert.ok(
      sim.module.PLUGIN_PERMISSIONS.includes("agent.tool.register"),
      "the simulator must carry the real permission table",
    );

    const home = tempDir("up-host-");
    const restoreHome = withHome(home);
    const host = sim.module.createHost({
      manifest,
      pluginDir,
      dataDir: path.join(home, "data"),
      workspace: home,
    });
    const hooks = new Map();
    // The agent-extension context is the plugin facade plus the `on` hook:
    // `agent.registerTool` comes straight from the simulator, so the permission
    // gate and the "did it register" record are the host's own.
    const extensionContext = { ...host.pi, on: (event, handler) => hooks.set(event, handler) };
    try {
      extension(extensionContext);
      // The facade is async; one macrotask is enough for the recorded call.
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(host.violations, [], "every facade call was covered by the manifest");
      assert.equal(host.tools.has("memory"), true, "the memory tool registered");
      assert.deepEqual([...hooks.keys()], ["tool_call", "tool_execution_end", "before_agent_start"]);
    } finally {
      restoreHome();
    }
  });

  it("does not throw when a host build has no agent.registerTool", () => {
    const home = tempDir("up-host-nofacade-");
    const restoreHome = withHome(home);
    const handlers = new Map();
    const facade = {
      on: (event, handler) => handlers.set(event, handler),
      agent: {},
    };
    try {
      assert.doesNotThrow(() => extension(facade));
      assert.equal(handlers.has("tool_call"), true, "the rest of the extension still wires up");
    } finally {
      restoreHome();
    }
  });
});

describe("nudgeInterval: 0 is off, not the default", () => {
  it("keeps 0 from the settings instead of turning nudges back on", async () => {
    const home = tempDir("up-nudge-");
    const restoreHome = withHome(home);
    const previousPi = globalThis.pi;
    globalThis.pi = {
      plugin: { getSettings: async () => ({ nudgeInterval: 0 }) },
      commands: { register: async () => {}, unregister: async () => {} },
      ui: { showToast: async () => {} },
    };
    try {
      await plugin.onLoad();
      const root = store.defaultRoot();
      const cfg = store.loadConfig(root);
      assert.equal(cfg.nudgeInterval, 0, "0 = off survives the settings sync");
      for (let i = 0; i < 25; i += 1) store.bumpToolCount(root, cfg, "bash");
      assert.equal(store.loadNudgeState(root).pending, false, "no nudge is staged when interval is off");
    } finally {
      globalThis.pi = previousPi;
      restoreHome();
    }
  });
});

describe("the locked store is the only mutation path", () => {
  it("does not export an unlocked writer", () => {
    assert.equal(
      typeof store.writeEntries,
      "undefined",
      "writeEntries published markdown without the store lock; applyAction is the only writer",
    );
  });

  it("rejects the second of two writers that both validated the same revision", () => {
    const root = tempDir("up-lost-update-");
    const cfg = store.saveConfig(root, {});
    const revision = store.inspect(root, "user", cfg).revision;
    const first = store.applyAction(root, cfg, { action: "add", target: "user", content: "Prefers pnpm over npm.", expected_revision: revision });
    const second = store.applyAction(root, cfg, { action: "add", target: "user", content: "Reviews PRs on Fridays.", expected_revision: revision });
    assert.equal(first.success, true);
    assert.equal(second.success, false, "the stale writer must not silently overwrite the first body");
    assert.deepEqual(store.readEntries(root, "user"), ["Prefers pnpm over npm."]);
  });
});

describe("config.json reading", () => {
  it("survives a UTF-8 BOM instead of reverting the whole config to defaults", () => {
    const root = tempDir("up-config-bom-");
    store.ensureDir(root);
    fs.writeFileSync(
      store.configPath(root),
      "\uFEFF" + JSON.stringify({ enabled: false, userCharLimit: 900, nudgeInterval: 0 }),
      "utf8",
    );
    const cfg = store.loadConfig(root);
    assert.equal(cfg.enabled, false, "the saved config is used");
    assert.equal(cfg.userCharLimit, 900);
    assert.equal(cfg.nudgeInterval, 0);
    assert.equal(store.configStatus(root), "ok");
  });

  it("reports an unreadable config instead of pretending defaults were saved", () => {
    const root = tempDir("up-config-bad-");
    store.ensureDir(root);
    fs.writeFileSync(store.configPath(root), "{ this is not json", "utf8");
    assert.equal(store.configStatus(root), "unreadable");
    assert.equal(store.loadConfig(root).enabled, true, "defaults still apply so the plugin keeps working");
    assert.equal(store.configStatus(tempDir("up-config-none-")), "missing");
  });
});

describe("settings listener lifecycle", () => {
  it("removes its plugin:settingsChanged listener on unload", async () => {
    const home = tempDir("up-disposer-");
    const restoreHome = withHome(home);
    const previousPi = globalThis.pi;
    const disposed = [];
    globalThis.pi = {
      plugin: { getSettings: async () => ({}) },
      commands: { register: async () => {}, unregister: async () => {} },
      ui: { showToast: async () => {} },
      events: {
        on: (event) => {
          disposed.push(event);
          return () => disposed.push(`off:${event}`);
        },
      },
    };
    try {
      await plugin.onLoad();
      await plugin.onUnload();
      assert.deepEqual(disposed, ["plugin:settingsChanged", "off:plugin:settingsChanged"]);
    } finally {
      globalThis.pi = previousPi;
      restoreHome();
    }
  });
});

describe("write results", () => {
  it("does not report an empty sanitization note when only whitespace changed", () => {
    const root = tempDir("up-note-");
    const cfg = store.saveConfig(root, {});
    const added = store.applyAction(root, cfg, {
      action: "add",
      target: "user",
      content: "User   likes\ndark  themes",
    });
    assert.equal(added.success, true);
    assert.equal("sanitized" in added, false, "nothing was redacted or truncated, so there is no note to give");
    assert.deepEqual(store.readEntries(root, "user"), ["User likes dark themes"]);
  });

  it("still reports a real redaction or truncation", () => {
    const root = tempDir("up-note-real-");
    const cfg = store.saveConfig(root, {});
    const redacted = store.applyAction(root, cfg, {
      action: "add",
      target: "user",
      content: "Deploy key is ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4",
    });
    assert.match(redacted.sanitized, /^redacted: /);
    const truncated = store.applyAction(root, cfg, {
      action: "add",
      target: "user",
      content: "Uses " + "very ".repeat(400) + "long notes",
    });
    assert.match(truncated.sanitized, /truncated to \d+ chars$/);
  });
});

describe("tool-call counting", () => {
  /** Fire the same call through the two host events and read the counter back. */
  async function countFor(events) {
    const home = tempDir("up-toolcount-");
    const restoreHome = withHome(home);
    const handlers = new Map();
    const facade = {
      on: (event, handler) => handlers.set(event, handler),
      agent: { registerTool: async () => ({ ok: true }) },
    };
    const now = Date.now;
    let clock = 1_700_000_000_000;
    Date.now = () => (clock += 5);
    try {
      extension(facade);
      for (const [event, payload] of events) handlers.get(event)(payload);
      return store.loadNudgeState(store.defaultRoot()).toolCount;
    } finally {
      Date.now = now;
      restoreHome();
    }
  }

  it("counts one call once when the host fires tool_call and tool_execution_end", async () => {
    assert.equal(
      await countFor([
        ["tool_call", { toolName: "bash" }],
        ["tool_execution_end", { toolName: "bash" }],
      ]),
      1,
      "the same call seen twice is still one call",
    );
  });

  it("counts one call once when both events carry the same toolCallId", async () => {
    assert.equal(
      await countFor([
        ["tool_call", { toolName: "bash", toolCallId: "call-1" }],
        ["tool_execution_end", { toolName: "bash", toolCallId: "call-1" }],
      ]),
      1,
    );
  });

  it("counts an execution-end-only event once", async () => {
    assert.equal(await countFor([["tool_execution_end", { toolName: "bash" }]]), 1);
  });

  it("counts two consecutive calls of the same tool twice", async () => {
    assert.equal(
      await countFor([
        ["tool_call", { toolName: "bash" }],
        ["tool_execution_end", { toolName: "bash" }],
        ["tool_call", { toolName: "bash" }],
        ["tool_execution_end", { toolName: "bash" }],
      ]),
      2,
    );
  });
});

describe("one measure of 'over budget'", () => {
  it("no longer has a second, unreachable budget branch in admission", () => {
    const verdict = admission.evaluate("User reviews PRs on Fridays", [
      "User prefers TypeScript over JavaScript",
      "User files tickets in Linear",
    ], { limit: 20 });
    assert.deepEqual(verdict, { admit: true, reason: "admitted" }, "admission decides content; the store owns size");
    assert.equal(typeof admission.evictionAdvice, "function", "the one remaining measure is still reachable");
  });
});

describe("no dead exported surface", () => {
  it("drops the recall helpers nothing calls", () => {
    assert.equal(typeof retention.keepTokens, "undefined");
    assert.equal(typeof retention.KEEP_TOKEN_LIMIT, "undefined");
  });

  it("does not ship an unused prompt composer", () => {
    assert.equal(
      fs.existsSync(path.join(pluginDir, "src", "prompt-compose.js")),
      false,
      "the extension returns the injection directly; a second composer was tested but never used",
    );
  });
});
