"use strict";

/**
 * Paired trial of two skill descriptions.
 *
 * A skill's `description` is the only thing the router sees, so editing it is a
 * change to routing behaviour — and a change nobody measures. This module turns
 * "I think this description is better" into a measurement with a decision rule:
 *
 *   1. **Split first.** Queries are ordered by a stable hash of their text and
 *      the first `trainFraction` of them become the train split, the rest the
 *      held-out split. The split is computed before any score exists, so the
 *      held-out set cannot influence the choice, and the same input always
 *      produces the same verdict.
 *   2. **Trigger test.** Each query is scored against the plugin's own ranker
 *      (`src/skill-rank.js`) with the description under test substituted for one
 *      skill, competing against a small distractor corpus of the hub's own skill
 *      names. A query counts as triggered only when the skill under test ranks
 *      first. No embeddings, no model call, no network.
 *   3. **Paired deltas.** `hit(candidate) - hit(incumbent)` per query, where a
 *      hit means "the routing decision was the labelled one" (triggered for
 *      `trigger` queries, not triggered for `no-trigger` queries). Deltas are
 *      averaged within each `expect` group and then across groups, so a pile of
 *      trigger queries cannot outvote the no-trigger group.
 *   4. **Hard gates first.** A candidate that buys true triggers by raising
 *      false triggers, or that loses true triggers, is rejected before any
 *      statistics run. Gates are named in the result.
 *   5. **Statistics last.** Mean, standard error, and a three-way verdict:
 *      `Accept` only when `mean - z*se > margin`, `Reject` when
 *      `mean + z*se <= margin`, `Inconclusive` otherwise. `Accept` additionally
 *      needs the held-out split to agree with the train split; disagreement is
 *      reported as `Inconclusive`.
 *
 * Pure: no I/O, no clock, no randomness, nothing written. Bounded: at most
 * `maxQueries` queries are scored and truncation is reported.
 */

const crypto = require("node:crypto");
const rank = require("./skill-rank.js");

/**
 * Default distractor corpus: the hub's own skill names. Names only — a real
 * distractor set, cheap to search, and derived from the ecosystem that will
 * actually be routing against these descriptions.
 */
const HUB_DISTRACTORS = [
  "behaviour-file-eval",
  "cli-creator",
  "code-search-recall",
  "data-cleaning-pass",
  "effective-agent-skills",
  "folder-specific-claude-and-agents-md",
  "frontend-design",
  "git-worktree",
  "global-agent-guardrails",
  "goal-loop",
  "lit-review-loop",
  "processize",
  "review-animations",
  "review-animations-standards",
  "security-threat-model",
  "skill-creator",
  "skill-learning",
  "skill-supply-chain-audit",
  "writing-beats",
  "writing-fragments",
  "writing-shape",
];

/** The decision rule, stated once so the result can carry it as evidence. */
const DECISION_RULE =
  "Accept iff mean - z*se > margin; Reject iff mean + z*se <= margin; Inconclusive otherwise. " +
  "Accept requires the train and held-out splits to agree; disagreement is Inconclusive. " +
  "mean === 0 with se === 0 is Inconclusive by rule (identical behaviour on every query), not by division.";

const DEFAULTS = {
  trainFraction: 0.6,
  maxQueries: 400,
  margin: 0.01,
  z: 2,
  falseTriggerTolerance: 0,
  regressionTolerance: 0,
  /** Sorts after ordinary ids, so a tie with a distractor counts as "not first". */
  skillId: "~under-test",
  skillName: "under-test",
};

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

/** "trigger" | "no-trigger", tolerant of casing, spaces and underscores. */
function normalizeExpect(value) {
  const key = String(value === null || value === undefined ? "" : value)
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
  if (key === "trigger") return "trigger";
  if (key === "no-trigger" || key === "notrigger" || key === "no") return "no-trigger";
  return null;
}

