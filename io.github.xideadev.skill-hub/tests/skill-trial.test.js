"use strict";

/**
 * Paired description trial: deterministic split, paired deltas, hard gates,
 * three-way verdict with a held-out agreement requirement.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const trial = require("../src/skill-trial.js");

/* --------------------------------------------------------------- fixtures */

const DEPLOY_TEXTS = Array.from(
  { length: 14 },
  (_, i) => `deploy the service to the staging cluster rollout ${i}`,
);
const MIGRATE_TEXTS = Array.from(
  { length: 14 },
  (_, i) => `run the resumable database migration backfill ${i}`,
);
const OFF_TOPIC = Array.from({ length: 16 }, (_, i) => `rewrite the marketing copy paragraph ${i}`);

const DEPLOY_DESC = "Deploy the service to the staging cluster and verify rollout health.";
const WEAK_DESC = "General purpose helper for project chores.";
const MIXED_DESC = "Deploy staging rollouts and run resumable database migration backfills.";

/** Labelled set: the incumbent misses every trigger label, the candidate hits. */
const ACCEPT_QUERIES = [
  ...DEPLOY_TEXTS.map((text) => ({ text, expect: "trigger" })),
  ...OFF_TOPIC.map((text) => ({ text, expect: "no-trigger" })),
];

/* --------------------------------------------------------- decision rule */

describe("decision rule", () => {
  const opts = { margin: 0.01, z: 2 };

  it("is three-way and refuses to claim an improvement it cannot see", () => {
    assert.equal(trial.verdictFor(0.5, 0.05, opts), "Accept", "lower bound 0.4 > margin");
    assert.equal(trial.verdictFor(-0.5, 0.05, opts), "Reject", "upper bound -0.4 <= margin");
    assert.equal(trial.verdictFor(0.02, 0.05, opts), "Inconclusive", "bounds straddle the margin");
  });

  it("treats mean 0 with SE 0 as Inconclusive by rule, not by dividing", () => {
    assert.equal(trial.verdictFor(0, 0, opts), "Inconclusive");
    assert.equal(trial.verdictFor(0.5, 0, opts), "Accept", "uniform gain still decides");
    assert.equal(trial.verdictFor(null, 0.1, opts), "Inconclusive");
    assert.equal(trial.verdictFor(Number.NaN, Number.NaN, opts), "Inconclusive");
  });
});

/* ---------------------------------------------------------------- the split */

describe("deterministic split", () => {
  it("orders by a stable hash of the text and cuts at 60%", () => {
    const queries = Array.from({ length: 20 }, (_, i) => ({ text: `query text ${i}`, expect: "trigger" }));
    const split = trial.splitQueries(queries);

    assert.equal(split.queries.length, 20);
    assert.equal(split.train.length, 12, "60% of 20");
    assert.equal(split.heldOut.length, 8);
    assert.equal(split.truncation.truncated, false);

    const hashes = split.queries.map((query) => query.hash);
    assert.deepEqual(hashes, [...hashes].sort(), "hash order, not input order");
    assert.notDeepEqual(
      split.train.map((query) => query.text),
      queries.slice(0, 12).map((query) => query.text),
      "the split is not just the input order",
    );
    assert.equal(trial.stableHash("same text"), trial.stableHash("same text"));
  });

  it("reports truncation instead of silently scoring a subset", () => {
    const queries = Array.from({ length: 30 }, (_, i) => ({ text: `query text ${i}`, expect: "trigger" }));
    const split = trial.splitQueries(queries, { maxQueries: 10 });
    assert.equal(split.queries.length, 10);
    assert.equal(split.truncation.truncated, true);
    assert.equal(split.truncation.droppedForCap, 20);
    assert.equal(split.truncation.maxQueries, 10);
  });
});

/* ------------------------------------------------------------------ trials */

