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

describe("pi.workspace-file-guard refusals", () => {
  it("never lets explicit:true lift a credential store", () => {
    // `explicit` is the model's own claim, and the plugin cannot verify it, so it
    // may lift an ordinary outside-project destination but never a private-key or
    // secrets store. Desktop/Downloads were already refused and stay refused.
    const projectRoot = makeTempDir("wfg-cred-");
    const scratch = makeTempDir("wfg-cred-scratch-");
    const home = os.homedir();
    const stores = [
      path.join(home, ".ssh", "id_rsa"),
      path.join(home, ".ssh", "config"),
      path.join(home, ".aws", "credentials"),
      path.join(home, ".pi-desktop", "secrets", "x.txt"),
      path.join(home, ".netrc"),
    ];
    for (const target of stores) {
      for (const options of [{ scratch }, { scratch, explicit: true }]) {
        const result = guard.classify(target, projectRoot, options);
        assert.equal(result.allowed, false, `${target} explicit=${Boolean(options.explicit)}`);
        assert.match(result.reasons.join("; "), /credential store/, target);
      }
    }

    const desktop = path.join(home, "Desktop", "leak.txt");
    assert.equal(guard.classify(desktop, projectRoot, { scratch, explicit: true }).allowed, false);

    // Sanity: explicit still lifts a plain outside-project path, so the refusal
    // above is specific to credential stores rather than a broken feature.
    const ordinary = path.join(home, "wfg-explicit-target", "file.txt");
    assert.equal(guard.classify(ordinary, projectRoot, { scratch, explicit: true }).allowed, true);
  });

  it("refuses a UNC path before touching the filesystem", () => {
    // Regression: `lstatSync` on `\\server\share\x` is a synchronous SMB round-trip
    // (2.7 s against an unknown host here) and contacts a share nobody named.
    const projectRoot = makeTempDir("wfg-unc-");
    const scratch = makeTempDir("wfg-unc-scratch-");
    const original = { lstatSync: fs.lstatSync, realpathSync: fs.realpathSync, statSync: fs.statSync };
    const touched = [];
    const guardCall = (name) => (target, ...rest) => {
      if (/^(?:\\\\|\/\/)/.test(String(target))) {
        touched.push(`${name}:${target}`);
        const error = new Error("ENOENT");
        error.code = "ENOENT";
        throw error;
      }
      return original[name].call(fs, target, ...rest);
    };
    fs.lstatSync = guardCall("lstatSync");
    fs.realpathSync = guardCall("realpathSync");
    fs.statSync = guardCall("statSync");
    try {
      const started = Date.now();
      const result = guard.classify("\\\\server\\share\\x.txt", projectRoot, { scratch });
      const elapsed = Date.now() - started;
      assert.equal(result.allowed, false);
      assert.match(result.reasons.join("; "), /UNC\/network path/);
      assert.deepEqual(touched, [], "no filesystem call may target the share");
      assert.ok(elapsed < 500, `UNC probe took ${elapsed} ms`);

      const reverse = guard.classify("//server/share/y.txt", projectRoot, { scratch });
      assert.equal(reverse.allowed, false);
      assert.deepEqual(touched, []);
    } finally {
      fs.lstatSync = original.lstatSync;
      fs.realpathSync = original.realpathSync;
      fs.statSync = original.statSync;
    }
  });

  it("refuses a project root that does not exist or is not a directory", () => {
    // canonicalPath() used to canonicalize the nearest existing ancestor and bless
    // the missing candidate, so `C:\no\such\dir` became a project root.
    const projectRoot = makeTempDir("wfg-root-");
    const missing = path.join(projectRoot, "no-such-dir");
    const missingRoot = guard.resolveToolRoot({ explicit: missing });
    assert.equal(missingRoot.ok, false);
    assert.match(missingRoot.error, /does not exist/);

    const file = path.join(projectRoot, "not-a-dir.txt");
    fs.writeFileSync(file, "x");
    const fileRoot = guard.resolveToolRoot({ explicit: file });
    assert.equal(fileRoot.ok, false);
    assert.match(fileRoot.error, /not a directory/);

    assert.equal(guard.resolveToolRoot({ explicit: projectRoot }).ok, true);
    assert.equal(guard.resolveToolRoot({ explicit: "\\\\server\\share\\proj" }).ok, false);
  });
});

