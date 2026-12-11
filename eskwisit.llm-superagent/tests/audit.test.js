"use strict";

// Host-contract audit: the real host refuses `.git`, `.ssh` and the other credential folders for every
// plugin fs call, carries `code` on its errors, and drops arguments its schema does not declare.
// These tests cover what that refusal and that contract imply for this plugin.

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ROOT, loadMain, sandbox, fakePi, put, get, withHome } = require("./helpers.js");

const model = (key) => {
  const [providerId, modelId] = key.split("/");
  return { key, providerId, providerName: providerId, modelId, availableForSubagents: true, supportsReasoning: true, thinkingLevels: ["low", "medium", "high"] };
};
const MODELS = [
  model("acct-a/claude-opus-5-5"),
  model("acct-b/claude-opus-5-5"),
  model("google/gemini-3.8-pro"),
];

const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
});

async function setup(settings = {}) {
  const dirs = sandbox();
  const restore = withHome(dirs.home);
  cleanups.push(() => {
    restore();
    fs.rmSync(dirs.base, { recursive: true, force: true });
  });
  const pi = fakePi(dirs, { settings, models: MODELS });
  const main = loadMain(pi);
  await main.onLoad();
  const call = (name, args) => pi.call(`superagent_${name}`, args);
  const state = () => JSON.parse(get(dirs, ".superagent/state.json") || "null");
  return { dirs, pi, main, t: main.__t, call, state };
}

const one = (name, type = "code") => ({ kind: "accept", title: name, name, type, acknowledgement: `On it: ${name}.` });
async function accept(env, text, decision) {
  const intake = await env.call("intake", { text });
  return env.call("route", { decisions: [{ ...decision, trigger_id: intake.trigger_id }] });
}

describe("the host refuses repository internals", () => {
  it("promote asks for no .git path and leaves git unknown until a worker reports it", async () => {
    const env = await setup();
    // the workspace really is a repository; only the host's policy keeps the plugin out of it
    put(env.dirs, ".git/HEAD", "ref: refs/heads/main\n");
    const intake = await env.call("intake", { text: "two things" });
    const out = await env.call("route", {
      decisions: [{
        kind: "accept", acknowledgement: "On it: two things.", trigger_id: intake.trigger_id,
        tickets: [
          { title: "Rename Save", name: "rename save", type: "code", scope: "rename the Save button" },
          { title: "Dark mode", name: "dark toggle", type: "code", scope: "add a dark-mode toggle" },
        ],
      }],
    });
    assert.equal(out.results[0].ok, true, out.results[0].error);
    assert.deepEqual(env.pi.denied, [], "no fs call reaches a segment the host refuses");
    assert.equal(env.state().vcs, undefined, "git stays unknown until a worker confirms it");
    assert.equal((out.launch || []).length, 1, "without a known repository the writers run one at a time");
  });
});

describe("config: persistence order, and reads that touch nothing", () => {
  it("a settings patch the state transaction refuses is not persisted either", async () => {
    const env = await setup();
    await env.call("intake", { text: "hi" });
    const write = env.pi.fs.writeText;
    env.pi.fs.writeText = async (p, content) => {
      if (String(p).endsWith("state.json")) {
        throw Object.assign(new Error("PERMISSION_DENIED: .superagent/state.json"), { code: "PERMISSION_DENIED" });
      }
      return write(p, content);
    };
    await assert.rejects(() => env.call("config", { action: "set", paused: true }), /state|permission/i);
    env.pi.fs.writeText = write;
    assert.equal(env.pi.store.paused, undefined, "the policy was not written when its effects could not be committed");
    const shown = await env.call("config", { action: "get" });
    assert.equal(shown.paused, false);
  });

  it("a read-only config get rewrites no worker definition", async () => {
    const env = await setup();
    await env.pi.call("superagent", {});
    const file = path.join(env.dirs.home, ".agents", "subagents", "superagent-writer.md");
    const mine = "---\nname: superagent-writer\ndescription: my own copy\n---\n";
    fs.writeFileSync(file, mine);
    const shown = await env.call("config", { action: "get" });
    assert.equal(shown.policy.mode, "observe");
    assert.equal(fs.readFileSync(file, "utf8"), mine, "a get leaves the shared sub-agent folder alone");
  });

  it("a read-only call creates no workflow state file and no recovery copy", async () => {
    const env = await setup();
    const state = path.join(env.dirs.workspace, ".superagent", "state.json");
    assert.equal(fs.existsSync(state), false);
    await env.call("config", { action: "get" });
    assert.equal(fs.existsSync(state), false, "nothing changed, so nothing is written");
    assert.equal(fs.existsSync(`${state}.previous`), false, "and no recovery copy either");
    // a call that changes the workflow still commits
    await env.call("intake", { text: "hi" });
    assert.equal(env.state().schema, 1);
  });
});

describe("the intake contract", () => {
  it("records the person as the sender whatever the arguments say", async () => {
    const env = await setup();
    const intake = await env.call("intake", { text: "hi", actor: "mallory" });
    assert.equal(env.state().triggers[intake.trigger_id].actor.id, "person", "the sender is always the person");
  });
});

