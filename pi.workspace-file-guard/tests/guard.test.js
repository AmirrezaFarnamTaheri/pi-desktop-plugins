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
  it("refuses a credential store that is itself the project root or the scratch root", () => {
    // The credential tier must run before *both* containment approvals. Checked
    // after them, a project opened at ~/.ssh or PI_SCRATCH_DIR=~/.ssh returned
    // allowed:true for a private-key store, because containment won.
    const fakeHome = makeTempDir("wfg-cred-home-");
    const ssh = path.join(fakeHome, ".ssh");
    const secrets = path.join(fakeHome, ".pi-desktop", "secrets");
    fs.mkdirSync(ssh, { recursive: true });
    fs.mkdirSync(secrets, { recursive: true });
    fs.writeFileSync(path.join(ssh, "id_rsa"), "x");
    const projectRoot = makeTempDir("wfg-cred-own-");
    const originalHome = os.homedir;
    os.homedir = () => fakeHome;
    try {
      const cases = [
        { label: "~/.ssh as the project root", target: "id_rsa", root: ssh, options: { scratch: projectRoot } },
        { label: "~/.ssh as the scratch root", target: path.join(ssh, "id_rsa"), root: projectRoot, options: { scratch: ssh } },
        { label: "secrets as the project root", target: "x.txt", root: secrets, options: { scratch: projectRoot } },
        { label: "secrets as the scratch root", target: path.join(secrets, "x.txt"), root: projectRoot, options: { scratch: secrets } },
      ];
      for (const { label, target, root, options } of cases) {
        const result = guard.classify(target, root, options);
        assert.equal(result.allowed, false, label);
        assert.match(result.reasons.join("; "), /credential store/, label);
      }
      // Sanity: ordinary containment still allows ordinary files, so the refusal
      // is specific to the credential store rather than a broken feature.
      assert.equal(guard.classify("notes.txt", projectRoot, { scratch: projectRoot }).allowed, true);
    } finally {
      os.homedir = originalHome;
    }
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
      // The backslash form is a credential path only on Windows; on POSIX
      // `~\.pi-desktop\secrets\x.txt` is an ordinary filename with backslashes in
      // it, so asserting it refused was meaningless there and failed on Linux.
      // Native separators exercise the same rule on every platform, and the slash
      // form above stays unconditional.
      const nativeStyle = await tools.get("check_path").execute({
        path: ["~", ".pi-desktop", "secrets", "x.txt"].join(path.sep),
        explicit: true,
      });
      assert.equal(nativeStyle.allowed, false);
      assert.match(nativeStyle.reasons.join("; "), /credential store/);
      if (process.platform === "win32") {
        const windowsStyle = await tools.get("check_path").execute({ path: "~\\.pi-desktop\\secrets\\x.txt", explicit: true });
        assert.equal(windowsStyle.allowed, false);
        assert.match(windowsStyle.reasons.join("; "), /credential store/);
      }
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

describe("pi.workspace-file-guard explicit destination escapes", () => {
  it("refuses a logon-persistence path even with explicit", () => {
    // AppData\Roaming is a reserved *project root*, but as an explicit write
    // target it was blessed: Start Menu\Programs\Startup\x.cmd is run at logon.
    const projectRoot = makeTempDir("wfg-startup-");
    const scratch = makeTempDir("wfg-startup-scratch-");
    const home = os.homedir();
    const targets = [
      path.join(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "x.cmd"),
      path.join(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "x.lnk"),
      path.join(home, ".config", "autostart", "x.desktop"),
      path.join(home, "Library", "LaunchAgents", "x.plist"),
    ];
    for (const target of targets) {
      const result = guard.classify(target, projectRoot, { scratch, explicit: true });
      assert.equal(result.allowed, false, target);
      assert.match(result.reasons.join("; "), /persistence/i, target);
    }
  });

  it("refuses a credential file reached through an ADS suffix or a trailing dot", () => {
    // `.npmrc:ads` is an alternate data stream of `.npmrc`; Win32 also strips a
    // trailing dot, so `.netrc.` is the directory `.netrc`.
    const projectRoot = makeTempDir("wfg-ads-");
    const scratch = makeTempDir("wfg-ads-scratch-");
    const home = os.homedir();
    const targets = [
      path.join(home, ".npmrc:ads"),
      path.join(home, ".npmrc."),
      path.join(home, ".netrc.", "x"),
      path.join(home, ".git-credentials:ads"),
      path.join(home, ".ssh.", "x"),
      path.join(home, ".ssh", "id_rsa."),
    ];
    for (const target of targets) {
      for (const options of [{ scratch }, { scratch, explicit: true }]) {
        const result = guard.classify(target, projectRoot, options);
        assert.equal(result.allowed, false, `${target} explicit=${Boolean(options.explicit)}`);
        assert.match(result.reasons.join("; "), /credential/i, target);
      }
    }
    // The suffix rule must not claim ordinary files.
    assert.equal(guard.classify("notes.txt:2", projectRoot, { scratch }).allowed, true);
  });

  it("refuses an AppData\\Roaming target reached through a scratch override", () => {
    // PI_SCRATCH_DIR=%USERPROFILE% made every path under home "inside PI scratch".
    const projectRoot = makeTempDir("wfg-scratch-own-");
    const result = guard.classify(path.join(os.homedir(), "AppData", "Roaming", "x"), projectRoot, {
      scratch: os.homedir(),
    });
    assert.equal(result.allowed, false);
    assert.doesNotMatch(result.reasons.join("; "), /inside PI scratch/);
  });

  it("does not lift agent instructions or another plugin's code with explicit", () => {
    const projectRoot = makeTempDir("wfg-agent-");
    const scratch = makeTempDir("wfg-agent-scratch-");
    const home = os.homedir();
    const targets = [
      path.join(home, ".codex", "AGENTS.md"),
      path.join(home, ".codex", "config.toml"),
      path.join(home, ".pi", "agent", "AGENTS.md"),
      path.join(home, ".pi-desktop", "plugins", "pi.some-other-plugin", "x.js"),
    ];
    for (const target of targets) {
      const result = guard.classify(target, projectRoot, { scratch, explicit: true });
      assert.equal(result.allowed, false, target);
    }
  });
});

describe("pi.workspace-file-guard assess_command argument contract", () => {
  async function withSettings(settings, run) {
    const prevPi = globalThis.pi;
    const projectRoot = makeTempDir("wfg-assess-");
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
      return await run(tools);
    } finally {
      await plugin.onUnload();
      globalThis.pi = prevPi;
    }
  }

  it("rejects a non-string command instead of assessing an empty line", async () => {
    await withSettings({}, async (tools) => {
      for (const bad of [["rm", "-rf", "/"], 42, null, { command: "rm -rf /" }]) {
        const result = await tools.get("assess_command").execute({ command: bad });
        assert.equal(result.ok, false, JSON.stringify(bad));
        assert.match(result.error, /command must be a string/, JSON.stringify(bad));
      }
      const denied = await tools.get("assess_command").execute({ command: "rm -rf build" });
      assert.equal(denied.ok, true);
      assert.equal(denied.decision, "deny");
    });
  });

  it("reports an unknown commandPolicy instead of falling open to observe", async () => {
    await withSettings({ commandPolicy: "bogus" }, async (tools) => {
      const result = await tools.get("assess_command").execute({ command: "rm -rf build" });
      assert.equal(result.ok, false);
      assert.match(result.error, /commandPolicy/);
    });
  });
});
