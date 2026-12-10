# Graph Dock

Explore project dependencies in a directional graph, with a `context_pack` agent tool on top of the same scan.

This file documents the tool and the module behind it, not the panel.

## `context_pack` (agent tool)

Returns the relevant chunks of workspace files, with byte and line spans, packed into one text.

```jsonc
{ "paths": ["src/app.ts", "docs/setup.md"], "query": "retry policy", "budgetChars": 12000 }
```

- `paths` — workspace-relative files. A path that resolves outside the open workspace is refused *by name*, never silently dropped.
- `query` — optional. Chunks that mention its words rank first (the same tokeniser the graph recall uses). Without it, chunks arrive in document order.
- `budgetChars` — characters of chunk text plus header lines. Default 12000, capped at 40000.

Chunks that do not fit are **omitted and counted**, never truncated mid-chunk, so a returned span always means what it says. The result carries `root`, `usedChars`, `included`, `omitted`, `truncated`, a per-file list of chunk spans, and `text` in which every chunk is preceded by a citation header:

```
--- src/app.ts [bytes 2048-3187] Retry
```

The tool only reads files under the workspace root (with the same 256 KiB per-file read limit the scan uses) and returns their text to the agent. It never writes, never runs a process and never touches the network.

## `shared/chunk.cjs` (the module)

`chunkText(source, options)` → `{ chunks, stats }`. Pure text in, chunks out: no `fs`, no host, no cache.

```js
const { chunkText, mergeOverlappingStrings } = require("./shared/chunk.cjs");
const { chunks, stats } = chunkText(fileText, { targetChars: 1200, overlapChars: 150, version: 1 });
```

Each chunk is `{ id, index, startByte, endByte, startLine, endLine, heading, text }`, and `Buffer.from(source, "utf8").subarray(startByte, endByte)` returns exactly `text` — offsets are real bytes, not character counts.

| option | default | meaning |
| --- | --- | --- |
| `targetChars` | 1200 | largest chunk, in characters (minimum 16) |
| `overlapChars` | 150 | shared tail between adjacent chunks (capped at half the target) |
| `maxChunks` | 400 | hard cap; `stats.truncated` reports when it bit |
| `version` | 1 | part of every chunk id, so re-chunking under new settings never reuses an id |

Boundaries follow a separator ladder — blank line, newline, sentence end, space, hard cut — so prose stays in paragraphs and only a minified one-line file gets cut mid-token. A boundary that lands inside a fenced code block moves to the closing fence. A remainder between 1× and 2× the target is halved rather than emitted as a stub plus a long chunk. `stats` also includes `chunks`, `totalBytes` and `avgChars`.

The module never throws: empty input, one 1 MB line, a lone fence, CRLF, a BOM and binary junk all return a usable result.

## `shared/pathcite.cjs` (the module)

`citations(source, { from, index })` → `{ references, edges, counters }`. Markdown text in, resolved file references out: no `fs`, no host, no cache. `indexOf(ids)` builds the lookup the scan resolves against.

The graph no longer holds imports only. A markdown file is a node with `docs: true`, and a file a document names becomes an edge with `kind: "citation"`, so a caller can tell documentation evidence from an import by looking at one field:

| kind | examples | prose | in a fenced code block |
| --- | --- | --- | --- |
| `backticked` | `` `src/net/retry.rs:42` `` | 0.8 | 0.4 |
| `link` | `[retry](src/net/retry.rs#L42)` | 0.7 | 0.35 |
| `bare` | `see src/net/retry.rs` | 0.6 | 0.3 |

`strength` is that weight, and `confidence` buckets it onto the import edges' own labels (`EXTRACTED` / `INFERRED` / `AMBIGUOUS`), so nothing downstream needs a new case. A reference inside a fenced code block is halved because a code sample may be illustrative.

A reference resolves only against files the graph already holds: an exact project-relative path, a two-segment tail (`net/retry.rs` → `src/net/retry.rs`), or a bare filename that exactly one file bears. A bare filename two files share is refused rather than guessed. A `:12`, `:12-18`, `#L12` or `#L12-L18` suffix is stripped before resolution and recorded as the edge's `line`/`endLine`.

A link destination is one path, not somewhere to look for one: only nothing, a `:12`/`#L12` span, a `#heading` fragment or a `?query` may follow it. `[t](<src/a.ts+backup.ts>)` names two files in one destination, so the whole destination is resolved — and counted unresolved — instead of citing the `src/a.ts` that happens to exist while `+backup.ts` disappears without a word.

Nothing is dropped in silence: `counters` carries `references`, `resolved`, `unresolved`, `ambiguous`, `selfCitations`, `fenced`, `longLines` (a line over 8 KiB is generated, not prose), the per-kind counts, and `angleBracketed` (link destinations written as `[t](<../a.ts>)`, whose one wrapping `<`/`>` pair is stripped before resolution and counted as stripped). `main.js` aggregates them onto `graph.citations` and the panel payload.

Those documentation edges are deliberately **excluded** from `cycles`, `godNodes`, `communities`, `levels`, `impact` and `confidenceSummary` (see the note in `shared/analysis.cjs`): a README that cites twenty files is not an architectural hub, two documents citing each other are not a cycle, and "what breaks if I change this" is an import question. The evidence still rides on the graph for a caller that asks about documentation explicitly.

## Source-scan diagnostics

Panel requests may not select another workspace root. File reveal checks its
canonical target. Source, documentation and module scans have bounded directory
entry, file and input-byte limits, strict UTF-8 checks and protected-source
exclusions. The partial flag and scanDiagnostics report omissions. Static graph
and symbol extraction remains heuristic; these checks are not a filesystem
sandbox or an atomic snapshot against concurrent workspace changes.

The `context_pack` reader opens with `O_NOFOLLOW`, as the scanner does, so a
symlink swapped in after the canonical-path check is refused rather than
followed. A `budgetChars` below 1 is refused instead of silently becoming the
default, and `graph.impact` reports the depth/node caps it actually applied
(`caps`, where `null` means unlimited). The panel's working-tree read runs on
the async Git transport, overlapping the scan instead of blocking behind two
`execFileSync` spawns, and is reused for 1.5 s between polls.
