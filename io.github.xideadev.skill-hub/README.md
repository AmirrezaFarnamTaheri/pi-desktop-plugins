# Skill Hub · PI-Desktop skill management workspace

A native skill lifecycle hub docked in the PI-Desktop sidebar.

## Core features
1. **Multi-source skill aggregation and layered display**: automatically and seamlessly aggregates global skills (`~/.agents/skills`) and project-scoped skills (`<workspace>/.agents/skills`).
2. **Three-level binding with dual-track injection**: toggle skills with one click and choose global-resident, project-scoped or current-session binding, with both lightweight directory-index injection and forced resident injection.
3. **Minimal native interaction**: click a skill title to expand, view and edit it directly, with no extra buttons or redundant nesting, fully adapting to the host's light and dark palettes.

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