function resolveOptions(options) {
  const opts = options && typeof options === "object" ? options : {};
  const fraction = finiteOr(opts.trainFraction, DEFAULTS.trainFraction);
  return {
    trainFraction: fraction > 0 && fraction < 1 ? fraction : DEFAULTS.trainFraction,
    maxQueries: positiveInt(opts.maxQueries, DEFAULTS.maxQueries),
    margin: finiteOr(opts.margin, DEFAULTS.margin),
    z: finiteOr(opts.z, DEFAULTS.z),
    falseTriggerTolerance: Math.max(0, finiteOr(opts.falseTriggerTolerance, DEFAULTS.falseTriggerTolerance)),
    regressionTolerance: Math.max(0, finiteOr(opts.regressionTolerance, DEFAULTS.regressionTolerance)),
    skillId: typeof opts.skillId === "string" && opts.skillId ? opts.skillId : DEFAULTS.skillId,
    skillName: typeof opts.skillName === "string" && opts.skillName ? opts.skillName : DEFAULTS.skillName,
    distractors: Array.isArray(opts.distractors) ? opts.distractors : HUB_DISTRACTORS,
  };
}

/** Stable order key. Same text, same position, every run. */
function stableHash(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

/**
 * Validate and order the labelled set.
 * Anything without usable text or a known `expect` is dropped and reported.
 */
function normalizeQueries(input) {
  const raw = Array.isArray(input) ? input : [];
  const accepted = [];
  const dropped = [];

  raw.forEach((item, index) => {
    const isObject = item && typeof item === "object";
    const text = textOf(isObject ? (item.text !== undefined ? item.text : item.query) : item).trim();
    const expect = normalizeExpect(isObject ? item.expect : undefined);
    if (!text) {
      dropped.push({ index, reason: "empty query text" });
      return;
    }
    if (!expect) {
      dropped.push({ index, reason: "missing or invalid expect (want \"trigger\" or \"no-trigger\")" });
      return;
    }
    accepted.push({ text, expect, index, hash: stableHash(text) });
  });

  accepted.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : a.index - b.index));
  return { accepted, dropped };
}

/**
 * Deterministic split: hash order, then first `trainFraction` as train.
 * Truncation is reported rather than silently scoring a subset.
 */
function splitQueries(input, options) {
  const opts = resolveOptions(options);
  const { accepted, dropped } = normalizeQueries(input);

  const truncated = accepted.length > opts.maxQueries;
  const kept = accepted.slice(0, opts.maxQueries);
  const cut = Math.max(0, Math.min(kept.length, Math.floor(kept.length * opts.trainFraction)));

  return {
    queries: kept,
    train: kept.slice(0, cut),
    heldOut: kept.slice(cut),
    dropped,
    truncation: {
      truncated,
      received: Array.isArray(input) ? input.length : 0,
      valid: accepted.length,
      used: kept.length,
      droppedForCap: accepted.length - kept.length,
      droppedInvalid: dropped.length,
      maxQueries: opts.maxQueries,
    },
    cut,
  };
}

/** Build the ranker documents for one arm: the skill under test plus distractors. */
function buildArm(description, opts) {
  const docs = [
    {
      id: opts.skillId,
      path: "",
      name: opts.skillName,
      description: textOf(description),
      body: "",
    },
  ];
  const seen = new Set([opts.skillId]);
  for (const item of opts.distractors) {
    const name = typeof item === "string" ? item : item && typeof item.name === "string" ? item.name : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    docs.push({
      id: name,
      path: "",
      name,
      description: typeof item === "object" && item && typeof item.description === "string" ? item.description : "",
      body: typeof item === "object" && item && typeof item.body === "string" ? item.body : "",
    });
  }
  return { skillId: opts.skillId, docs, index: rank.buildIndex(docs) };
}

/** A query triggers when the skill under test ranks first against the corpus. */
function triggers(arm, text) {
  try {
    const ranked = rank.rankSkills(arm.docs, text, { limit: 1, index: arm.index });
    return Boolean(ranked.length) && ranked[0].id === arm.skillId;
  } catch {
    return false;
  }
}

function mean(list) {
  if (!list.length) return null;
  return list.reduce((total, value) => total + value, 0) / list.length;
}

/** Sample standard deviation; 0 for fewer than two values. */
function stdDev(list, average) {
  if (list.length < 2 || average === null) return 0;
  const sum = list.reduce((total, value) => total + (value - average) ** 2, 0);
  return Math.sqrt(sum / (list.length - 1));
}

/**
 * The three-way rule, stated so `mean === 0` with `se === 0` never divides.
 * Uniform deltas (nonzero mean, zero variance) are decided, not excused.
 */