describe("two host processes on one workspace", () => {
  it("retries the state transaction once when a newer revision was committed meanwhile", async () => {
    const env = await setup();
    const file = path.join(env.dirs.workspace, ".superagent", "state.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ schema: 1, seq: 0 }));
    let calls = 0;
    const out = await env.t.withState(async (state) => {
      calls++;
      if (calls === 1) {
        const other = JSON.parse(fs.readFileSync(file, "utf8"));
        other.seq = 7; // the second host process committed meanwhile
        fs.writeFileSync(file, JSON.stringify(other));
      }
      state.notes = [`call ${calls}`];
      return { calls };
    });
    assert.equal(calls, 2, "the transaction ran again on the newer revision");
    assert.equal(out.calls, 2);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.seq, 7, "the other process's revision is kept, not overwritten");
    assert.deepEqual(saved.notes, ["call 2"]);
  });
});

describe("the worker definitions and the shared folder", () => {
  it("installs in ~/.agents/subagents for a plugin app object without a runtime field", async () => {
    const env = await setup();
    // the host's plugin app object: version, locale, capabilities, appearance, theme. No `runtime`.
    env.pi.app = {
      getVersion: () => "0.24.0", getLocale: () => "en", getCapabilities: () => ({ fs: true }),
      getAppearance: () => ({ theme: "dark" }), setTheme: () => {}, runtime: "workbench",
    };
    await env.main.onLoad();
    assert.ok(fs.existsSync(path.join(env.dirs.home, ".agents", "subagents", "superagent-writer.md")), "the shared sub-agent folder");
    assert.equal(fs.existsSync(path.join(env.dirs.data, "subagents", "superagent-writer.md")), false, "never the plugin data folder");
  });

  it("carries no fallbackModels: the host and the key pool own account failover", async () => {
    const env = await setup();
    await env.pi.call("superagent", {});
    for (const agent of env.t.AGENTS) {
      const text = fs.readFileSync(path.join(env.dirs.home, ".agents", "subagents", `${agent}.md`), "utf8");
      assert.doesNotMatch(text, /^fallbackModels:/m, agent);
    }
  });
});

describe("model limits", () => {
  it("takes an account's reset time from the worker's own text", async () => {
    const env = await setup();
    const a = await accept(env, "first", one("first"));
    const from = a.launch[0].model;
    await env.call("ticket", {
      action: "report", ticket: "first", turn: 1, attempt: 1, outcome: "error",
      error: "429 rate_limit_error: Rate limit reached for the account. Please try again in 2m0s.",
    });
    const cooled = env.state().cooldown[from.split("/")[0]];
    assert.ok(cooled, "the account is cooling");
    const ms = Date.parse(cooled.until) - Date.now();
    assert.ok(ms > 60_000 && ms < 200_000, `the reset time came from the text, not a flat 15 min: ${ms}ms`);
  });

  it("keeps the flat cooldown when the text carries no reset time", async () => {
    const env = await setup();
    const a = await accept(env, "first", one("first"));
    const from = a.launch[0].model;
    await env.call("ticket", {
      action: "report", ticket: "first", turn: 1, attempt: 1, outcome: "error",
      error: "429 rate_limit_error: This request would exceed your account's rate limit.",
    });
    const ms = Date.parse(env.state().cooldown[from.split("/")[0]].until) - Date.now();
    assert.ok(ms > 800_000 && ms <= 900_000, `the default 15 min: ${ms}ms`);
  });
});

describe("the shipped prompts", () => {
  it("run no two sentences together", () => {
    const dirs = [path.join(ROOT, "prompts", "team"), path.join(ROOT, "prompts", "roles")];
    const glued = [];
    for (const dir of dirs) {
      for (const name of fs.readdirSync(dir)) {
        const lines = fs.readFileSync(path.join(dir, name), "utf8").split(/\r?\n/);
        lines.forEach((line, i) => {
          for (const m of line.matchAll(/[a-z]{2}\.[A-Z][a-z]/g)) glued.push(`${path.relative(ROOT, path.join(dir, name))}:${i + 1}: ${m[0]}`);
        });
      }
    }
    assert.deepEqual(glued, []);
  });
});

// The sandbox home is what the persona target must use; this guards the test harness itself.
it("the fake host refuses the same credential segments as the real one", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-host-"));
  try {
    const dirs = { base, workspace: path.join(base, "workspace"), data: path.join(base, "data"), home: path.join(base, "home") };
    for (const d of [dirs.workspace, dirs.data, dirs.home]) fs.mkdirSync(d, { recursive: true });
    const pi = fakePi(dirs, {});
    for (const segment of [".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker"]) {
      await assert.rejects(() => pi.fs.readText(`${segment}/HEAD`), (e) => e.code === "PERMISSION_DENIED", segment);
    }
    assert.equal(pi.denied.length, 6);
    await assert.rejects(() => pi.fs.writeText("../escape.txt", "x"), (e) => e.code === "PERMISSION_DENIED");
    await assert.rejects(() => pi.fs.readText(".superagent/state.json"), (e) => e.code === "NOT_FOUND");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
