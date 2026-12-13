"use strict";

/**
 * How `manifest.json` is written and what it may contain.
 *
 *   - It was the only file the plugin wrote with a plain `fs.writeFileSync`, and it
 *     is written from a panel poll and a five-second timer per window. A crash or a
 *     reader in the middle of that write leaves a truncated manifest, and a plugin
 *     whose manifest does not parse does not load. Every other file here goes
 *     through the plugin's own atomic writer.
 *   - The CLI read the *developer's* `~/.pi-desktop/pi.sqlite` and shipped whatever
 *     providers happened to be configured on that machine.
 *   - `net.domains` was empty next to `net.anyHost: true`, so nothing was declared
 *     and the plugin's outbound hosts were invisible in the manifest.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const durable = require("../lib/durable-file.cjs");
const presets = require("../lib/presets");
const manifestBuilder = require("../tools/build-manifest");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "tools", "build-manifest.js"), "utf8");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("the manifest is published with the plugin's atomic writer", () => {
  const dir = tempDir("keypool-manifest-atomic-");
  const calls = [];
  const real = durable.atomicWrite;
  durable.atomicWrite = (file, data, options) => {
    calls.push({ file, data });
    return real(file, data, options);
  };
  try {
    manifestBuilder.writeManifestIfChanged(dir, presets.manifestProviders());
  } finally {
    durable.atomicWrite = real;
  }

  const target = path.join(dir, "manifest.json");
  assert.equal(calls.length, 1, "exactly one publish, through the durable helper");
  assert.equal(calls[0].file, target, "and it published the manifest itself");
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")),
    [],
    "no temp file survives the publish",
  );
  // A crash mid-write cannot leave a half-parsed manifest behind: the file that is
  // there is complete JSON, or it is the previous file.
  assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).id, "local.pi.keypool");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the version is declared once in the manifest builder", () => {
  // Line endings differ between a Windows and a Linux checkout, so split on both
  // and tolerate the optional carriage return: this is a source-shape check, not a
  // byte check.
  const declarations = SOURCE.split(/\r?\n/).filter((line) => /^\s*version: VERSION,?\s*$/.test(line));
  assert.equal(declarations.length, 1, "a duplicate key in an object literal is a line that silently loses");
});

test("net access declares the endpoints the catalogue actually uses", () => {
  const manifest = manifestBuilder.buildManifest(presets.manifestProviders());
  assert.ok(Array.isArray(manifest.net.domains));
  assert.ok(manifest.net.domains.length > 0, "an empty list next to anyHost declares nothing at all");
  for (const domain of manifest.net.domains) {
    assert.ok(!/[:/?#@]/.test(domain), `"${domain}" must be a bare hostname`);
  }
  assert.ok(manifest.net.domains.includes("api.openai.com"), "the curated endpoints are named");
  assert.equal(manifest.net.anyHost, true, "a provider the operator adds later still needs to work");
});

test("the CLI builds the shipped manifest from lib/catalogue.json, not from this machine", () => {
  // A home directory with a configured custom provider in it: exactly what the CLI
  // used to import into the shipped manifest.
  const home = tempDir("keypool-manifest-home-");
  const pluginDir = tempDir("keypool-manifest-out-");
  const dbDir = path.join(home, ".pi-desktop");
  fs.mkdirSync(dbDir, { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(dbDir, "pi.sqlite"));
  db.exec(
    "CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT, vendor_key TEXT, api_style TEXT, base_url TEXT, enabled INTEGER, owner_plugin_id TEXT, config_json TEXT, secret_ref TEXT, updated_at TEXT)",
  );
  db.prepare(
    "INSERT INTO providers (id, name, vendor_key, api_style, base_url, enabled, owner_plugin_id, config_json, secret_ref, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "local-machine-only-row",
    "this-machine",
    "custom",
    "chat_completions",
    "https://only-on-the-authors-laptop.test/v1",
    1,
    null,
    JSON.stringify({ models: [{ id: "local-model" }] }),
    null,
    "2026-02-11 09:00:00",
  );
  db.close();

  try {
    execFileSync(process.execPath, [path.join(__dirname, "..", "tools", "build-manifest.js"), pluginDir], {
      env: { ...process.env, USERPROFILE: home, HOME: home, HOMEDRIVE: "", HOMEPATH: "" },
      stdio: "pipe",
    });
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "manifest.json"), "utf8"));
    const ids = manifest.contributes.providers.map((provider) => provider.id);
    const curated = presets.CURATED.map((entry) => entry.id).sort();
    assert.deepEqual([...ids].sort(), curated, "the shipped list is the curated catalogue");
    assert.ok(
      !manifest.contributes.providers.some((provider) =>
        provider.baseUrl.includes("only-on-the-authors-laptop.test"),
      ),
      "no provider from the developer's own app table may be shipped",
    );
    // No source-level `pi.sqlite` check here: the builder may still mention the
    // path in prose, but it must not open one.
    assert.ok(!/readAppProviders|homedir\(\)/.test(SOURCE), "the builder no longer reads a provider database");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(pluginDir, { recursive: true, force: true });
  }
});


test("the 403 release note describes only the authentication penalty", () => {
  const manifest = manifestBuilder.buildManifest(presets.manifestProviders());
  const sentence = "A 403 is recorded without adding authentication cooldown or backoff.";
  assert.ok(manifest.changelog.includes(sentence));
  assert.ok(SOURCE.includes(sentence), "the builder literal and generated manifest use the same release note");
  assert.doesNotMatch(manifest.changelog, /stays in rotation|keeps? the key in rotation/i);
});
