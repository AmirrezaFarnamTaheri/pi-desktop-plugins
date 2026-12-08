"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const admission = require("../src/admission.cjs");

const store = ["User prefers TypeScript over JavaScript", "User files tickets in Linear"];

describe("sentinel", () => {
  it("matches the token whole, case-folded, on the first non-empty line", () => {
    assert.equal(admission.isKillPhrase("NO_INGEST"), true);
    assert.equal(admission.isKillPhrase("  no_ingest  "), true);
    assert.equal(admission.isKillPhrase("\n\nNO_INGEST\nbecause nothing new"), true);
    assert.equal(admission.isKillPhrase("NO_INGEST because"), false, "extra words are not the sentinel");
    assert.equal(admission.isKillPhrase("maybe"), false);
  });
});

describe("evaluate", () => {
  it("admits a new fact", () => {
    const result = admission.evaluate("User reviews PRs on Fridays", store);
    assert.equal(result.admit, true);
  });

  it("rejects noise and control tokens", () => {
    assert.match(admission.evaluate("short", store).reason, /too short/);
    assert.match(admission.evaluate("NO_INGEST", store).reason, /control token/);
  });

  it("rejects a duplicate and names the entry", () => {
    const result = admission.evaluate("User files tickets in Linear", store);
    assert.equal(result.admit, false);
    assert.match(result.reason, /entry 2/);
  });

  it("rejects a near-duplicate by content words rather than by exact text", () => {
    const result = admission.evaluate("The user prefers TypeScript over JavaScript", store);
    assert.equal(result.admit, false);
    assert.match(result.reason, /near-duplicate|duplicate/);
  });

  it("reports the budget only when a limit is supplied", () => {
    assert.equal(admission.evaluate("User reviews PRs on Fridays", store, { limit: 20 }).admit, false);
    assert.equal(admission.evaluate("User reviews PRs on Fridays", store).admit, true);
  });
});
