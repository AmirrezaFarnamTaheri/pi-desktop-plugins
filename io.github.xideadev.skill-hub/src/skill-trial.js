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
 * `maxQueries` queries are scored and truncation is reported. The one thing that
 * can outlive a call is the optional strike ledger (`createLedger`), which lives
 * in the process, is never persisted, and only annotates the answer — passing
 * one opts into reading the clock for expiry, unless `options.now` supplies it.
 */

const crypto = require("node:crypto");
const rank = require("./skill-rank.js");
const MAX_INPUT_QUERIES = 4000;
const MAX_SCORED_QUERIES = 1000;
const MAX_QUERY_CHARS = 4096;
const MAX_DESCRIPTION_CHARS = 16384;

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
    maxQueries: Math.min(MAX_SCORED_QUERIES, positiveInt(opts.maxQueries, DEFAULTS.maxQueries)),
    margin: Math.max(0, Math.min(1, finiteOr(opts.margin, DEFAULTS.margin))),
    z: Math.max(1.96, Math.min(5, finiteOr(opts.z, DEFAULTS.z))),
    falseTriggerTolerance: Math.max(0, finiteOr(opts.falseTriggerTolerance, DEFAULTS.falseTriggerTolerance)),
    regressionTolerance: Math.max(0, finiteOr(opts.regressionTolerance, DEFAULTS.regressionTolerance)),
    skillId: typeof opts.skillId === "string" && opts.skillId ? opts.skillId : DEFAULTS.skillId,
    skillName: typeof opts.skillName === "string" && opts.skillName ? opts.skillName : DEFAULTS.skillName,
    ledger: options && options.ledger && typeof options.ledger.isCooled === "function" ? options.ledger : null,
    now: Number.isFinite(Number(options && options.now)) ? Number(options.now) : null,
    shape: options && options.shape !== undefined ? options.shape : null,
    distractors: Array.isArray(opts.distractors) ? opts.distractors.slice(0, 128) : HUB_DISTRACTORS,
  };
}

/** Stable order key. Same text, same position, every run. */
function stableHash(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}
/* ------------------------------------------------------------ strike ledger */

/**
 * A rejected proposal should cost something.
 *
 * Without memory, the same failed description edit is resubmitted at full cost
 * forever, and there is no window after which it becomes retryable. The ledger
 * is the smallest thing that fixes that: a process-local, in-memory count of
 * rejections keyed by the *shape* of the change, with an expiry.
 *
 * The key is the shape, not the text: the set of `(field, target)` pairs the
 * proposal touches, sorted and deduped, plus a digest of the candidate text. A
 * description trial therefore collapses to
 * `[["description", <skill>], ["candidate-digest", <sha256>]]`, and a
 * re-ordered presentation of the same proposal lands on the same entry.
 *
 * Rules: `Accept` clears the shape, `Reject` is a strike, `Inconclusive`
 * records nothing — an inconclusive trial is not evidence of harm. Nothing is
 * persisted and nothing is blocked; the ledger only annotates an answer.
 */
const LEDGER_DEFAULTS = {
  /** Entries expire this long after their last strike. */
  windowMs: 24 * 60 * 60 * 1000,
  /** Rejections of the same shape before resubmitting it is pointless. */
  strikesBeforeCooling: 3,
};

