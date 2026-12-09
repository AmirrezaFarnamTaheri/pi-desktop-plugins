# Skill Hub · PI-Desktop skill management workspace

A native skill lifecycle hub docked in the PI-Desktop sidebar.

## Core features
1. **Multi-source skill aggregation and layered display**: automatically and seamlessly aggregates global skills (`~/.agents/skills`) and project-scoped skills (`<workspace>/.agents/skills`).
2. **Three-level binding with dual-track injection**: toggle skills with one click and choose global-resident, project-scoped or current-session binding, with both lightweight directory-index injection and forced resident injection.
3. **Minimal native interaction**: click a skill title to expand, view and edit it directly, with no extra buttons or redundant nesting, fully adapting to the host's light and dark palettes.
## Is anything actually relevant? (`src/skill-rank.js`)

Ranking alone cannot answer the one question a router asks before it injects anything: *is the best hit about this turn at all?* The fused score (`1/(k + position + 1)` per field) is comparable **within** one query and meaningless across queries, so "top hit" and "relevant hit" are not the same claim.

`absoluteScore(query, docs, options)` returns `[{ id, relevance }]` for every candidate, with `relevance` in `0..1`:

```
relevance = BM25(doc, query) / Σ_terms idf(term) · (k1 + 1)      clamped to [0, 1]
```

The numerator is the document's BM25 over its whole text (name + description + body); the denominator is what a perfect document could have scored for that query. The IDF is recomputed over the candidate set passed in, so a corpus of three skills still spreads across the range instead of collapsing toward zero. The shape of the formula is taken from `xerj` (`engine/crates/xerj-rerank/src/judge.rs`, `judge_score`), re-implemented here in JS.

- `rankSkills(docs, query, { absolute: true })` adds `relevance` to each hit. **Order is still decided by RRF** — this score says whether the order means anything, and nothing else.
- `DEFAULTS.relevanceFloor` is `0.15`; `isRelevant(hit, { relevanceFloor } | number)` says whether a hit clears it. It reads `relevance`, never `score`: the fused score is not a relevance.
- No behaviour change: no threshold gate, no reranking. Wiring the floor into the router is a separate decision.

Tests: `tests/skill-rank.test.js` — on-topic vs off-topic against the same corpus, nothing-matches-is-zero, the one-document bound, determinism, and the unchanged RRF ordering.


## Measuring a description change (`skill_trial`)

A skill's `description` is the only thing the router sees, so editing it is a change to routing behaviour. `skill_trial` turns "I think this wording is better" into a measurement with a decision rule instead of a hunch. It runs entirely on the plugin's own local ranker (`src/skill-rank.js`): no model call, no network, and **nothing written to disk** — a trial never touches a skill file.

Input is a labelled query set plus the candidate description:

```jsonc
{
  "queries": [
    { "text": "deploy the service to staging", "expect": "trigger" },
    { "text": "rewrite the marketing copy", "expect": "no-trigger" }
  ],
  "name": "deploy-staging",          // incumbent = this skill's on-disk description
  "candidate": "Deploy a service to staging and verify rollout health."
}
```

Pass `incumbent` explicitly to compare against an arbitrary text instead of the on-disk description.

What it does, in order:

1. **Split first, deterministically.** Queries are ordered by a SHA-256 hash of their text, then the first 60% become the train split and the rest the held-out split. The split exists before any score does, so the held-out set cannot influence the choice, and the same input always yields the same verdict.
2. **Trigger test.** Each query is ranked with the existing BM25 + RRF ranker, with the description under test substituted for one skill, competing against a small distractor corpus built from the hub's own skill names. A query counts as triggered only when the skill under test ranks *first*. No embeddings, no index file.
3. **Paired deltas.** `hit(candidate) - hit(incumbent)` per query, where a hit means the routing decision matched the label — triggered for `trigger` queries, not triggered for `no-trigger` queries. Deltas are averaged within each `expect` group and then across groups, so a long list of trigger queries cannot outvote the no-trigger group.
4. **Hard gates before statistics.** A candidate that raises false triggers on the `no-trigger` group (`falseTriggerTolerance`, default `0`) or loses true triggers (`regressionTolerance`, default `0`) is rejected with the gate named.
5. **Statistics last.** Group-balanced mean delta, a pooled per-query standard error, and a three-way verdict with `margin` (default `0.01`) and `z` (default `2`):
   - `Accept` iff `mean - z*se > margin`,
   - `Reject` iff `mean + z*se <= margin`,
   - `Inconclusive` otherwise.

   `Accept` additionally requires the **held-out split to agree**: both splits must accept. If they disagree the result is `Inconclusive` and the reason says which way each split went — an improvement that only exists in the train split is not an improvement. And when `mean` and `se` are both exactly `0`, the verdict is `Inconclusive` *by rule* (identical behaviour on every query), never by dividing by zero.