function verdictFor(meanDelta, se, opts) {
  if (meanDelta === null || se === null) return "Inconclusive";
  if (!Number.isFinite(meanDelta) || !Number.isFinite(se)) return "Inconclusive";
  if (meanDelta === 0 && se === 0) return "Inconclusive";
  const lower = meanDelta - opts.z * se;
  const upper = meanDelta + opts.z * se;
  if (lower > opts.margin) return "Accept";
  if (upper <= opts.margin) return "Reject";
  return "Inconclusive";
}

/**
 * Summarise one split: per-group trigger rates for both descriptions, the
 * group-balanced mean delta, the pooled per-query standard error, and the
 * three-way verdict. `null` numbers rather than NaN for empty groups.
 */
function summarize(records, opts) {
  const trigger = records.filter((record) => record.expect === "trigger");
  const noTrigger = records.filter((record) => record.expect === "no-trigger");

  const group = (list) => {
    const deltas = list.map((record) => record.delta);
    const groupMean = mean(deltas);
    return {
      n: list.length,
      incumbentRate: mean(list.map((record) => record.incumbentTriggered)),
      candidateRate: mean(list.map((record) => record.candidateTriggered)),
      meanDelta: groupMean,
    };
  };

  const triggerGroup = group(trigger);
  const noTriggerGroup = group(noTrigger);

  const groupMeans = [triggerGroup, noTriggerGroup]
    .filter((entry) => entry.n > 0 && entry.meanDelta !== null)
    .map((entry) => entry.meanDelta);
  const balanced = groupMeans.length ? groupMeans.reduce((total, value) => total + value, 0) / groupMeans.length : null;

  const groupSe = (list) => {
    if (!list.length) return null;
    const values = list.map((record) => record.delta);
    return stdDev(values, mean(values)) / Math.sqrt(values.length);
  };
  const seParts = [groupSe(trigger), groupSe(noTrigger)].filter((value) => value !== null);
  // The mean is balanced across groups, so the standard error has to be balanced the
  // same way: pooling every query's variance while reporting a group-balanced mean
  // made the bounds describe a different quantity than the point estimate.
  const se = seParts.length
    ? Math.sqrt(seParts.reduce((total, value) => total + value * value, 0)) / seParts.length
    : null;
  const lower = balanced === null || se === null ? null : balanced - opts.z * se;
  const upper = balanced === null || se === null ? null : balanced + opts.z * se;

  return {
    count: records.length,
    groups: { trigger: triggerGroup, noTrigger: noTriggerGroup },
    mean: balanced,
    se,
    lower,
    upper,
    zeroVariance: balanced === 0 && se === 0,
    verdict: verdictFor(balanced, se, opts),
  };
}

/**
 * Run the trial. Never throws on hostile input; the verdict degrades to
 * `Inconclusive` with a reason instead.
 */
