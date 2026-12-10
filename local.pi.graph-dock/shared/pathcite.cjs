"use strict";

/**
 * pathcite — a file path named in a markdown document that resolves to a file
 * the graph already holds ("the retry logic lives in `src/net/retry.rs:42`").
 *
 * Documentation that names code is evidence of a dependency, but it is not an
 * import: nothing at runtime loads the file because a README mentions it. So a
 * resolved reference becomes an edge of its own kind (`citation`) with its own
 * evidence ladder, and everything that reasons about imports can leave it out
 * by looking at `kind`.
 *
 * The shape is ported from xerj's `autoindex/src/detect/pathcite.rs` — the
 * token regex, the suffix-only resolution, and the weight/confidence ladder —
 * re-implemented here for the graph the dock already builds. Where this takes a
 * different decision it is written down below.
 *
 * ## Reference kinds and the evidence ladder
 *
 * | kind         | weight | why |
 * | ------------ | ------ | --- |
 * | `backticked` | 0.8    | the author stopped prose to name a path exactly |
 * | `link`       | 0.7    | formatted as a link, but links also cite the outside world |
 * | `bare`       | 0.6    | most doc→code mentions are bare paths in prose |
 *
 * A reference inside a fenced code block is worth `FENCE_FACTOR` of the same
 * reference in prose: a code sample may be illustrative, copied from an older
 * revision, or a hypothetical. `confidence` buckets the resulting strength onto
 * the import edges' own three labels, so no consumer needs a new case; `kind`
 * is the discriminator between documentation evidence and an import.
 *
 * ## Resolution (deterministic, never guessed)
 *
 * A token is a maximal `[A-Za-z0-9_./-]` run ending in `.ext`; `:` and `#` sit
 * outside that class, so a `:42` / `#L42` suffix never enters the token and is
 * recorded separately. Leading `/`, `./`, `../` are stripped, then:
 *
 *   1. an exact project-relative match wins outright (`resolution: exact`);
 *   2. a token with two or more path segments may match a file's tail
 *      (`net/retry.rs` → `src/net/retry.rs`); several candidates take the
 *      lexicographically smallest and are counted ambiguous (`suffix`);
 *   3. a bare filename resolves only when exactly one file in the graph bears
 *      it (`name`). This is a deliberate difference from pathcite, which
 *      refuses every bare name: the node set here is the project's own graph,
 *      not a whole corpus, so `README.md` naming the only README is
 *      unambiguous. When more than one file shares the name the reference is
 *      refused and counted ambiguous.
 *
 * A link destination is one path, not a place to look for one: its path must be
 * the whole destination, followed only by nothing or a `:12` / `#L12` span, a
 * `#heading` fragment or a `?query`. `[t](<src/a.ts+backup.ts>)` is a list
 * written as one target, so it is resolved as the single path
 * `src/a.ts+backup.ts` and counted unresolved — never as `src/a.ts` with
 * `+backup.ts` dropped in silence.
 *
 * A path that names nothing is a dangling citation and is counted unresolved —
 * but only when it carries a directory. A bare token that matches nothing is
 * prose (`Node.js`, `e.g`, `1.2.3`), not a citation, and is never counted; the
 * extension allow-list (`CITE_EXTENSIONS`) rejects most of it before resolution
 * is even attempted. A document citing itself is skipped and counted: it tells a
 * reader nothing.
 *
 * Nothing in this module throws on hostile input. Markdown is untrusted text:
 * unclosed fences, `[` with no `]`, `](`, 1 MB lines, lone backticks and binary
 * junk all come back as "no citations", never as an exception.
 */

/** The edge kind every resolved reference carries, so callers can separate it. */
const EDGE_KIND = "citation";

const KIND_WEIGHT = { backticked: 0.8, link: 0.7, bare: 0.6 };
const FENCE_FACTOR = 0.5;

/** Strength at which a reference reads as EXTRACTED / INFERRED evidence. */
const EXTRACTED_AT = 0.75;
const INFERRED_AT = 0.35;

/**
 * A line this long is generated or minified, not prose: scanning it costs more
 * than any citation it could contain, so it is skipped and counted as
 * `counters.longLines` rather than dropped in silence.
 */
const MAX_LINE = 8 * 1024;