/** Accepts an epoch number, a `Date`, an ISO string, or junk (→ NaN). */
function toTime(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : Number.NaN;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

/** "Accept" | "Reject" | "Inconclusive", case-insensitive; null otherwise. */
function normalizeOutcome(outcome) {
  const key = String(outcome === null || outcome === undefined ? "" : outcome).trim().toLowerCase();
  if (key === "accept") return "Accept";
  if (key === "reject") return "Reject";
  if (key === "inconclusive") return "Inconclusive";
  return null;
}

/** One `(field, target)` pair, from an array, an object, or a bare string. */
function shapePair(entry) {
  if (Array.isArray(entry) && entry.length >= 2) {
    const field = textOf(entry[0]).trim().toLowerCase();
    const target = textOf(entry[1]).trim();
    return field && target ? [field, target] : null;
  }
  if (entry && typeof entry === "object") {
    const field = textOf(entry.field !== undefined ? entry.field : entry.key).trim().toLowerCase();
    const raw = entry.target !== undefined
      ? entry.target
      : entry.value !== undefined
        ? entry.value
        : entry.name;
    const target = textOf(raw).trim();
    return field && target ? [field, target] : null;
  }
  if (typeof entry === "string" && entry.trim()) return ["shape", entry.trim()];
  return null;
}

/** Sorted, deduped `(field, target)` pairs. Order of the input never matters. */
function normalizeShape(shape) {
  const list = Array.isArray(shape) ? shape : shape === null || shape === undefined ? [] : [shape];
  const pairs = new Map();
  for (const entry of list) {
    const pair = shapePair(entry);
    if (!pair) continue;
    pairs.set(`${pair[0]}\u0000${pair[1]}`, pair);
  }
  return [...pairs.values()].sort(
    (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0),
  );
}

/** The ledger key for a shape: the normalised pairs, serialised. */
function shapeKey(shape) {
  return JSON.stringify(normalizeShape(shape));
}

/** The shape of a description proposal: what it touched, and what it said. */
function descriptionShape(skillName, candidateText) {
  return [
    ["description", textOf(skillName).trim() || DEFAULTS.skillName],
    ["candidate-digest", stableHash(textOf(candidateText))],
  ];
}

/**
 * The ledger itself. Pure and in-memory: the caller supplies the clock, so the
 * same sequence of calls always produces the same answers.
 */
function createLedger(options) {
  const opts = options && typeof options === "object" ? options : {};
  const windowMs = Number.isFinite(Number(opts.windowMs)) && Number(opts.windowMs) >= 0
    ? Number(opts.windowMs)
    : LEDGER_DEFAULTS.windowMs;
  const strikesBeforeCooling = positiveInt(opts.strikesBeforeCooling, LEDGER_DEFAULTS.strikesBeforeCooling);
  const entries = new Map();

  /** The live entry for a key, or null once it has aged out of the window. */
  function live(key, now) {
    const entry = entries.get(key);
    if (!entry) return null;
    const at = toTime(now);
    // With no usable clock the age cannot be judged, so what is stored stands.
    if (!Number.isFinite(at)) return entry;
    if (at - entry.lastAt >= windowMs) {
      entries.delete(key);
      return null;
    }
    return entry;
  }

  function status(shape, now) {
    const entry = live(shapeKey(shape), now);
    const strikes = entry ? entry.strikes : 0;
    const lastAt = entry ? entry.lastAt : null;
    return {
      cooled: strikes >= strikesBeforeCooling,
      strikes,
      strikesBeforeCooling,
      windowMs,
      lastAt,
      expiresAt: lastAt === null ? null : lastAt + windowMs,
    };
  }

  function record(shape, outcome, now) {
    const normalized = normalizeOutcome(outcome);
    // Inconclusive is not evidence of harm, and an unknown verdict is not
    // evidence of anything: neither moves the ledger.
    if (normalized === null || normalized === "Inconclusive") return ledger;

    const key = shapeKey(shape);
    if (normalized === "Accept") {
      entries.delete(key);
      return ledger;
    }

    const existing = live(key, now);
    const at = toTime(now);
    entries.set(key, {
      strikes: (existing ? existing.strikes : 0) + 1,
      lastAt: Number.isFinite(at) ? at : existing ? existing.lastAt : 0,
    });
    return ledger;
  }

  function isCooled(shape, now) {
    return status(shape, now).cooled;
  }

  function reset(shape) {
    entries.delete(shapeKey(shape));
    return ledger;
  }

  const ledger = { record, isCooled, reset, status, windowMs, strikesBeforeCooling };
  return ledger;
}

/**
 * Annotate a finished trial with the ledger's read on its shape. Read-only:
 * the verdict is not blocked, changed, or gated — the note explains why
 * resubmitting the same proposal would be pointless.
 *
 * The answer describes the state *before* this trial's own outcome is recorded,
 * so the run that reaches the threshold is the last annotated "not cooled".
 */
function annotateWithLedger(result, context) {
  const ctx = context && typeof context === "object" ? context : {};
  const ledger = ctx.ledger;
  if (!ledger || typeof ledger.isCooled !== "function") return result;

  // The tool opts into the ledger, so it opts into the clock; a caller that
  // passes `now` keeps the whole exchange deterministic.
  const hasClock = ctx.now !== null && ctx.now !== undefined && Number.isFinite(Number(ctx.now));
  const now = hasClock ? Number(ctx.now) : Date.now();
  const shape = ctx.shape === undefined || ctx.shape === null
    ? descriptionShape(ctx.skillName, ctx.candidate)
    : ctx.shape;
  const status = typeof ledger.status === "function"
    ? ledger.status(shape, now)
    : { cooled: Boolean(ledger.isCooled(shape, now)), strikes: null, strikesBeforeCooling: null, windowMs: null, expiresAt: null };

  const cooled = Boolean(status.cooled);
  result.cooled = cooled;
  result.cooledReason = cooled
    ? `this proposal's shape is cooled: ${status.strikes} strike(s) within a ${status.windowMs} ms window ` +
      `(threshold ${status.strikesBeforeCooling}), so resubmitting it cannot change the verdict` +
      (status.expiresAt === null ? "" : ` until ${new Date(status.expiresAt).toISOString()}`)
    : null;

  if (typeof ledger.record === "function") ledger.record(shape, ctx.verdict, now);
  return result;
}

/**
 * Validate and order the labelled set.
 * Anything without usable text or a known `expect` is dropped and reported.
 */
function normalizeQueries(input) {
  const raw = Array.isArray(input) ? input : [];
  const dropped = [], groups = new Map();
  let duplicateCount = 0;
  for (let index = 0; index < Math.min(raw.length, MAX_INPUT_QUERIES); index++) {
    const item = raw[index];
    const isObject = item && typeof item === "object";
    const text = textOf(isObject ? (item.text !== undefined ? item.text : item.query) : item);
    const expect = normalizeExpect(isObject ? item.expect : undefined);
    if (!text.trim() || text.length > MAX_QUERY_CHARS || !expect) {
      dropped.push({ index, reason: "empty, oversized or unlabelled query" });
      continue;
    }
    const normalized = text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
    const previous = groups.get(normalized);
    if (previous) {
      duplicateCount++;
      if (previous.expect !== expect) previous.conflict = true;
      continue;
    }
    groups.set(normalized, { text: normalized, expect, index, hash: stableHash(normalized), conflict: false });
  }
  const conflictingQueries = [...groups.values()].filter(item => item.conflict).length;
  const accepted = [...groups.values()].filter(item => !item.conflict).map(({ conflict, ...item }) => item);
  accepted.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : a.index - b.index));
  return { accepted, dropped, duplicateCount, conflictingQueries, droppedForInputCap: Math.max(0, raw.length - MAX_INPUT_QUERIES) };
}

