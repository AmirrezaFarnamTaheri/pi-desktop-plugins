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