/**
 * Path tokens: a maximal `[A-Za-z0-9_./-]` run that ends in `.ext`. `:` and `#`
 * are outside that class, so a `:42` / `#L42` line suffix never enters a token.
 *
 * Hand-scanned rather than matched with `[A-Za-z0-9_./-]+\.[A-Za-z0-9_]+`: that
 * regex is quadratic on one 200 KB line of prose (the greedy class walks to the
 * end of the line at every start position), and a document is untrusted input.
 * The rule below is the one the regex implements, in linear time: inside a run,
 * the rightmost dot that has an alphanumeric tail starts the extension, and the
 * token is the run up to the end of that tail.
 */
function isTokenChar(ch) {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9")
    || ch === "_" || ch === "." || ch === "/" || ch === "-";
}

function isWordChar(ch) {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_";
}

/** Every path token in one line, in order, with its offset. Linear in the line. */
function scanTokens(text) {
  const out = [];
  const source = typeof text === "string" ? text : "";
  const length = source.length;
  let i = 0;
  while (i < length) {
    if (!isTokenChar(source.charAt(i))) {
      i += 1;
      continue;
    }
    const start = i;
    while (i < length && isTokenChar(source.charAt(i))) i += 1;
    const run = source.slice(start, i);
    for (let k = run.length - 1; k > 0; k -= 1) {
      if (run.charAt(k) !== "." || !isWordChar(run.charAt(k + 1))) continue;
      let end = k + 1;
      while (end < run.length && isWordChar(run.charAt(end))) end += 1;
      out.push({ token: run.slice(0, end), index: start });
      // The rest of the run is ordinary text again, exactly where a regex
      // `lastIndex` would have left the scan.
      i = start + end;
      break;
    }
  }
  return out;
}
/** `:42`, `:42-58`, `#L42`, `#L42-L58`, with optional `C3` column parts. */
const SUFFIX = /^(?::(\d+)(?:-(\d+))?|#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?)/;
/**
 * What may follow the path inside a link destination: nothing, a `:12` /
 * `:12-18` line span, a `#L12` span, a `#heading` fragment (`docs/guide.md#install`
 * names a heading of the same file, not another file) or a `?query`. Anything
 * else means the destination is not one path — `[t](<src/a.ts+backup.ts>)` names
 * two files in a single destination — and resolving only its prefix would cite a
 * file the author never named while dropping the rest in silence.
 */
const LINK_REMAINDER = /^(?::\d+(?:-\d+)?|#\S*|\?\S*)?$/;
const INLINE_CODE = /`([^`\n]+)`/g;
const FENCE_LINE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/**
 * Extensions a prose reference may name. Anything else (`Node.js`, `e.g`,
 * `1.2.3`, `example.com`) is prose, never a citation, so the honesty counters
 * are not flooded with non-facts. Resolution still decides: a path here that is
 * not a graph node is either counted unresolved or (bare) ignored.
 */
const CITE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "vue", "svelte",
  "py", "go", "rs", "java", "kt", "cs", "rb", "php",
  "c", "h", "cc", "cpp", "hpp",
  "md", "markdown", "mdx", "rst", "txt",
  "json", "jsonc", "yml", "yaml", "toml", "ini", "cfg",
  "sh", "bash", "zsh", "ps1", "sql", "html", "css", "scss", "proto", "graphql", "tf",
]);

/** Strength → the shared confidence vocabulary the import edges already use. */
function confidenceFor(strength) {
  if (strength >= EXTRACTED_AT) return "EXTRACTED";
  if (strength >= INFERRED_AT) return "INFERRED";
  return "AMBIGUOUS";
}

/** How strong one reference kind is inside prose. */
function weightOf(kind, inFence) {
  const base = KIND_WEIGHT[kind] || KIND_WEIGHT.bare;
  return inFence ? base * FENCE_FACTOR : base;
}

/** `src/a.ts` → `ts`; a trailing dot (no extension) gives "". */
function extensionOf(token) {
  const dot = token.lastIndexOf(".");
  return dot < 0 ? "" : token.slice(dot + 1).toLowerCase();
}

/** Strip a leading `/`, `./` or `../` — repeatedly, since `.././x` is legal. */
function stripPrefixes(token) {
  let value = token;
  for (;;) {
    const next = value.replace(/^\/+/, "").replace(/^\.\//, "").replace(/^\.\.\//, "");
    if (next === value || next.length === 0) return next;
    value = next;
  }
}

/**
 * Split a reference's trailing text into a path and a `:line` / `#Lline` span.
 * A non-line `#fragment` (`docs/guide.md#install`) is dropped: it targets a
 * heading, not a different file.
 */