/** Deduplicate before splitting, so repeated queries cannot enter both arms
 * of the dataset. Contradictory labels are excluded and explicitly reported.
 */
function splitQueries(input, options) {
  const opts = resolveOptions(options);
  const { accepted, dropped, duplicateCount, conflictingQueries, droppedForInputCap } = normalizeQueries(input);
  const truncated = accepted.length > opts.maxQueries || droppedForInputCap > 0;
  const kept = accepted.slice(0, opts.maxQueries);
  const cut = Math.max(0, Math.min(kept.length, Math.floor(kept.length * opts.trainFraction)));
  return {
    queries: kept,
    train: kept.slice(0, cut),
    heldOut: kept.slice(cut),
    dropped,
    truncation: { truncated, received: Array.isArray(input) ? input.length : 0, valid: accepted.length,
      used: kept.length, droppedForCap: accepted.length - kept.length, droppedForInputCap,
      duplicateCount, conflictingQueries, droppedInvalid: dropped.length, maxQueries: opts.maxQueries },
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
      description: textOf(description).slice(0, MAX_DESCRIPTION_CHARS),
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
      description: typeof item === "object" && item && typeof item.description === "string" ? item.description.slice(0, MAX_DESCRIPTION_CHARS) : "",
      body: typeof item === "object" && item && typeof item.body === "string" ? item.body.slice(0, MAX_DESCRIPTION_CHARS) : "",
    });
  }
  return { skillId: opts.skillId, docs, index: rank.buildIndex(docs) };
}