describe("runTrial", () => {
  it("accepts a candidate that adds the keywords the incumbent lacks", () => {
    const result = trial.runTrial({
      queries: ACCEPT_QUERIES,
      incumbent: WEAK_DESC,
      candidate: DEPLOY_DESC,
    });

    assert.equal(result.verdict, "Accept", result.reason);
    assert.equal(result.gate, null);
    assert.deepEqual(result.gates, []);
    assert.equal(result.writes, false);

    // Evidence: per-split trigger rates for both descriptions.
    for (const splitName of ["train", "heldOut"]) {
      const split = result.splits[splitName];
      assert.ok(split.count > 0, `${splitName} split is non-empty`);
      assert.equal(split.groups.trigger.incumbentRate, 0, "incumbent never triggered");
      assert.equal(split.groups.trigger.candidateRate, 1, "candidate always triggered");
      assert.equal(split.groups.noTrigger.candidateRate, 0, "candidate invents no false triggers");
      assert.equal(split.verdict, "Accept");
    }

    assert.equal(result.decision.mean, 0.5, "group-balanced mean");
    // Every query in a group shares that group's delta, so there is genuinely no
    // variance to report. The old pooled formula produced a non-zero SE here only
    // because it mixed two groups whose means differ — an artefact, not evidence.
    assert.equal(result.decision.se, 0, "a unanimous set has no variance");
    assert.equal(result.decision.lower, result.decision.mean, "with no variance the bound is the mean");
    assert.ok(result.decision.lower > result.decision.margin);
    assert.equal(result.decision.trainVerdict, "Accept");
    assert.equal(result.decision.heldOutVerdict, "Accept");
  });

  it("is Inconclusive for an identical description (zero delta, SE 0)", () => {
    const result = trial.runTrial({
      queries: ACCEPT_QUERIES,
      incumbent: DEPLOY_DESC,
      candidate: DEPLOY_DESC,
    });

    assert.equal(result.verdict, "Inconclusive");
    assert.equal(result.decision.mean, 0);
    assert.equal(result.decision.se, 0);
    assert.equal(result.decision.zeroVariance, true);
    assert.match(result.reason, /mean delta 0, SE 0/);
    assert.match(result.decision.rule, /mean === 0 with se === 0 is Inconclusive by rule/);
    assert.equal(result.splits.train.verdict, "Inconclusive");
    assert.equal(result.splits.heldOut.verdict, "Inconclusive");
    assert.deepEqual(result.gates, []);
  });

  it("rejects a candidate that triggers on every query, naming the false-trigger gate", () => {
    const result = trial.runTrial({
      queries: ACCEPT_QUERIES,
      incumbent: WEAK_DESC,
      candidate: `${DEPLOY_DESC} rewrite marketing copy paragraph chores helper`,
    });

    assert.equal(result.verdict, "Reject");
    assert.equal(result.gate, "false-trigger");
    assert.equal(result.gates[0].gate, "false-trigger");
    assert.match(result.reason, /hard gate false-trigger failed/);
    assert.equal(result.overall.groups.noTrigger.candidateRate, 1, "fires on every off-topic query");
    assert.equal(result.overall.groups.noTrigger.incumbentRate, 0);
    assert.match(result.gates[0].detail, /rise 1\.000 > tolerance 0/);
  });

  it("rejects a candidate that loses a true trigger, naming the regression gate", () => {
    const queries = [
      ...DEPLOY_TEXTS.map((text) => ({ text, expect: "trigger" })),
      ...MIGRATE_TEXTS.map((text) => ({ text, expect: "trigger" })),
      ...OFF_TOPIC.map((text) => ({ text, expect: "no-trigger" })),
    ];
    const result = trial.runTrial({ queries, incumbent: MIXED_DESC, candidate: DEPLOY_DESC });

    assert.equal(result.verdict, "Reject");
    assert.equal(result.gate, "regression");
    assert.match(result.reason, /hard gate regression failed/);
    assert.equal(result.overall.groups.trigger.incumbentRate, 1);
    assert.equal(result.overall.groups.trigger.candidateRate, 0.5, "half the trigger queries lost");
    assert.equal(result.decision.mean, -0.25, "gated results still report their statistics");
  });

  it("returns Inconclusive when the train and held-out splits disagree", () => {
    // Labels are assigned by the split itself: the incumbent only knows the
    // held-out keywords, the candidate only the train keywords.
    const probe = trial.splitQueries([
      ...Array.from({ length: 40 }, (_, i) => ({ text: `kwq${i}x`, expect: "trigger" })),
      ...Array.from({ length: 24 }, (_, i) => ({ text: `nzq${i}x`, expect: "no-trigger" })),
    ]);
    const keywords = (list) => list.filter((query) => query.expect === "trigger").map((query) => query.text);
    const trainKeywords = keywords(probe.train);
    const heldOutKeywords = keywords(probe.heldOut);
    assert.ok(trainKeywords.length > 1 && heldOutKeywords.length > 1, "both splits hold trigger queries");

    const result = trial.runTrial({
      queries: probe.queries.map((query) => ({ text: query.text, expect: query.expect })),
      incumbent: `Handles ${heldOutKeywords.join(" ")} requests.`,
      candidate: `Handles ${trainKeywords.join(" ")} requests.`,
    });

    assert.equal(result.verdict, "Inconclusive");
    assert.equal(result.decision.trainVerdict, "Accept");
    assert.equal(result.decision.heldOutVerdict, "Reject");
    assert.match(result.reason, /splits disagree \(train Accept, held-out Reject\)/);
    assert.equal(result.gate, null, "no gate fired: this is a statistical non-result");
  });

  it("returns the same verdict for the same input twice", () => {
    const once = trial.runTrial({ queries: ACCEPT_QUERIES, incumbent: WEAK_DESC, candidate: DEPLOY_DESC });
    const twice = trial.runTrial({ queries: ACCEPT_QUERIES, incumbent: WEAK_DESC, candidate: DEPLOY_DESC });
    assert.deepEqual(twice, once);
    assert.equal(once.verdict, "Accept");
  });

  it("survives hostile input without throwing", () => {
    const empty = trial.runTrial({ queries: [], incumbent: DEPLOY_DESC, candidate: WEAK_DESC });
    assert.equal(empty.verdict, "Inconclusive");
    assert.match(empty.reason, /no usable labelled queries/);
    assert.equal(empty.work.used, 0);

    const unlabelled = trial.runTrial({ queries: [{ text: "deploy staging" }], incumbent: "a", candidate: "b" });
    assert.equal(unlabelled.verdict, "Inconclusive");
    assert.equal(unlabelled.work.droppedInvalid, 1);
    assert.match(unlabelled.reason, /no usable labelled queries/);

    const junk = trial.runTrial(null);
    assert.equal(junk.verdict, "Inconclusive");
    assert.equal(junk.ok, true);

    const nonStringDescriptions = trial.runTrial({
      queries: ACCEPT_QUERIES,
      incumbent: { not: "a string" },
      candidate: 42,
    });
    assert.equal(nonStringDescriptions.verdict, "Inconclusive");
    assert.equal(nonStringDescriptions.decision.mean, 0);

    const badExpect = trial.runTrial({
      queries: [{ text: "deploy staging rollout", expect: "maybe" }],
      incumbent: WEAK_DESC,
      candidate: DEPLOY_DESC,
    });
    assert.equal(badExpect.verdict, "Inconclusive");

    assert.doesNotThrow(() => trial.runTrial({ queries: "not an array", incumbent: null, candidate: undefined }));
    assert.doesNotThrow(() => trial.runTrial({ queries: [null, 5, ""] }));
  });

  it("tolerates casing and underscores in expect", () => {
    assert.equal(trial.normalizeExpect("Trigger"), "trigger");
    assert.equal(trial.normalizeExpect("NO_TRIGGER"), "no-trigger");
    assert.equal(trial.normalizeExpect("no trigger"), "no-trigger");
    assert.equal(trial.normalizeExpect("sometimes"), null);
  });
});