function splitSuffix(raw, tail) {
  let path = stripPrefixes(String(raw || "").trim());
  let text = typeof tail === "string" ? tail : "";
  const match = SUFFIX.exec(text);
  if (!match) return { path, line: null, endLine: null };
  const line = Number(match[1] || match[3]);
  const end = Number(match[2] || match[4] || match[1] || match[3]);
  if (!Number.isFinite(line)) return { path, line: null, endLine: null };
  return { path, line, endLine: Number.isFinite(end) ? end : line };
}

/**
 * The lookup a scan resolves against: file ids plus a name → ids index.
 * Structure mirrors `CorpusIndex` in the source, built from the graph's nodes.
 */
function indexOf(ids) {
  const files = new Set();
  const byName = new Map();
  for (const id of ids || []) {
    if (typeof id !== "string" || !id || files.has(id)) continue;
    files.add(id);
    const name = id.slice(id.lastIndexOf("/") + 1);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(id);
  }
  // Sorted once, so a suffix hit list's first entry is the smallest rel path.
  for (const list of byName.values()) list.sort();
  return { files, byName };
}

/**
 * Resolve one path token. Statuses: `hit`, `ambiguous`, `miss` (a path that
 * carries a directory and names nothing — a dangling citation, counted) and
 * `noise` (a bare name that names nothing — prose, never counted).
 */
function resolve(index, token) {
  if (!index || typeof token !== "string" || !token) return { status: "noise" };
  if (index.files.has(token)) return { status: "hit", id: token, resolution: "exact" };

  const segments = token.split("/").filter(Boolean).length;
  const name = token.slice(token.lastIndexOf("/") + 1);
  const candidates = index.byName.get(name) || [];

  if (segments >= 2) {
    const suffix = `/${token}`;
    const hits = candidates.filter((id) => id.endsWith(suffix));
    if (hits.length === 1) return { status: "hit", id: hits[0], resolution: "suffix" };
    if (hits.length > 1) return { status: "ambiguous", candidates: hits };
    return { status: "miss" };
  }
  if (candidates.length === 1) return { status: "hit", id: candidates[0], resolution: "name" };
  if (candidates.length > 1) return { status: "ambiguous", candidates };
  return { status: "noise" };
}

/**
 * Which lines sit inside a fenced code block. The fence markers themselves are
 * not content; a marker run of the other kind inside a fence is content; a fence
 * that never closes is treated as running to EOF.
 */
function fencedLines(lines) {
  const inside = new Array(lines.length).fill(false);
  let marker = null;
  for (let i = 0; i < lines.length; i += 1) {
    const match = FENCE_LINE.exec(lines[i]);
    if (marker === null) {
      if (match) marker = match[1].charAt(0);
      continue;
    }
    if (match && match[1].charAt(0) === marker) {
      marker = null;
      continue;
    }
    inside[i] = true;
  }
  return inside;
}

/** Does `[start, end)` touch any claimed range? */
function overlaps(claimed, start, end) {
  for (const [from, to] of claimed) {
    if (start < to && end > from) return true;
  }
  return false;
}

/** A link target worth resolving: relative, not a scheme, not an anchor. */
function isRelativeTarget(target) {
  if (!target) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return false;
  if (target.startsWith("//") || target.startsWith("#") || target.startsWith("/")) return false;
  return true;
}

/**
 * Every file reference in one markdown document, resolved against `index`.
 *
 * @param {string} source markdown text of a single document.
 * @param {{ from?: string, index?: { files: Set<string>, byName: Map<string, string[]> } }} [options]
 *   `from` is the document's node id; without it references and counters are
 *   still produced, but edges cannot name their source.
 * @returns {{
 *   references: Array<{ path: string, kind: string, inFence: boolean, strength: number, line: number|null, endLine: number|null, status: string, target: string|null, offset: number }>,
 *   edges: Array<{ from: string|null, to: string, kind: string, via: string, confidence: string, strength: number, inFence: boolean, line: number|null, endLine: number|null, resolution: string }>,
 *   counters: { references: number, resolved: number, unresolved: number, ambiguous: number, selfCitations: number, fenced: number, backticked: number, link: number, bare: number, angleBracketed: number },
 * }}
 */