The result carries the evidence, not just the word: per-split trigger rates for both descriptions, per-group counts and mean deltas, the mean/SE/bounds, each gate that fired with numbers, the work actually done (queries received, dropped as invalid, truncated against `maxQueries`), and a one-line reason. At most `maxQueries` (default `400`) queries are scored, and truncation is reported rather than silently scoring a subset.

Implementation: `src/skill-trial.js` (pure, no I/O, `runTrial({ queries, incumbent, candidate, options })`) with tests in `tests/skill-trial.test.js`. The `skill_manage` tool still handles writes; `skill_trial` only measures.

## A rejected trial should cost something (`src/skill-trial.js`)

`runTrial` recomputes a verdict from scratch every call, so without memory the same failed description edit can be resubmitted indefinitely at full cost, and nothing ever becomes retryable either. The **strike ledger** fixes exactly that much and no more: a process-local, in-memory record of rejections keyed by the *shape* of the change.

```js
const ledger = trial.createLedger({ windowMs, strikesBeforeCooling }); // defaults: 24 h, 3
ledger.record(shape, "Reject", t);   // one strike, window restarts from t
ledger.record(shape, "Accept", t);   // clears the shape
ledger.record(shape, "Inconclusive", t); // records nothing: not evidence of harm
ledger.isCooled(shape, t);           // true once strikes >= strikesBeforeCooling and not expired
ledger.status(shape, t);             // { cooled, strikes, strikesBeforeCooling, windowMs, lastAt, expiresAt }
ledger.reset(shape);
```

A **shape** is the set of `(field, target)` pairs the proposal touched, sorted and deduped, plus a digest of the candidate text — so a description trial is `[["description", <skill>], ["candidate-digest", <sha256>]]`. Re-order the same proposal, or repeat a pair, and it lands on the same entry (`normalizeShape`, `shapeKey`, `descriptionShape`).

The `skill_trial` tool passes its own ledger in, so a result whose shape is already cooled carries `cooled: true` and a `cooledReason` naming the strikes and the window. **Nothing is persisted and nothing is blocked**: the ledger lives in the process, dies with it, and only annotates the answer. The verdict, the gates, and every existing field are untouched. `Inconclusive` never cools a shape, because an inconclusive trial is not evidence of harm.

Tests: `tests/skill-trial.test.js` — fresh is cold, below-threshold stays cold, threshold cools, expiry un-cools (and the count restarts), `Accept` clears, `Inconclusive` is ignored, reordered shapes collide, and the annotated result differs from an un-annotated one by nothing but `cooled`/`cooledReason`.

## Observed task outcomes

The lexical skill_trial is a routing proxy, not a task execution measurement.
Equivalent queries are deduplicated before splitting and conflicting labels,
insufficient coverage or truncated input cannot support a positive claim.

The offline outcome-trial.cjs evaluator accepts versioned plans and paired
caller-supplied observations through JSON stdin:

```text
node io.github.xideadev.skill-hub/src/outcome-trial.cjs plan < plan-input.json
node io.github.xideadev.skill-hub/src/outcome-trial.cjs evaluate < observations.json
```

Plans bind skill and task digests, distinct training/held-out tasks and evaluation
policy. Evaluation validates complete paired observations and distinct evidence
IDs, then checks safety, success, cost, latency, effect size and an exact paired
sign test. Accept means eligible for human review, never activated or deployed.
Hashes do not authenticate observations or prove preregistration. Independently
collected real task results remain necessary.