describe("regressions the review found", () => {
  it("duplicate query text does not corrupt the split", () => {
    const queries = [
      { text: "deploy the service to production today", expect: "trigger" },
      { text: "deploy the service to production today", expect: "no-trigger" },
      { text: "run the resumable database migration backfill", expect: "trigger" },
      { text: "rewrite the marketing copy paragraph", expect: "no-trigger" },
    ];
    const result = trial.runTrial({ queries, incumbent: DEPLOY_DESC, candidate: MIXED_DESC });
    // Contradictory labels cannot be treated as independent measurements.
    assert.equal(result.overall.count, 2);
    assert.equal(result.work.conflictingQueries, 1);
    assert.equal(result.verdict, "Inconclusive");
    assert.equal(result.work.trainCount + result.work.heldOutCount, 2);
  });

  it("the standard error follows the group-balanced mean", () => {
    const record = (expect, delta, incumbentTriggered, candidateTriggered) => ({
      expect,
      delta,
      incumbentTriggered,
      candidateTriggered,
    });
    const trigger = [record("trigger", 1, 0, 1), record("trigger", 0, 1, 1)];
    const unanimous = [record("no-trigger", 1, 1, 1)];
    const small = trial.summarize([...trigger, ...unanimous], trial.DEFAULTS);
    const big = trial.summarize([...trigger, ...unanimous, ...unanimous, ...unanimous], trial.DEFAULTS);
    // Adding unanimous no-trigger queries cannot change a group-balanced mean, so it
    // must not change its standard error either. A pooled SE over every query did.
    assert.equal(small.mean, big.mean, "the balanced mean is unchanged");
    assert.equal(small.se, big.se, "and the standard error follows it");
  });
});