function citations(source, options) {
  const counters = {
    references: 0,
    resolved: 0,
    unresolved: 0,
    ambiguous: 0,
    selfCitations: 0,
    fenced: 0,
    backticked: 0,
    link: 0,
    bare: 0,
    angleBracketed: 0,
    longLines: 0,
  };
  const references = [];
  const empty = { references, edges: [], counters };

  const text = typeof source === "string"
    ? source
    : source === null || source === undefined
      ? ""
      : String(source);
  if (!text) return empty;

  const opts = options && typeof options === "object" ? options : {};
  const index = opts.index && opts.index.files ? opts.index : indexOf([]);
  const from = typeof opts.from === "string" && opts.from ? opts.from : null;

  /** One edge per target; the strongest evidence for that pair wins. */
  const seen = new Map();

  /** Record one candidate reference after resolution. */
  const record = (kind, raw, offset, inFence, tail) => {
    const { path: target, line, endLine } = splitSuffix(raw, tail);
    if (!target) return;
    if (!CITE_EXTENSIONS.has(extensionOf(target))) return;
    const verdict = resolve(index, target);
    // A bare name that matches nothing is prose, not a citation: never counted.
    if (verdict.status === "noise") return;

    counters.references += 1;
    counters[kind] += 1;
    if (inFence) counters.fenced += 1;
    const strength = weightOf(kind, inFence);

    references.push({
      path: target,
      kind,
      inFence,
      strength: Math.round(strength * 100) / 100,
      line,
      endLine,
      status: verdict.status,
      target: verdict.status === "hit" ? verdict.id : null,
      offset,
    });

    if (verdict.status === "ambiguous") {
      counters.ambiguous += 1;
      return;
    }
    if (verdict.status === "miss") {
      counters.unresolved += 1;
      return;
    }
    if (verdict.status !== "hit") return;
    if (from && verdict.id === from) {
      // A document citing itself says nothing; counted so the loss is visible.
      counters.selfCitations += 1;
      return;
    }
    counters.resolved += 1;
    const edge = {
      from,
      to: verdict.id,
      kind: EDGE_KIND,
      via: kind,
      confidence: confidenceFor(strength),
      strength: Math.round(strength * 100) / 100,
      inFence,
      line,
      endLine,
      resolution: verdict.resolution,
    };
    const existing = seen.get(verdict.id);
    if (!existing || edge.strength > existing.strength) seen.set(verdict.id, edge);
  };

  let lines;
  try {
    lines = text.split(/\r?\n/);
  } catch {
    return empty;
  }
  const fenced = fencedLines(lines);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    if (line.length > MAX_LINE) {
      counters.longLines += 1;
      continue;
    }
    // A fence marker line is syntax, not prose: it names nothing.
    if (FENCE_LINE.test(line)) continue;
    const inFence = fenced[i] === true;
    const claimed = [];

    // 1. Markdown links: `[label](target)`. A hand scan, not a regex: first `]`
    //    then first `)` wins, which is how renderers degrade on stray brackets.
    let cursor = 0;
    while (cursor < line.length) {
      const open = line.indexOf("[", cursor);
      if (open < 0) break;
      const close = line.indexOf("]", open + 1);
      if (close < 0) break;
      if (line.charAt(close + 1) !== "(") {
        cursor = open + 1;
        continue;
      }
      const paren = line.indexOf(")", close + 2);
      if (paren < 0) break;
      const inner = line.slice(close + 2, paren);
      claimed.push([open, paren + 1]);
      // `[t](url "title")`: the target is the first whitespace-delimited word.
      const written = inner.trim().split(/[ \t]+/)[0] || "";
      // CommonMark also allows the destination in angle brackets —
      // `[t](<../ts/app.ts>)` — where the brackets are syntax, not part of the
      // path. Strip one wrapping pair before anything reads a path out of it, and
      // count the strip: a destination this scan had to unwrap is reported even
      // when the path inside it then fails to resolve. Without the strip the
      // path starts at offset 1 of the target, the `index === 0` guard below
      // rejects it, and a real doc → code edge is lost in silence.
      const bracketed = written.length > 2 && written.startsWith("<") && written.endsWith(">");
      const target = bracketed ? written.slice(1, -1) : written;
      if (bracketed) counters.angleBracketed += 1;
      if (isRelativeTarget(target)) {
        const lead = scanTokens(target)[0];
        // The path must *start* the target: `[t](a.md#x)` resolves, `[t](x a.md)`
        // has no leading path to read.
        if (lead && lead.index === 0) {
          const urlAt = inner.indexOf(written);
          // The offset is the path's position in the line, so a stripped `<` moves
          // it one character to the right.
          const offset = close + 2 + (urlAt < 0 ? 0 : urlAt) + (bracketed ? 1 : 0);
          const rest = target.slice(lead.token.length);
          // One destination, one path: a remainder that is neither empty nor a
          // line span / fragment / query is not the path's tail. Resolve the
          // *whole* destination instead of its prefix — it names no file the
          // graph holds, so the reference is counted unresolved rather than
          // pointing at `src/a.ts` with `+backup.ts` dropped without a word.
          if (LINK_REMAINDER.test(rest)) record("link", lead.token, offset, inFence, rest);
          else record("link", target, offset, inFence, "");
        }
      }
      cursor = paren + 1;
    }

    // 2. Inline code spans: `` `src/net/retry.rs:42` ``. Ranges already taken by
    //    a link are skipped, so a path inside a link target is attributed once.
    INLINE_CODE.lastIndex = 0;
    let span;
    while ((span = INLINE_CODE.exec(line)) !== null) {
      const spanStart = span.index;
      const spanEnd = span.index + span[0].length;
      if (overlaps(claimed, spanStart, spanEnd)) continue;
      claimed.push([spanStart, spanEnd]);
      const content = span[1];
      for (const token of scanTokens(content)) {
        const start = spanStart + 1 + token.index;
        record("backticked", token.token, start, inFence, content.slice(token.index + token.token.length));
      }
    }

    // 3. Bare paths in prose, at the lowest rung. A token that starts with `//`
    //    right after a scheme colon is part of a URL, not a citation.
    for (const token of scanTokens(line)) {
      const start = token.index;
      const end = start + token.token.length;
      if (overlaps(claimed, start, end)) continue;
      const leading = /^\/+/.exec(token.token);
      if (leading && line.charAt(start - 1) === ":") continue;
      record("bare", token.token, start + (leading ? leading[0].length : 0), inFence, line.slice(end));
    }
  }

  const edges = [...seen.values()].sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  return { references, edges, counters };
}

