"use strict";

/**
 * Paired evaluation of caller-supplied observed task outcomes. No model calls,
 * no generated measurements, and no activation or file modification.
 * A plan digest detects accidental changes; it is not proof of preregistration
 * or authenticity. Keep plans and evidence in a separately reviewed record.
 */
const crypto = require("node:crypto");
const MAX_CASES = 1000;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const DEFAULT_POLICY = Object.freeze({ minTrain: 5, minHeldOut: 20, minGain: 0.05, alpha: 0.05, maxCostRatio: 1.10, maxLatencyRatio: 1.20 });
const hash = value => crypto.createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
const isDigest = value => typeof value === "string" && HASH.test(value);
const finiteRange = (value, min, max) => typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;

function policyOf(input) {
  const given = input === undefined ? {} : input;
  if (!given || typeof given !== "object" || Array.isArray(given) || Object.keys(given).some(key => !Object.hasOwn(DEFAULT_POLICY, key))) return null;
  const policy = { ...DEFAULT_POLICY, ...given };
  if (!Number.isSafeInteger(policy.minTrain) || !finiteRange(policy.minTrain, 5, MAX_CASES) ||
      !Number.isSafeInteger(policy.minHeldOut) || !finiteRange(policy.minHeldOut, 20, MAX_CASES) ||
      !finiteRange(policy.minGain, 0.01, 1) || !finiteRange(policy.alpha, 0.0001, 0.05) ||
      !finiteRange(policy.maxCostRatio, 0.01, 2) || !finiteRange(policy.maxLatencyRatio, 0.01, 2)) return null;
  return policy;
}

function createPlan(input) {
  if (!input || typeof input !== "object") return { ok: false, error: "Plan input required." };
  const { incumbentDigest, candidateDigest } = input;
  if (!isDigest(incumbentDigest) || !isDigest(candidateDigest) || incumbentDigest === candidateDigest) return { ok: false, error: "Distinct SHA-256 skill-version digests are required." };
  if (!Array.isArray(input.cases) || input.cases.length < 1 || input.cases.length > MAX_CASES) return { ok: false, error: "Plan case count is outside the allowed range." };
  const policy = policyOf(input.policy);
  if (!policy) return { ok: false, error: "Invalid evaluation policy." };
  const ids = new Set(), digests = new Set(), cases = [];
  for (const item of input.cases) {
    if (!item || typeof item.id !== "string" || !ID.test(item.id) || !isDigest(item.taskDigest) || !["train", "held-out"].includes(item.split) ||
        ids.has(item.id) || digests.has(item.taskDigest)) return { ok: false, error: "Invalid or duplicated task identity; training and held-out task content must not overlap." };
    ids.add(item.id); digests.add(item.taskDigest);
    cases.push({ id: item.id, taskDigest: item.taskDigest, split: item.split });
  }
  cases.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const plan = { version: 1, incumbentDigest, candidateDigest, cases, policy };
  return { ok: true, plan: { ...plan, planDigest: hash(plan) } };
}

/** Exact one-sided paired sign test on discordant success outcomes.
 * P(Binomial(wins + losses, 0.5) >= wins). The cap keeps the recurrence
 * representable in IEEE-754, including the probability of zero successes.
 */
function oneSidedP(wins, losses) {
  const n = wins + losses;
  if (!n) return 1;
  let term = 2 ** -n, sum = term;
  for (let k = 1; k <= losses; k++) {
    term *= (n - k + 1) / k;
    sum += term;
  }
  return Math.min(1, sum);
}

function summarize(pairs) {
  let wins = 0, losses = 0, incumbentSuccesses = 0, candidateSuccesses = 0;
  let incumbentCost = 0, candidateCost = 0, incumbentLatency = 0, candidateLatency = 0, unsafe = 0;
  for (const [a, b] of pairs) {
    if (b.success && !a.success) wins++;
    if (a.success && !b.success) losses++;
    incumbentSuccesses += Number(a.success);
    candidateSuccesses += Number(b.success);
    incumbentCost += a.costUsd; candidateCost += b.costUsd;
    incumbentLatency += a.latencyMs; candidateLatency += b.latencyMs;
    unsafe += Number(b.safetyViolation);
  }
  const ratio = (value, base) => base > 0 ? value / base : value === 0 ? 1 : null;
  return { count: pairs.length, wins, losses,
    incumbentSuccesses, candidateSuccesses,
    meanDelta: pairs.length ? (wins - losses) / pairs.length : null,
    oneSidedP: oneSidedP(wins, losses),
    incumbentCost, candidateCost, costRatio: ratio(candidateCost, incumbentCost),
    incumbentLatency, candidateLatency, latencyRatio: ratio(candidateLatency, incumbentLatency),
    candidateSafetyViolations: unsafe,
  };
}