describe("strike ledger", () => {
  const SHAPE = [
    ["description", "deploy-staging"],
    ["candidate-digest", "d1gest"],
  ];

  it("starts cold, warms with strikes, cools at the threshold", () => {
    const ledger = trial.createLedger({ windowMs: 60000, strikesBeforeCooling: 3 });
    assert.equal(ledger.isCooled(SHAPE, 1000), false, "a fresh shape is never cooled");

    ledger.record(SHAPE, "Reject", 1000);
    assert.equal(ledger.isCooled(SHAPE, 1100), false, "one strike is below the threshold");
    ledger.record(SHAPE, "Reject", 1200);
    assert.equal(ledger.isCooled(SHAPE, 1300), false, "two strikes are still below it");
    ledger.record(SHAPE, "Reject", 1400);
    assert.equal(ledger.isCooled(SHAPE, 1500), true, "three strikes cool the shape");

    const status = ledger.status(SHAPE, 1500);
    assert.equal(status.strikes, 3);
    assert.equal(status.strikesBeforeCooling, 3);
    assert.equal(status.windowMs, 60000);
    assert.equal(status.expiresAt, 1400 + 60000, "the window runs from the last strike");
  });

  it("expires with the window, so a cooled shape becomes retryable again", () => {
    const ledger = trial.createLedger({ windowMs: 1000, strikesBeforeCooling: 2 });
    ledger.record(SHAPE, "Reject", 0);
    ledger.record(SHAPE, "Reject", 100);
    assert.equal(ledger.isCooled(SHAPE, 200), true);
    assert.equal(ledger.isCooled(SHAPE, 1100), false, "the window has passed");
    assert.equal(ledger.isCooled(SHAPE, 1200), false, "and it stays uncooled until struck again");

    // The strike count restarts, it does not resume from the expired entry.
    ledger.record(SHAPE, "Reject", 2000);
    assert.equal(ledger.status(SHAPE, 2000).strikes, 1);
    assert.equal(ledger.isCooled(SHAPE, 2000), false);
  });

  it("clears on Accept and ignores Inconclusive", () => {
    const ledger = trial.createLedger({ windowMs: 60000, strikesBeforeCooling: 2 });
    ledger.record(SHAPE, "Reject", 0);
    ledger.record(SHAPE, "Reject", 10);
    assert.equal(ledger.isCooled(SHAPE, 20), true);

    ledger.record(SHAPE, "Inconclusive", 30);
    assert.equal(ledger.status(SHAPE, 30).strikes, 2, "an inconclusive trial is not evidence of harm");
    assert.equal(ledger.isCooled(SHAPE, 30), true, "and it cannot un-cool either");

    ledger.record(SHAPE, "Accept", 40);
    assert.equal(ledger.status(SHAPE, 40).strikes, 0, "a win clears the shape");
    assert.equal(ledger.isCooled(SHAPE, 40), false);

    ledger.reset(SHAPE);
    assert.equal(ledger.status(SHAPE, 40).strikes, 0);
  });

  it("keys on the shape, not the ordering or the spelling of the pairs", () => {
    const reordered = [...SHAPE].reverse();
    assert.equal(trial.shapeKey(SHAPE), trial.shapeKey(reordered));
    assert.deepEqual(trial.normalizeShape(SHAPE), trial.normalizeShape(reordered));

    const ledger = trial.createLedger({ windowMs: 60000, strikesBeforeCooling: 1 });
    ledger.record(SHAPE, "Reject", 0);
    assert.equal(ledger.isCooled(reordered, 1), true, "the same proposal in another order is the same shape");

    // Duplicates and case collapse too.
    assert.equal(
      trial.shapeKey([[" Description ", "deploy-staging"], { field: "description", target: "deploy-staging" }]),
      trial.shapeKey([["description", "deploy-staging"]]),
    );
  });

  it("annotates a trial result without changing any existing field", () => {
    const queries = ACCEPT_QUERIES;
    const candidate = `${DEPLOY_DESC} rewrite marketing copy paragraph chores helper`;
    const ledger = trial.createLedger({ windowMs: 60000, strikesBeforeCooling: 2 });
    // No `skillName`: the arm's own name changes the ranking, and the point here
    // is that the ledger changes nothing but its own two fields.
    const options = { ledger, now: 1000 };

    const first = trial.runTrial({ queries, incumbent: WEAK_DESC, candidate, options });
    assert.equal(first.verdict, "Reject");
    assert.equal(first.cooled, false, "the first rejection is not cooled yet");
    assert.equal(first.cooledReason, null);

    trial.runTrial({ queries, incumbent: WEAK_DESC, candidate, options: { ...options, now: 1100 } });
    const third = trial.runTrial({ queries, incumbent: WEAK_DESC, candidate, options: { ...options, now: 1200 } });

    assert.equal(third.cooled, true);
    assert.match(third.cooledReason, /2 strike\(s\)/);
    assert.match(third.cooledReason, /60000 ms window/);
    assert.equal(third.verdict, "Reject", "the annotation never blocks or changes the verdict");

    // Nothing existing moved: only the two ledger fields are new.
    const plain = trial.runTrial({ queries, incumbent: WEAK_DESC, candidate });
    const stripped = { ...third };
    delete stripped.cooled;
    delete stripped.cooledReason;
    assert.deepEqual(stripped, plain);
    assert.equal("cooled" in plain, false, "no ledger, no annotation");

    // A different candidate text is a different shape, so it starts cold.
    const other = trial.runTrial({ queries, incumbent: WEAK_DESC, candidate: `${candidate} again`, options: { ...options, now: 1300 } });
    assert.equal(other.cooled, false);
  });
});

