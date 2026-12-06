"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const plugin = require("../main.js");
const manifest = require("../manifest.json");

const PLUGIN_ROOT = path.resolve(__dirname, "..");

describe("local.pi-matt-workflow", () => {
  it("exports async onLoad and onUnload hooks", async () => {
    assert.equal(typeof plugin.onLoad, "function");
    assert.equal(typeof plugin.onUnload, "function");
    await plugin.onLoad();
    await plugin.onUnload();
  });

  it("ships every skill markdown declared in manifest.json", () => {
    const skills = manifest?.contributes?.skills || [];
    assert.ok(skills.length > 0, "expected at least one declared skill");
    for (const rel of skills) {
      const fullPath = path.join(PLUGIN_ROOT, rel);
      assert.equal(fs.existsSync(fullPath), true, `missing skill file: ${rel}`);
      const content = fs.readFileSync(fullPath, "utf8");
      assert.ok(content.trim().length > 0, `empty skill file: ${rel}`);
    }
  });
});