function evaluate(input) {
  const evidence = "Caller-supplied paired observations; provenance and independence are not independently verified.";
  const base = { verdict: "Inconclusive", eligibleForReview: false, promotionApplied: false, evidence, gates: [] };
  const invalid = reason => ({ ...base, reason });
  if (!input?.plan || input.plan.version !== 1) return invalid("Versioned evaluation plan required.");
  const rebuilt = createPlan(input.plan);
  if (!rebuilt.ok || rebuilt.plan.planDigest !== input.plan.planDigest || input.planDigest !== input.plan.planDigest) return invalid("Plan digest mismatch or invalid plan.");
  const plan = rebuilt.plan;
  if (!Array.isArray(input.observations) || input.observations.length !== plan.cases.length * 2) return invalid("Exactly two observations for every planned task are required.");
  const byId = new Map(plan.cases.map(item => [item.id, item]));
  const observed = new Map(), evidenceDigests = new Set();
  for (const row of input.observations) {
    const item = row && byId.get(row.caseId);
    if (!item || !["incumbent", "candidate"].includes(row.arm) || row.taskDigest !== item.taskDigest ||
        row.skillDigest !== (row.arm === "incumbent" ? plan.incumbentDigest : plan.candidateDigest) || !isDigest(row.evidenceDigest) ||
        typeof row.success !== "boolean" || typeof row.safetyViolation !== "boolean" ||
        !finiteRange(row.costUsd, 0, 1000000) || !finiteRange(row.latencyMs, 0, 604800000)) return invalid("Invalid observation or observation does not match the planned task and skill version.");
    const key = row.caseId + ":" + row.arm;
    if (observed.has(key)) return invalid("Duplicate observation for a task arm.");
    if (evidenceDigests.has(row.evidenceDigest)) return invalid("Evidence digest reused across task arms; independent run evidence is required.");
    evidenceDigests.add(row.evidenceDigest);
    observed.set(key, row);
  }
  const trainPairs = [], heldPairs = [];
  for (const item of plan.cases) {
    const a = observed.get(item.id + ":incumbent"), b = observed.get(item.id + ":candidate");
    if (!a || !b) return invalid("Missing paired task observation.");
    (item.split === "train" ? trainPairs : heldPairs).push([a, b]);
  }
  const train = summarize(trainPairs), heldOut = summarize(heldPairs);
  const result = { ...base, planDigest: plan.planDigest, policy: plan.policy, train, heldOut };
  const gates = [];
  if (train.candidateSafetyViolations + heldOut.candidateSafetyViolations > 0) gates.push("safety");
  if (train.meanDelta !== null && train.meanDelta < 0 || heldOut.meanDelta !== null && heldOut.meanDelta < 0) gates.push("success-regression");
  if (heldOut.count && (heldOut.costRatio === null || heldOut.costRatio > plan.policy.maxCostRatio)) gates.push("cost");
  if (heldOut.count && (heldOut.latencyRatio === null || heldOut.latencyRatio > plan.policy.maxLatencyRatio)) gates.push("latency");
  if (gates.length) return { ...result, verdict: "Reject", gates, reason: "Hard gates failed: " + gates.join(", ") + "." };
  if (train.count < plan.policy.minTrain || heldOut.count < plan.policy.minHeldOut) return { ...result, reason: "Insufficient independent planned cases in training or held-out split." };
  if (heldOut.meanDelta >= plan.policy.minGain && heldOut.oneSidedP <= plan.policy.alpha) return { ...result, verdict: "Accept", eligibleForReview: true, reason: "Held-out paired gain passed the prespecified effect, sign-test and resource gates; human review is still required." };
  return { ...result, reason: "Held-out observations do not establish the prespecified gain." };
}

function readInput() {
  const fs = require("node:fs");
  const parts = [];
  let size = 0;
  while (size <= MAX_INPUT_BYTES) {
    const buffer = Buffer.alloc(Math.min(65536, MAX_INPUT_BYTES + 1 - size));
    const n = fs.readSync(0, buffer, 0, buffer.length, null);
    if (!n) break;
    size += n;
    if (size > MAX_INPUT_BYTES) throw new Error("Input exceeds the evaluation byte limit.");
    parts.push(buffer.subarray(0, n));
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts, size)));
}
if (require.main === module) {
  try {
    const action = process.argv[2];
    if (!["plan", "evaluate"].includes(action)) throw new Error("Usage: node outcome-trial.cjs plan|evaluate < input.json");
    const result = action === "plan" ? createPlan(readInput()) : evaluate(readInput());
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    if (result.ok === false || action === "evaluate" && !result.eligibleForReview) process.exitCode = 1;
  } catch {
    process.stderr.write("Unable to read or evaluate the bounded JSON input. Check the command and input schema.\n");
    process.exitCode = 1;
  }
}
module.exports = { createPlan, evaluate, oneSidedP, DEFAULT_POLICY };
