"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createPlan, evaluate } = require("../src/outcome-trial.cjs");
const digest = value => crypto.createHash("sha256").update(value).digest("hex");
function fixture() {
  const result = createPlan({
    incumbentDigest: digest("incumbent skill"),
    candidateDigest: digest("candidate skill"),
    cases: Array.from({ length: 28 }, (_, i) => ({ id: "task-" + i, taskDigest: digest("rubric and task " + i), split: i < 8 ? "train" : "held-out" })),
  });
  assert.equal(result.ok, true);
  const plan = result.plan;
  const observations = plan.cases.flatMap(item => ["incumbent", "candidate"].map(arm => ({
    caseId: item.id, arm, taskDigest: item.taskDigest,
    skillDigest: arm === "incumbent" ? plan.incumbentDigest : plan.candidateDigest,
    evidenceDigest: digest(item.id + ":" + arm),
    success: arm === "candidate", safetyViolation: false,
    costUsd: 0.02, latencyMs: 1000,
  })));
  return { plan, planDigest: plan.planDigest, observations };
}
test("a complete, paired held-out gain can qualify for review without promoting anything", () => {
  const result = evaluate(fixture());
  assert.equal(result.verdict, "Accept");
  assert.equal(result.eligibleForReview, true);
  assert.equal(result.promotionApplied, false);
  assert.equal(result.heldOut.count, 20);
  assert.equal(result.heldOut.meanDelta, 1);
  assert.ok(result.heldOut.oneSidedP < 0.05);
  assert.match(result.evidence, /caller-supplied/i);
});
test("rejects duplicate task content across train and held-out and tampering with the plan", () => {
  const input = fixture();
  const cases = input.plan.cases.map(item => ({ ...item }));
  cases[1].taskDigest = cases[0].taskDigest;
  assert.equal(createPlan({ ...input.plan, cases }).ok, false);
  input.plan.cases[0].split = input.plan.cases[0].split === "train" ? "held-out" : "train";
  assert.equal(evaluate(input).verdict, "Inconclusive");
});
test("missing, duplicate or wrong-arm observations never qualify for review", () => {
  for (const edit of [
    rows => rows.pop(),
    rows => rows.push({ ...rows[0] }),
    rows => { rows[0].skillDigest = digest("wrong arm"); },
  ]) {
    const input = fixture();
    edit(input.observations);
    assert.equal(evaluate(input).eligibleForReview, false);
    assert.equal(evaluate(input).verdict, "Inconclusive");
  }
});
test("safety and resource regressions block promotion even with a success gain", () => {
  for (const [field, value, gate] of [["safetyViolation", true, "safety"], ["costUsd", 5, "cost"], ["latencyMs", 20000, "latency"]]) {
    const input = fixture();
    for (const row of input.observations) if (row.arm === "candidate") row[field] = value;
    const result = evaluate(input);
    assert.equal(result.verdict, "Reject");
    assert.equal(result.eligibleForReview, false);
    assert.ok(result.gates.includes(gate));
  }
});
test("small samples and a zero measured effect cannot support a promotion", () => {
  const input = fixture();
  for (const row of input.observations) row.success = true;
  assert.equal(evaluate(input).verdict, "Inconclusive");
  const cases = input.plan.cases.slice(0, 3);
  const planned = createPlan({ ...input.plan, cases });
  assert.equal(planned.ok, true);
  assert.equal(evaluate({ plan: planned.plan, planDigest: planned.plan.planDigest, observations: input.observations.filter(row => cases.some(item => item.id === row.caseId)) }).eligibleForReview, false);
});

test("one evidence digest cannot be reused as independent evidence for multiple task arms", () => {
  const input = fixture();
  input.observations[1].evidenceDigest = input.observations[0].evidenceDigest;
  const result = evaluate(input);
  assert.equal(result.verdict, "Inconclusive");
  assert.equal(result.eligibleForReview, false);
  assert.match(result.reason, /evidence/i);
});
