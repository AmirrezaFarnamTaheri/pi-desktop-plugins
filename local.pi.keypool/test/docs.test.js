"use strict";

/**
 * Claims the README makes about loss and locking, checked against the words the
 * code can actually keep.
 *
 * A document that promises less loss than the code can deliver is worse than no
 * document: it is the sentence an operator quotes back when the keys are gone. So
 * the two claims that were wrong are pinned here next to the code they describe.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const readme = fs.readFileSync(path.join(__dirname, "..", "README.md"), "utf8");

test("the README does not claim the backup is exactly one save behind", () => {
  // The primary is replaced first and the backup is written afterwards, so a failed
  // backup write leaves an older `.bak` in place while later primary saves land.
  // Recovery from it can lose one or more saves, and how many is unknowable.
  for (const claim of ["is always one save behind", "loses the most recent one", "that save is not gone"]) {
    assert.ok(!readme.includes(claim), `the README still claims "${claim}"`);
  }
  assert.match(readme, /one or more saves/i, "the README must say how much a recovery can lose");
  assert.match(
    readme,
    /quarantined\s+`<provider>\.json\.corrupt-<timestamp>`/,
    "and it must distinguish the quarantined corrupt file from an intact copy of a save",
  );
  assert.match(
    readme,
    /failed to parse/i,
    "the quarantined file holds bytes that did not parse, not a guaranteed good copy",
  );
});

test("the README describes the lock as owner-based, not time-based", () => {
  // A writer paused inside the critical section still owns its lock; only an owner
  // that is not running loses one.
  assert.ok(
    !/older than ten minutes|ten-minute/i.test(readme),
    "elapsed time is not evidence that a writer is gone",
  );
  assert.match(readme, /rename/i, "the reclaim/release protocol has to be stated, not implied");
  assert.match(readme, /token/i, "the lock names an owner identity, not just a pid");
});
