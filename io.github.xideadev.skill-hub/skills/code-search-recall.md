---
name: code-search-recall
description: Find code by intent without embeddings — split the question into scope and literals, run a near-free exhaustive pass, then read ranked hits. Use when a search returns prose noise, when you are unsure a grep was exhaustive, or when asked to "find where X happens" in an unfamiliar repo.
---

# Code search by recall, then by rank

Searching a codebase has two failure modes and most agents hit both in the same
turn. The first is **premature ranking**: one clever grep, first five hits, done —
while the file that actually matters never appears. The second is **exhaustive
dumping**: `grep -r` over the repo piped into the context window, thousands of
lines of prose, no ranking at all.

The fix is not a better ranker and definitely not an embedding index. It is to
run the two modes deliberately, in the right order, and make the exhaustive pass
cost almost nothing.

## When to Use

- A question phrased as intent: "where do we handle retries", "what writes that table", "who calls this on shutdown".
- A first grep returned too much (noise) or too little (suspiciously few hits).
- You are about to say "I searched and it isn't there".
- You inherited an unfamiliar repo and need the map before the details.

Don't use for: an exact literal you already know exists (just grep it), reading a
file you have already located, or symbol lookups a language server answers
precisely.

## Procedure

### 1. Split the question into scope and literals

Before touching a tool, write the query twice:

- **High level — the theme.** What subsystem or layer is it? This decides *where*
  you look, not what you match: a path filter, a directory, or a file glob. "Retry
  logic" probably lives near `client`, `transport`, `http`, `queue`.
- **Low level — the literals.** Which concrete tokens would the code contain if
  the answer is right? Identifiers, error strings, env vars, table names, CSS
  classes, magic numbers: `retry`, `backoff`, `ECONNRESET`, `MAX_ATTEMPTS`.

Themes choose scope. Literals choose matches. Never let a theme word become a
literal (`grep -r retry` matches a comment about retrying and misses
`backoff()`).

### 2. Exhaustive pass — file names only

Run the cheap layer first. It answers "does this token appear anywhere, and in
how many files", at roughly 1% of the token cost of matching content:

```
grep -rilE 'MAX_ATTEMPTS|ECONNRESET|backoff' . --include='*.ts' --include='*.js' | head -50
```

Rules that matter:

- `-l` (files with matches), never bare `-r`. You want the candidate set, not the lines.
- Always cap with `head -50`. An uncapped list is a dump in disguise.
- If the cap is hit, **stop and narrow** with the scope from step 1 rather than
  raising the cap.
- Run **two or three literal groups separately** instead of one giant alternation.
  Separate lists can be fused later; one blended regex cannot be un-blended.
- Zero hits across all groups is a real signal: report "no match for these
  literals in these paths", not "not implemented".

### 3. Rank what you found

Fuse the per-group lists by position rather than by raw score, so one verbose
group cannot dominate:

```
score(file) = Σ_groups 1 / (60 + rank_in_group)
```

That is reciprocal-rank fusion with `k = 60`. It needs no model, no index, and it
stays stable when a group returns 1 hit and another returns 40. Break ties by
path so repeated runs agree.

### 4. Read deliberately, and read the unmatched

- Take the top hits and read them **whole**, not grep windows around keywords. A
  match in a comment is not the implementation.
- Then reread the *unmatched* checklist files from step 2. The classic miss is
  the file that names the concept differently (an interface, a config default, a
  test fixture) and therefore never matched your literal.
- Confirm with the inverse query before concluding: if you believe `retry` lives
  in `client/`, check that the files you are *not* reading really do not mention
  it.

### 5. State the shape of the search in your answer

Report the literals and paths you searched, and what that excludes. "I searched
`MAX_ATTEMPTS|backoff` under `src/`, 6 files matched, the logic is in
`client/retry.ts`" is verifiable. "I looked around and found it" is not.

## Pitfalls

- **Grepping for the theme word** and calling the result a search. `retry`
  matches mostly comments; the behaviour is `backoff()`.
- **Dumping matches instead of counting them.** If the output is longer than the
  decision it supports, you have already lost — switch to `-l` and count.
- **Trusting one alternation.** Two fused lists answer "which of these ideas is
  present" better than one regex that hides which branch matched.
- **Stopping at the first hit that compiles in your head.** The top-ranked hit is
  a hypothesis; the inverse query is the test.
- **Case and word boundaries.** `-i` by default for prose-ish tokens; use `\b`
  when a short token would match inside larger words (`id` matches `void`).
- **Reaching for an embedding index** because the first grep was noisy. Noise is
  a scoping problem, not a vector problem.
- **Assuming "no match" means "no code".** Generated, vendored, minified and
  ignored paths are invisible to the search; say so rather than concluding.

## Verification

One checkable claim: for the answer you are about to give, name **one file you
read that did not match the search**, and say why it still mattered. If you
cannot name one, your search was a lookup, not a recall pass — rerun step 2 with
one more literal group before answering.
