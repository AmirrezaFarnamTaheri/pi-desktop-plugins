---
name: code-search-recall
description: Find code by intent without embeddings — split the question into scope and literals, run a near-free exhaustive pass per literal group, rank by evidence you actually have, then read the hits and the unmatched files. Use when a search returns prose noise, when you are unsure a grep was exhaustive, or when asked to "find where X happens" in an unfamiliar repo.
---

# Code search by recall, then by rank

Searching a codebase has two failure modes and most agents hit both in the same
turn. The first is **premature ranking**: one clever grep, first five hits, done —
while the file that actually matters never appears. The second is **exhaustive
dumping**: `grep -r` piped into the context window, thousands of lines of prose, no
ranking at all.

The fix is not a better ranker and definitely not an embedding index. It is to run
the two modes deliberately, in the right order, and make the exhaustive pass cost
almost nothing.

## When to Use

- A question phrased as intent: "where do we handle retries", "what writes that table", "who calls this on shutdown".
- A first search returned too much (noise) or too little (suspiciously few hits).
- You are about to say "I searched and it isn't there".
- You inherited an unfamiliar repo and need the map before the details.

Don't use for: an exact literal you know exists (just search it), reading a file you
have already located, or symbol lookups a language server answers precisely.

## Procedure

### 1. Split the question into scope and literals

Write the query twice before touching a tool:

- **High level — the theme.** Which subsystem or layer? This decides *where* you look: a path, a directory, a glob. "Retry logic" probably lives near `client`, `transport`, `http`, `queue`.
- **Low level — the literals.** Which concrete tokens would the code contain if the answer is right? Identifiers, error strings, env vars, table names, magic numbers.

Themes choose scope. Literals choose matches. A theme word used as a literal
(`grep retry`) matches comments about retrying and misses `backoff()`.

### 2. Build a bounded inventory of the scope first

You cannot recognise an unmatched file without the list of files. Take it once,
bounded, and keep it:

```
rg --files <scope> > /tmp/scope.txt          # complete inventory; respects .gitignore
# or, without ripgrep:
find <scope> -type f -not -path '*/node_modules/*' -not -path '*/.git/*' > /tmp/scope.txt
```

State the languages you are searching, and make the filter match the repository —
a `.ts`-only filter silently excludes the Go or Python file that holds `backoff`:

```
rg --files <scope> -g '*.ts' -g '*.tsx' -g '*.js' -g '*.go' -g '*.py'
```

Whatever you exclude (vendored dirs, generated output, minified bundles) goes into
the answer as part of the scope. An unstated exclusion is how "zero matches" becomes
a false conclusion.

### 3. Exhaustive pass — one command per literal group, file names only

Run each group separately and keep its own list. Separate lists can be combined
later; one blended regex cannot be un-blended, and you lose the knowledge of *which*
literal matched.

```
rg -l -F 'MAX_ATTEMPTS' <scope> > /tmp/g1.txt
rg -l -F 'ECONNRESET'   <scope> > /tmp/g2.txt
rg -l -F 'backoff'      <scope> > /tmp/g3.txt
```

Rules that matter:

- `-l` (files with matches), never bare recursion. You want the candidate set, not the lines.
- `-F` — fixed strings. Literal searches must be literal: an error text like `connection reset (retry)` is a regex group without it.
- Cap each list with `head -50`. If a cap is hit, narrow the scope instead of raising it.
- `rg` honours `.gitignore`; `grep -r` does not, so with `grep` add `--exclude-dir={node_modules,.git,dist,build,coverage}` explicitly.
- Zero hits in a group is a real signal: report "no match for these literals in this scope", not "not implemented".

### 4. Rank with evidence you actually have

Traversal order is not relevance — `rg -l` and `grep -l` return paths in walk order.
Never feed that order into a rank formula as though it meant something. Rank on
observable evidence instead:

1. **how many groups matched a file** (a file containing all three literals beats one that matches a stray token);
2. **whether the whole-word identifier matched, not just a prefix**;
3. **proximity to the theme scope** — shallower paths inside the named subsystem first;
4. **path, alphabetically**, as a deterministic tie-break so two runs agree.

If you want positional fusion, rank *within* each group by 2–4 first, then apply
`Σ 1/(60 + rank)` per group. Rank order then comes from evidence, not from the walk.

### 5. Read deliberately — including the unmatched

- Read the top hits **whole**, not grep windows. A match in a comment is not the implementation.
- Compute the unmatched set: every path in `/tmp/scope.txt` that appears in none of the group lists. Reread the most plausible of those. The classic miss is a file that names the concept differently — an interface, a config default, a test fixture — and therefore never matched.
- Confirm with the inverse query before concluding: if you believe retries live in `client/`, check that the files you are *not* reading really do not mention them.

### 6. State the shape of the search in the answer

Report the groups, the languages and paths searched, and what that excludes. "I
searched `MAX_ATTEMPTS`, `ECONNRESET` and `backoff` under `src/` for
`{ts,tsx,go}`, 6 files matched, the logic is in `client/retry.ts`" is verifiable.
"I looked around and found it" is not.

## Pitfalls

- **Searching the theme word** and calling it a search. `retry` matches comments; the behaviour is `backoff()`.
- **Dumping matches instead of counting them.** If the output is longer than the decision it supports, switch to `-l` and count.
- **One alternation for everything.** Fused lists answer "which idea is present" better than one regex that hides which branch matched.
- **Treating walk order as relevance.** It is filesystem order, not a ranking.
- **A language filter narrower than the repo.** The Go file holding the answer never appears in a `*.ts`-only search.
- **Stopping at the first hit that compiles in your head.** The top-ranked hit is a hypothesis; the inverse query is the test.
- **Reaching for an embedding index** because the first search was noisy. Noise is a scoping problem.
- **Assuming "no match" means "no code".** Generated, vendored and ignored paths are invisible; say so rather than conclude.

## Verification

One checkable claim: name **one file you read that matched no group** and say why it
still mattered. If every file in the scope matched a group, say that instead — the
inventory is the evidence, and a further search group cannot produce an unmatched
file that does not exist. Either way, the answer states its scope, its groups and
its exclusions.