it("does not count repeated queries as independent held-out evidence", () => {
  const queries = ACCEPT_QUERIES.flatMap(q => [q, { ...q, text: q.text.toUpperCase() }]);
  const result = trial.runTrial({ queries, incumbent: WEAK_DESC, candidate: DEPLOY_DESC });
  assert.equal(result.work.used, ACCEPT_QUERIES.length);
  assert.equal(result.work.duplicateCount, ACCEPT_QUERIES.length);
  const split = trial.splitQueries(queries);
  const train = new Set(split.train.map(q => q.text.toLowerCase()));
  assert.ok(split.heldOut.every(q => !train.has(q.text.toLowerCase())));
});

it("refuses a positive verdict on conflicting labels, incomplete coverage or truncated datasets", () => {
  const conflict = trial.runTrial({ queries: [...ACCEPT_QUERIES, { ...ACCEPT_QUERIES[0], expect: "no-trigger" }], incumbent: WEAK_DESC, candidate: DEPLOY_DESC });
  assert.equal(conflict.verdict, "Inconclusive");
  assert.ok(conflict.work.conflictingQueries > 0);
  const oneClass = trial.runTrial({ queries: ACCEPT_QUERIES.filter(q => q.expect === "trigger"), incumbent: WEAK_DESC, candidate: DEPLOY_DESC });
  assert.equal(oneClass.verdict, "Inconclusive");
  const truncated = trial.runTrial({ queries: ACCEPT_QUERIES, incumbent: WEAK_DESC, candidate: DEPLOY_DESC, options: { maxQueries: 12 } });
  assert.notEqual(truncated.verdict, "Accept");
  const hostile = trial.runTrial({ queries: ACCEPT_QUERIES, incumbent: WEAK_DESC, candidate: DEPLOY_DESC, options: { z: -100, margin: -1, maxQueries: 100000 } });
  assert.ok(hostile.decision.z > 0 && hostile.decision.margin >= 0);
  assert.ok(hostile.work.maxQueries <= 1000);
});
