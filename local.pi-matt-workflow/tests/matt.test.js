"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const plugin = require("../main.js");
const manifest = require("../manifest.json");

const PLUGIN_ROOT = path.resolve(__dirname, "..");
const SKILLS_ROOT = path.join(PLUGIN_ROOT, "skills");

// PI-Desktop reads two frontmatter keys from a skill. Anything else (the
// Claude-only `disable-model-invocation`, `argument-hint`, `allowed-tools`, ...)
// is ignored by the host, so it must not ship: see docs/skill-corpus-triage.md.
const SUPPORTED_FRONTMATTER_KEYS = ["name", "description"];

// Markdown under skills/ that is not a skill: upstream index files and the
// format/reference docs that declared skills link to. Listed explicitly so a new
// undeclared skill file can never slip in unnoticed.
const SUPPORT_DOCS = [
  "skills/upstream/engineering/README.md",
  "skills/upstream/productivity/README.md",
  "skills/upstream/engineering/setup-matt-pocock-skills/domain.md",
  "skills/upstream/engineering/setup-matt-pocock-skills/issue-tracker-github.md",
  "skills/upstream/engineering/setup-matt-pocock-skills/issue-tracker-gitlab.md",
  "skills/upstream/engineering/setup-matt-pocock-skills/issue-tracker-local.md",
  "skills/upstream/engineering/setup-matt-pocock-skills/triage-labels.md",
  "skills/upstream/productivity/teach/GLOSSARY-FORMAT.md",
  "skills/upstream/productivity/teach/LEARNING-RECORD-FORMAT.md",
  "skills/upstream/productivity/teach/MISSION-FORMAT.md",
  "skills/upstream/productivity/teach/RESOURCES-FORMAT.md",
  "skills/upstream/productivity/writing-for-agents/SKILL-MECHANICS.md",
];

const declaredSkills = manifest?.contributes?.skills || [];

function toPosix(p) {
  return p.split(path.sep).join("/");
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const filesOnDisk = walk(SKILLS_ROOT);

function rel(full) {
  return toPosix(path.relative(PLUGIN_ROOT, full));
}

// Minimal frontmatter reader: `key: value` pairs between the first two `---`
// lines, with optional quoting. Returns null when the file has no frontmatter.
function readFrontmatter(full) {
  const text = fs.readFileSync(full, "utf8");
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== "---") return null;
  const end = lines.indexOf("---", 1);
  if (end < 0) return null;
  const entries = [];
  for (const line of lines.slice(1, end)) {
    const m = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(line);
    if (!m) continue;
    entries.push([m[1], m[2].trim().replace(/^"(.*)"$/s, "$1").trim()]);
  }
  return { entries, keys: entries.map(([k]) => k), values: Object.fromEntries(entries) };
}

// Markdown outside ``` fences (example snippets legitimately link to files that
// belong to the user's project, not to this package).
function linksOutsideFences(text) {
  const links = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const m of line.matchAll(/\]\(([^)\s]+)\)/g)) links.push(m[1]);
  }
  return links;
}

