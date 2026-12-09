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

/**
 * The case the pairwise loop cannot see: no single entry is 0.8 similar to the
 * candidate, but three entries are near-identical to each other, so the
 * candidate is the fourth copy of one fact.
 */
const triplet = [
  "User prefers TypeScript for all new backend services",
  "User prefers TypeScript for all new frontend services",
  "User prefers TypeScript for all new internal services",
];
const clustered = triplet.concat(["Ships releases every thursday morning"]);

describe("cluster admission", () => {
  it("rejects a fourth variant of an existing triplet, naming the cluster", () => {
    const candidate = "User prefers TypeScript for all new external services";
    // Below the pairwise threshold against every single entry, so today's rule
    // says nothing about it.
    for (const entry of triplet) {
      assert.ok(admission.similarity(entry, candidate) < admission.NEAR_DUPLICATE);
    }

    const result = admission.evaluate(candidate, clustered);
    assert.equal(result.admit, false);
    assert.match(result.reason, /merges a cluster of 3 near-identical entries/);
    assert.match(result.reason, /indices 1, 2, 3/);
    assert.match(result.reason, /replace one of them instead of adding a fourth/);
    // The reason quotes the members, not the candidate: the caller has to go and
    // edit one of the entries that already exist.
    assert.match(result.reason, /User prefers TypeScript for all/);
    assert.deepEqual(result.cluster.indices, [1, 2, 3]);
    assert.equal(result.cluster.size, 3);
    assert.equal("candidates" in result, false, "the budget branch is the only one with candidates");
  });

  it("still admits a genuinely new entry", () => {
    const result = admission.evaluate("Ships a release every Tuesday lunchtime", clustered);
    assert.deepEqual(result, { admit: true, reason: "admitted" });
  });

  it("can be switched off", () => {
    const off = admission.evaluate(
      "User prefers TypeScript for all new external services",
      clustered,
      { cluster: false },
    );
    assert.deepEqual(off, { admit: true, reason: "admitted" });
  });

  it("leaves every pre-existing reason byte-identical", () => {
    const exact = admission.evaluate("NO_INGEST", clustered);
    assert.deepEqual(exact, { admit: false, reason: "NO_INGEST is a control token, not an entry" });

    const short = admission.evaluate("short", clustered);
    assert.deepEqual(short, {
      admit: false,
      reason: "too short to be a durable fact (5 chars); state it in a sentence",
    });

    const duplicate = admission.evaluate("User prefers TypeScript for all new backend services", clustered);
    assert.deepEqual(duplicate, { admit: false, reason: "duplicate of entry 1" });

    const near = admission.evaluate("User prefers TypeScript for all new backend services today", clustered);
    assert.deepEqual(near, {
      admit: false,
      reason: "near-duplicate of entry 1 (88% overlap); replace that entry instead of adding a second",
    });

    const admitted = admission.evaluate("Ships a release every Tuesday lunchtime", clustered);
    assert.deepEqual(admitted, { admit: true, reason: "admitted" });
    assert.equal("cluster" in admitted, false);
  });
});