function runTrial(input) {
  const payload = input && typeof input === "object" ? input : {};
  const opts = resolveOptions(payload.options);
  const split = splitQueries(payload.queries, opts);

  const incumbentArm = buildArm(payload.incumbent, opts);
  const candidateArm = buildArm(payload.candidate, opts);

  const records = split.queries.map((query) => {
    const incumbentTriggered = triggers(incumbentArm, query.text);
    const candidateTriggered = triggers(candidateArm, query.text);
    const hit = (triggered, expect) => (expect === "trigger" ? Number(triggered) : Number(!triggered));
    return {
      text: query.text,
      expect: query.expect,
      incumbentTriggered,
      candidateTriggered,
      delta: hit(candidateTriggered, query.expect) - hit(incumbentTriggered, query.expect),
    };
  });

  // Records are built from split.queries in order, and train/held-out are slices of
  // that same array — so position identifies a query. Keying by text instead folded
  // duplicate queries onto the last record, which silently swapped labels between
  // the two splits and reported rates for queries that were not in them.
  const trainRecords = records.slice(0, split.cut);
  const heldOutRecords = records.slice(split.cut);

  const train = summarize(trainRecords, opts);
  const heldOut = summarize(heldOutRecords, opts);
  const overall = summarize(records, opts);

  // Hard gates: named, checked before any statistics are trusted.
  const gates = [];
  const noTriggerOverall = overall.groups.noTrigger;
  const triggerOverall = overall.groups.trigger;
  const falseTriggerRise =
    noTriggerOverall.incumbentRate !== null && noTriggerOverall.candidateRate !== null
      ? noTriggerOverall.candidateRate - noTriggerOverall.incumbentRate
      : 0;
  const trueTriggerDrop =
    triggerOverall.incumbentRate !== null && triggerOverall.candidateRate !== null
      ? triggerOverall.incumbentRate - triggerOverall.candidateRate
      : 0;

  if (falseTriggerRise > opts.falseTriggerTolerance) {
    gates.push({
      gate: "false-trigger",
      detail:
        `candidate fires on ${noTriggerOverall.candidateRate.toFixed(3)} of no-trigger queries ` +
        `vs ${noTriggerOverall.incumbentRate.toFixed(3)} for the incumbent ` +
        `(rise ${falseTriggerRise.toFixed(3)} > tolerance ${opts.falseTriggerTolerance})`,
    });
  }
  if (trueTriggerDrop > opts.regressionTolerance) {
    gates.push({
      gate: "regression",
      detail:
        `candidate loses true triggers: ${triggerOverall.candidateRate.toFixed(3)} of trigger queries ` +
        `vs ${triggerOverall.incumbentRate.toFixed(3)} for the incumbent ` +
        `(drop ${trueTriggerDrop.toFixed(3)} > tolerance ${opts.regressionTolerance})`,
    });
  }

  let verdict;
  let reason;
  if (gates.length) {
    verdict = "Reject";
    reason = `hard gate ${gates[0].gate} failed: ${gates[0].detail}`;
  } else if (records.length < 2) {
    verdict = "Inconclusive";
    reason = split.queries.length
      ? `only ${records.length} usable query: a paired comparison needs at least 2`
      : "no usable labelled queries: pass [{ text, expect: \"trigger\" | \"no-trigger\" }]";
  } else if (overall.zeroVariance && train.zeroVariance && heldOut.zeroVariance) {
    verdict = "Inconclusive";
    reason =
      "identical behaviour on every query (mean delta 0, SE 0): by rule there is nothing to " +
      "claim — an improvement this trial cannot see is not an improvement";
  } else if (train.verdict === "Accept" && heldOut.verdict === "Accept") {
    verdict = "Accept";
    reason =
      `both splits accept: mean delta ${overall.mean.toFixed(3)}, SE ${overall.se.toFixed(3)}, ` +
      `lower bound ${overall.lower.toFixed(3)} > margin ${opts.margin}`;
  } else if (train.verdict === heldOut.verdict && train.verdict === "Reject") {
    verdict = "Reject";
    reason =
      `both splits reject: mean delta ${overall.mean.toFixed(3)}, SE ${overall.se.toFixed(3)}, ` +
      `upper bound ${overall.upper.toFixed(3)} <= margin ${opts.margin}`;
  } else if (train.verdict !== heldOut.verdict) {
    verdict = "Inconclusive";
    reason =
      `splits disagree (train ${train.verdict}, held-out ${heldOut.verdict}): the effect does not ` +
      "survive the held-out set, so no improvement is claimed";
  } else {
    verdict = "Inconclusive";
    reason =
      `neither bound clears the margin (lower ${overall.lower === null ? "n/a" : overall.lower.toFixed(3)}, ` +
      `upper ${overall.upper === null ? "n/a" : overall.upper.toFixed(3)}, margin ${opts.margin})`;
  }

  return {
    ok: true,
    verdict,
    gate: gates.length ? gates[0].gate : null,
    gates,
    reason,
    decision: {
      rule: DECISION_RULE,
      margin: opts.margin,
      z: opts.z,
      falseTriggerTolerance: opts.falseTriggerTolerance,
      regressionTolerance: opts.regressionTolerance,
      mean: overall.mean,
      se: overall.se,
      lower: overall.lower,
      upper: overall.upper,
      zeroVariance: overall.zeroVariance,
      trainVerdict: train.verdict,
      heldOutVerdict: heldOut.verdict,
    },
    splits: { train, heldOut },
    overall,
    work: {
      ...split.truncation,
      trainCount: trainRecords.length,
      heldOutCount: heldOutRecords.length,
      trainFraction: opts.trainFraction,
      distractors: incumbentArm.docs.length - 1,
    },
    writes: false,
  };
}

module.exports = {
  HUB_DISTRACTORS,
  DECISION_RULE,
  DEFAULTS,
  stableHash,
  normalizeExpect,
  normalizeQueries,
  splitQueries,
  verdictFor,
  summarize,
  runTrial,
};