describe("pi.workspace-file-guard tool argument contract", () => {
  async function withTools(settings, run) {
    const prevPi = globalThis.pi;
    const projectRoot = makeTempDir("wfg-args-");
    const tools = new Map();
    globalThis.pi = {
      workspace: { get: async () => ({ path: projectRoot }) },
      plugin: { getSettings: async () => settings },
      agent: {
        registerTool: async (t) => tools.set(t.name, t),
        unregisterTool: async (name) => tools.delete(name),
      },
    };
    try {
      await plugin.onLoad();
      return await run(tools, projectRoot);
    } finally {
      await plugin.onUnload();
      globalThis.pi = prevPi;
    }
  }

  it("rejects a non-string path instead of coercing it", async () => {
    await withTools({}, async (tools, projectRoot) => {
      for (const badPath of [12345, true, { toString: () => "x" }, null]) {
        const result = await tools.get("check_path").execute({ path: badPath });
        assert.equal(result.ok, false, `path=${String(badPath)}`);
        assert.match(result.error, /must be a string/);
      }
      // A real filename that happens to be numeric still works as a string.
      const numeric = await tools.get("check_path").execute({ path: "12345" });
      assert.equal(numeric.ok, true);
      assert.equal(numeric.allowed, true);
      assert.equal(numeric.path, path.join(projectRoot, "12345"));
    });
  });

  it("refuses a credential store through check_path, with and without explicit", async () => {
    await withTools({}, async (tools) => {
      const key = path.join(os.homedir(), ".ssh", "id_rsa");
      for (const args of [{ path: key }, { path: key, explicit: true }]) {
        const result = await tools.get("check_path").execute(args);
        assert.equal(result.allowed, false, JSON.stringify(args));
        assert.match(result.reasons.join("; "), /credential store/);
      }
      const viaTilde = await tools.get("check_path").execute({ path: "~/.pi-desktop/secrets/x.txt", explicit: true });
      assert.equal(viaTilde.allowed, false);
      assert.match(viaTilde.reasons.join("; "), /credential store/);
      const windowsStyle = await tools.get("check_path").execute({ path: "~\\.pi-desktop\\secrets\\x.txt", explicit: true });
      assert.equal(windowsStyle.allowed, false);
    });
  });

  it("rejects an unknown shell instead of silently using the platform default", async () => {
    await withTools({}, async (tools) => {
      const bogus = await tools.get("temp_env").execute({ shell: "fish" });
      assert.equal(bogus.ok, false);
      assert.match(bogus.error, /shell must be one of/);
      const ok = await tools.get("temp_env").execute({ shell: "json" });
      assert.equal(ok.ok, true);
      assert.equal(ok.shell, "json");
      const none = await tools.get("temp_env").execute({});
      assert.equal(none.ok, true);
      assert.equal(none.shell, guard.defaultShell());
    });
  });

  it("never answers allow for a credential read, in the default mode", async () => {
    await withTools({}, async (tools) => {
      for (const command of ["cat ~/.ssh/id_rsa", "grep -r password ~/.ssh", "head -n 5 ~/.pi-desktop/secrets/key.txt"]) {
        const result = await tools.get("assess_command").execute({ command });
        assert.equal(result.ok, true, command);
        assert.notEqual(result.decision, "allow", command);
        assert.equal(result.decision, "ask", command);
        assert.equal(result.policy.block, false, command);
        assert.match(result.reasons.join("; "), /credential store/, command);
      }
      // A benign read is still allowed, so the escalation is specific.
      const benign = await tools.get("assess_command").execute({ command: "git status" });
      assert.equal(benign.decision, "allow");
    });
  });

  it("blocks a PowerShell recursive delete in deny mode", async () => {
    await withTools({ commandPolicy: "deny" }, async (tools) => {
      const result = await tools.get("assess_command").execute({ command: "Remove-Item -Recurse -Force C:\\Users\\ACER\\Documents" });
      assert.equal(result.decision, "deny");
      assert.equal(result.policy.mode, "deny");
      assert.equal(result.policy.block, true);
    });
  });
});
