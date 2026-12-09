---
name: data-cleaning-pass
description: Clean a messy table without destroying it — profile before touching anything, discover variants with facets, cluster by key collision then edit distance, reconcile against an authority, and record every change so it can be reversed. Use on CSV/spreadsheet exports, entity lists, or any dataset with inconsistent names, categories or duplicates.
---

# A cleaning pass you can defend

Cleaning a table is the least reversible work in data handling: the file looks better,
nobody can tell what changed, and the one row that mattered was merged into another.
The discipline below is the opposite — profile first, change in named steps, and keep a
record that lets you answer "what did you actually alter" months later.

The operations come from the data-workbench tradition (facets, clustering,
reconciliation). The rules about ordering and reversibility are the part that matters.

## When to Use

- An export with inconsistent names, categories, casing, whitespace or dates.
- A list of entities that probably contains near-duplicates ("Acme Inc", "ACME, Inc.").
- Before a join that will silently drop rows because the keys do not match.
- Someone asks "why does this count differ between the two reports".

Don't use for: numbers you have not yet defined (do the definition first), or a table you
are not allowed to modify — profile it and report instead.

## Procedure

### 1. Profile before touching anything

Record, and keep recording after each change: row count, null count per column,
distinct-value count per column, and the top 20 values by frequency for each low-cardinality
column. These numbers are the evidence that the pass was safe, and they are what you
compare at the end.

### 2. Decide the question the data must answer

A cleaning pass with no target over-cleans: every inconsistency looks like a defect. Name
the join key or the count you need to be right, and let that decide which fields deserve
work. Columns nobody will read can stay messy — say so explicitly rather than tidying them
because they were there.

### 3. Discover variants with facets, not with eyeballing

For each column you intend to change, group by the raw value and look at the tail. What you
are hunting: casing, leading/trailing space, punctuation, accented characters, full-width
forms, `null` vs `""` vs `"N/A"`, and unit suffixes inside a numeric column.

Then **normalise a copy and diff the distinct counts** — that single number tells you how
much the normalisation would collapse, before it is applied.

### 4. Cluster in two passes, cheapest first

1. **Key collision** — a normalisation fingerprint (casefold, strip punctuation and
   whitespace, transliterate accents) and group by the exact fingerprint. This catches the
   mechanical variants with no judgement and no false positives.
2. **Edit distance** — only on what survives, and only within a blocking key (same first
   letter, same normalised token set) so the comparison count stays sane. Use the stricter
   threshold for short strings: at five characters, distance 1 merges genuinely different
   entities.
3. **Review the clusters by hand** before merging. A cluster is a proposal, not a result.

### 5. Reconcile against an authority where one exists

When a canonical list exists (a registry, an internal table, a controlled vocabulary), match
to it and record the match method and confidence instead of rewriting values by eye. Keep
three outcomes distinct: **matched**, **new** (genuinely absent from the authority) and
**ambiguous** (two plausible matches). Never let ambiguous rows silently become matches.

### 6. Apply in named, reversible steps

One step is one decision: `trim_whitespace`, `casefold_city`, `merge_acme_variants`. For
each step write down the operation, the rows affected, and the before/after values for a
sample. Keep the original column beside the cleaned one (`name_raw` next to `name`), not
instead of it. Nothing is overwritten in place on a first pass.

### 7. Stop when the next step is judgement, not mechanics

The pass ends when the remaining variants require deciding what the data *means*. That
decision belongs to the data's owner, not to a cleaner with a distance function.

## Pitfalls

- **Cleaning before profiling.** You cannot show the pass was safe, and you will not notice the row it ate.
- **Merging on a distance threshold alone.** "Jon" and "John" are distance 1 and may be two people.
- **Normalising the join key but not the other side.** The join still drops rows, now for a different reason.
- **Coercing to a type too early.** `"007"` becomes `7`, and the leading zero was the identifier.
- **Dropping rows to make the count match.** A count is a finding; deleting evidence to fix it is not cleaning.
- **Silent deduplication.** Merging duplicates without recording which rows collapsed destroys the audit trail.

## Verification

Three checkable claims before the file ships: the row count reconciles (rows removed equal
duplicates merged, and you can name each merge); the distinct count per changed column is
explained; and every step in the log can be reversed from the `*_raw` columns. If a claim
cannot be checked, the step was not a cleaning step.