/**
 * Scan many documents in one pass: `docs` is `[{ id, source }]`, and the result
 * carries the edges plus the totals a caller must report rather than drop.
 *
 * @param {Array<{ id: string, source: string }>} docs
 * @returns {{ edges: Array<object>, counters: { docs: number, references: number, resolved: number, unresolved: number, ambiguous: number, selfCitations: number, fenced: number, backticked: number, link: number, bare: number, angleBracketed: number } }}
 */
function scanDocuments(docs) {
  const list = Array.isArray(docs) ? docs : [];
  const index = indexOf(list.map((doc) => (doc && doc.id) || ""));
  const counters = {
    docs: 0,
    references: 0,
    resolved: 0,
    unresolved: 0,
    ambiguous: 0,
    selfCitations: 0,
    fenced: 0,
    backticked: 0,
    link: 0,
    bare: 0,
    angleBracketed: 0,
    longLines: 0,
  };
  const edges = [];
  for (const doc of list) {
    if (!doc || typeof doc.id !== "string" || !doc.id) continue;
    counters.docs += 1;
    const found = citations(doc.source, { from: doc.id, index });
    for (const key of Object.keys(counters)) {
      if (key === "docs") continue;
      counters[key] += found.counters[key] || 0;
    }
    for (const edge of found.edges) edges.push(edge);
  }
  edges.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  return { edges, counters };
}

module.exports = {
  EDGE_KIND,
  KIND_WEIGHT,
  FENCE_FACTOR,
  CITE_EXTENSIONS,
  confidenceFor,
  weightOf,
  extensionOf,
  splitSuffix,
  indexOf,
  resolve,
  citations,
  scanTokens,
  scanDocuments,
};
