"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const guard = require("../guard.js");
const plugin = require("../main.js");

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(__dirname, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("pi.workspace-file-guard classifier & env formatter", () => {
  it("allows workspace files and blocks reserved/junk roots", () => {
    const projectRoot = makeTempDir("wfg-proj-");
    const scratch = makeTempDir("wfg-scratch-");

    const inside = guard.classify("Temp/tests/unit.log", projectRoot, { scratch });
    assert.equal(inside.allowed, true);

    const scratchTarget = guard.classify(path.join(scratch, "run.log"), projectRoot, { scratch });
    assert.equal(scratchTarget.allowed, true);

    const tmpTarget = guard.classify(path.join(os.tmpdir(), "leak.txt"), projectRoot, {
      scratch,
      explicit: true,
    });
    assert.equal(tmpTarget.allowed, false);

    assert.equal(guard.isReservedRoot(os.homedir()), true);
    assert.equal(guard.isReservedRoot(os.tmpdir()), true);
    assert.equal(guard.resolveToolRoot({}).ok, false);
  });

  it("formats env assignments for bash and powershell", () => {
    const env = { TMP: "/proj/Temp", NOTE: "it's ok" };
    const bashOut = guard.formatEnv(env, "bash");
    assert.match(bashOut, /export TMP='\/proj\/Temp'/);
    assert.match(bashOut, /export NOTE='it'\\''s ok'/);

    const psOut = guard.formatEnv(env, "powershell");
    assert.match(psOut, /\$env:TMP = '\/proj\/Temp'/);
    assert.match(psOut, /\$env:NOTE = 'it''s ok'/);
  });
});

describe("pi.workspace-file-guard plugin lifecycle & tools", () => {
  it("registers all 4 tools and evaluates workspace root + check_path", async () => {
    const prevPi = globalThis.pi;
    const projectRoot = makeTempDir("wfg-ws-");
    const tools = new Map();

    globalThis.pi = {
      workspace: {
        get: async () => ({ path: projectRoot }),
      },
      agent: {
        registerTool: async (t) => tools.set(t.name, t),
        unregisterTool: async (name) => tools.delete(name),
      },
    };

    try {
      await plugin.onLoad();
      // registerTool gained assess_command: the tool set is part of the contract.
      assert.deepEqual([...tools.keys()].sort(), ["assess_command", "check_path", "project_root", "temp_env", "tmp_layout"]);

      const rootRes = await tools.get("project_root").execute({});
      assert.equal(rootRes.ok, true);
      assert.equal(rootRes.projectRoot, projectRoot);

      const okCheck = await tools.get("check_path").execute({ path: "src/index.js" });
      assert.equal(okCheck.ok, true);
      assert.equal(okCheck.allowed, true);

      const missingPath = await tools.get("check_path").execute({});
      assert.equal(missingPath.ok, false);
    } finally {
      await plugin.onUnload();
      assert.equal(tools.size, 0);
      globalThis.pi = prevPi;
    }
  });
});