/**
 * How much each field counts in the fusion.
 *
 * A description is the only field the router ever sees, so a candidate whose
 * description matches every query term has to beat a distractor whose *name*
 * matches one token. Unweighted RRF gave both exactly the same score (rank 0 in
 * one field), and the tie broke by ascending id — the skill under test is
 * `~under-test`, which sorts last — so the candidate lost every tie. Trials
 * therefore measured "identical behaviour" and drifted to Inconclusive.
 */
const FIELD_WEIGHTS = { name: 1, description: 2, body: 1 };

/** A query triggers when the skill under test wins the weighted fusion. */
function triggers(arm, text) {
  try {
    const limit = Math.max(arm.docs.length, 12);
    const lists = rank.FIELD_NAMES.map((field) => rank.bm25(arm.index, text, field, { limit }));
    if (lists.every((list) => list.length === 0)) return false;

    const scores = new Map();
    rank.FIELD_NAMES.forEach((field, fieldIndex) => {
      for (const [position, entry] of lists[fieldIndex].entries()) {
        const weight = FIELD_WEIGHTS[field] * (1 / (60 + position + 1));
        scores.set(entry.id, (scores.get(entry.id) || 0) + weight);
      }
    });

    let bestId = "";
    let best = -Infinity;
    for (const [id, score] of scores) {
      // A tie goes to the skill under test: it is the arm being measured, and the
      // question is whether its description earned the match.
      if (score > best || (score === best && id === arm.skillId)) {
        best = score;
        bestId = id;
      }
    }
    return bestId === arm.skillId;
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

  // Minimum dataset first: one query cannot compare two descriptions, so it must
  // not reach the hard gates — a single accident used to hard-Reject a proposal
  // (and annotateWithLedger then spent a strike on a comparison that never
  // happened).
  const sufficient = records.length >= 2;

  // Hard gates: named, checked before any statistics are trusted.
  const gates = [];
  const noTriggerOverall = overall.groups.noTrigger;
  const triggerOverall = overall.groups.trigger;
  if (sufficient) {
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
  }

  let verdict;
  let reason;
  if (split.truncation.conflictingQueries > 0) {
    verdict = "Inconclusive";
    reason = "Conflicting labels for equivalent queries; reconcile the dataset before claiming improvement.";
  } else if (!sufficient) {
    verdict = "Inconclusive";
    reason = split.queries.length
      ? `only ${records.length} usable query: a paired comparison needs at least 2`
      : "no usable labelled queries: pass [{ text, expect: \"trigger\" | \"no-trigger\" }]";
  } else if (gates.length) {
    verdict = "Reject";
    reason = `hard gate ${gates[0].gate} failed: ${gates[0].detail}`;
  } else if (split.truncation.truncated || split.truncation.droppedInvalid > 0 ||
      textOf(payload.incumbent).length > MAX_DESCRIPTION_CHARS || textOf(payload.candidate).length > MAX_DESCRIPTION_CHARS) {
    verdict = "Inconclusive";
    reason = "Input was incomplete or exceeded evaluation limits; no positive claim is supported.";
  } else if ([train, heldOut].some(part => part.groups.trigger.n < 2 || part.groups.noTrigger.n < 2)) {
    verdict = "Inconclusive";
    reason = "Both splits need at least two unique queries of each label.";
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

  const result = {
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
    evaluationKind: "local-ranker-proxy",
    promotionApplied: false,
  };

  // Read-only annotation: the verdict above is final, the ledger only says
  // whether resubmitting this shape would tell anyone anything new.
  return annotateWithLedger(result, {
    ledger: opts.ledger,
    now: opts.now,
    shape: opts.shape,
    skillName: opts.skillName,
    candidate: payload.candidate,
    verdict,
  });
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
  LEDGER_DEFAULTS,
  createLedger,
  descriptionShape,
  normalizeShape,
  shapeKey,
  normalizeOutcome,
};
