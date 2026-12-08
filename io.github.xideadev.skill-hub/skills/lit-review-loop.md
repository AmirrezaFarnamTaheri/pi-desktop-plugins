---
name: lit-review-loop
description: Run a literature review as a bounded retrieval loop — score the question's difficulty, allow 0/1/2 follow-up rounds as a hard cap, dedupe by identifier then DOI then normalised title, and never cite an id that was not observed in a successful result set. Use for "find the literature on X", systematic-ish reviews, or any citation list that must survive checking.
---

# Literature review as a bounded loop

A literature review fails in one of two ways: it stops after a single search and
calls three papers a survey, or it never stops and keeps re-running queries that
return the same results. Both look like work. Neither is a method.

This skill is the loop in between: score the question, allow a fixed number of
follow-up rounds, dedupe deterministically, and treat every citation as a claim
that must point at something a tool actually returned.

## When to Use

- "Find the literature on X", "what's been published about Y", "survey Z".
- A review or paper section that needs a defensible reference list rather than plausible-looking citations.
- Any citation list that someone will check.

Don't use for: fetching one known paper by id, or reading a single document. Do not
use it to *write* the manuscript — that is a different job.

## Procedure

### 1. Write the question and score its difficulty

State it as one sentence, then score 1–10 using two axes: how broad the topic is,
and how ambiguous the terminology is (a field with three names for one concept is
harder than a narrow one). Record the number and the reason — the score sets the
budget in the next step, so it must be justifiable, not vibes.

### 2. Set the round budget — a cap, not a target

| Difficulty | Follow-up rounds |
|---|---|
| 1–3 | 0 |
| 4–6 | 1 |
| 7–10 | 2 |

The first search is round 0 and always happens. A follow-up round is only for
**new** angles the previous round surfaced (a term you now know, an author, a
venue, a cited-by direction). Re-running a query that returned the same list is not
a round, and exhausting the budget is not a goal — stop early when a round adds
under ~10% new identifiers.

### 3. Keep an observation log

For every search that succeeds, record the identifiers it returned. This log is the
only thing that makes the final list trustworthy:

```
round 0 | query: "…" | source: arXiv | ids: 2401.01234, 10.1145/xyz, "Attention Is All You Need"
round 1 | query: "…" | source: Crossref | ids: 10.1145/abc
```

A result set that errored or returned nothing is not an observation — an empty list
never justifies a citation.

### 4. Dedupe in a fixed order

Match on, in this order: **exact identifier** → **DOI** → **normalised title**
(lowercased, punctuation and whitespace collapsed, stopwords ignored for
comparison). The title pass is what catches the same paper arriving from two
sources; the identifier pass is what prevents merging two actually different papers
that share a title.

### 4b. A title is not an identity

Never merge two records on title alone. When their identifiers differ, keep them
apart even if the titles match — the title pass exists to catch one paper arriving
from two sources, not to fuse two papers into one. Merge only when a second field
(authors, year, venue) corroborates the match, and record which field decided it.

### 5. Cite only what you observed

Every reference in the output must map to an entry in the observation log. If you
know a paper is relevant but the search never returned it, either search for it
explicitly (and log that) or leave it out. **Never reconstruct an identifier, DOI,
author list or year from memory** — a plausible-looking citation is worse than no
citation, because it survives review until it is checked.

### 6. Read past the snippet

A search snippet is an index fragment, not a finding. Open the source before you
state what it claims; a snippet cannot tell you the method, the effect size or the
limitation. Attribute the claim to the section you read.

### 7. Report the loop, not just the list

Say which sources were searched, the round count against the budget, how many
duplicates were merged and which question the review answers. A reader must be able
to see the shape of the search that produced the list.

## Pitfalls

- **Treating the cap as a target.** Three rounds on a difficulty-2 question is padding, not rigour.
- **One search, one list.** "I searched X" is a starting point; the first round usually reveals the terminology that makes round 1 useful.
- **Deduping on title alone.** Two different papers can share a title; one paper can appear under three titles.
- **Citing from memory.** The single most common defect in generated reviews, and the one that fails a spot check instantly.
- **Counting an errored search as coverage.** No result is not the same as no paper.
- **Reading only the snippet.** Snippet-level claims are how a limitation becomes a finding.

## Verification

Two checkable claims before the list ships: every cited identifier appears in the
observation log, and the round count is within the budget for the stated difficulty.
If either fails, the review is not finished.