describe("local.pi-matt-workflow", () => {
  it("exports async onLoad and onUnload hooks", async () => {
    assert.equal(typeof plugin.onLoad, "function");
    assert.equal(typeof plugin.onUnload, "function");
    await plugin.onLoad();
    await plugin.onUnload();
  });

  it("ships every skill markdown declared in manifest.json", () => {
    assert.ok(declaredSkills.length > 0, "expected at least one declared skill");
    for (const relPath of declaredSkills) {
      const fullPath = path.join(PLUGIN_ROOT, relPath);
      assert.equal(fs.existsSync(fullPath), true, `missing skill file: ${relPath}`);
      const content = fs.readFileSync(fullPath, "utf8");
      assert.ok(content.trim().length > 0, `empty skill file: ${relPath}`);
    }
  });

  it("keeps manifest.json and the skills directory in parity", () => {
    const declared = new Set(declaredSkills.map(toPosix));
    const onDisk = new Set(filesOnDisk.filter((f) => f.endsWith(".md")).map(rel));
    const support = new Set(SUPPORT_DOCS);

    for (const id of declared) {
      assert.equal(onDisk.has(id), true, `declared but not on disk: ${id}`);
    }

    const undeclared = [...onDisk].filter((f) => !declared.has(f) && !support.has(f));
    assert.deepEqual(undeclared, [], `skills shipped but not declared in contributes.skills: ${undeclared.join(", ")}`);

    const stale = SUPPORT_DOCS.filter((f) => !onDisk.has(f) || declared.has(f));
    assert.deepEqual(stale, [], `SUPPORT_DOCS must list existing, undeclared files: ${stale.join(", ")}`);

    for (const id of declared) {
      assert.notEqual(readFrontmatter(path.join(PLUGIN_ROOT, id)), null, `declared skill has no frontmatter: ${id}`);
    }
  });

  it("declares no frontmatter key the host does not read", () => {
    for (const id of declaredSkills) {
      const fm = readFrontmatter(path.join(PLUGIN_ROOT, id));
      assert.notEqual(fm, null, `no frontmatter: ${id}`);
      const unsupported = fm.keys.filter((k) => !SUPPORTED_FRONTMATTER_KEYS.includes(k));
      assert.deepEqual(unsupported, [], `unsupported frontmatter keys in ${id}: ${unsupported.join(", ")}`);
    }
  });

  it("gives every skill a unique kebab-case name and a unique description", () => {
    const names = new Map();
    const descriptions = new Map();

    for (const id of declaredSkills) {
      const fm = readFrontmatter(path.join(PLUGIN_ROOT, id));
      const base = path.basename(id, ".md");
      const name = fm.values.name || "";
      const description = fm.values.description || "";

      assert.match(name, /^[a-z0-9]+(-[a-z0-9]+)*$/, `name is not kebab-case in ${id}: "${name}"`);
      assert.equal(name, base.toLowerCase(), `name must match the file name in ${id}`);
      assert.equal(names.has(name), false, `duplicate skill name "${name}": ${names.get(name)} and ${id}`);
      names.set(name, id);

      assert.ok(description.length >= 40, `description too short in ${id}`);
      assert.equal(descriptions.has(description), false, `duplicate description in ${descriptions.get(description)} and ${id}`);
      descriptions.set(description, id);
    }
  });

  it("resolves every relative doc link from a declared skill", () => {
    for (const id of declaredSkills) {
      const full = path.join(PLUGIN_ROOT, id);
      for (const target of linksOutsideFences(fs.readFileSync(full, "utf8"))) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue;
        const resolved = path.resolve(path.dirname(full), target.split("#")[0]);
        assert.equal(fs.existsSync(resolved), true, `dead link in ${id}: ${target}`);
      }
    }
  });

  it("ships no shell scripts or Codex agent metadata", () => {
    const hostSpecific = filesOnDisk.filter((f) => f.endsWith(".sh") || toPosix(f).includes("/agents/"));
    assert.deepEqual(hostSpecific.map(rel), [], "the package must not ship bash templates or agents/openai.yaml");
  });

  it("claims no capability the plugin does not use", () => {
    const permissions = manifest.permissions || [];
    assert.deepEqual(permissions, [], `unused manifest permissions: ${permissions.join(", ")}`);
  });

  it("writes trigger descriptions as 'Use when' and separates the two grill skills", () => {
    const byName = {};
    for (const id of declaredSkills) {
      const fm = readFrontmatter(path.join(PLUGIN_ROOT, id));
      byName[fm.values.name] = fm.values.description;
    }

    for (const name of ["wait-what", "grill-me", "grill-with-docs", "ask-matt", "implement"]) {
      assert.match(byName[name], /^Use when the user /, `${name} description is not a user trigger`);
    }

    assert.match(byName["grill-me"], /grill-with-docs/, "grill-me must point at grill-with-docs");
    assert.match(byName["grill-with-docs"], /grill-me/, "grill-with-docs must point at grill-me");
    assert.notEqual(byName["grill-me"], byName["grill-with-docs"]);
  });
});
