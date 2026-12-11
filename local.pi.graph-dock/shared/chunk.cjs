"use strict";

/**
 * Text → chunks, with byte offsets that slice the original text back to exactly
 * the chunk you were handed.
 *
 * The dock knows every file in the project, its language, its size and what it
 * imports, but the only thing a caller could get back was a whole file. This is
 * the missing half: given a file's text, return passages that fit a budget, each
 * carrying the span it came from, so a caller can cite `path [bytes a-b]`
 * instead of paraphrasing a file it read in full and truncated.
 *
 * Pure text in, chunks out — no `fs`, no cache, no host, no clock. Five rules are
 * load-bearing:
 *
 *   1. **A separator ladder.** Cut at the coarsest boundary that keeps every
 *      piece under `targetChars`: blank line, then newline, then sentence end,
 *      then space, then a hard cut. Prose stays in paragraphs; only a minified
 *      one-line file ends up cut mid-token, because no better boundary exists.
 *   2. **A fenced code block is atomic.** A boundary that lands inside a fence
 *      moves to its end or, for a large block, back to its opening line. A
 *      chunk starting at that opening includes the whole block, even above
 *      the target size. An unclosed fence runs to EOF; no source is skipped.
 *   3. **Offsets are bytes, measured on the original string.** Byte length is
 *      accumulated per code point (`Buffer.byteLength`), never taken from
 *      `String#length`, so `[startByte, endByte)` really does slice the file.
 *      Non-ASCII is where character arithmetic silently drifts.
 *   4. **The tail-halving rule.** When what is left is between 1× and 2× the
 *      target, the remainder is split in half instead of emitting a short stub
 *      followed by a long chunk. Two even chunks read better than lopsided ones.
 *   5. **The progress guard.** An overlap window that would swallow the whole
 *      next chunk drops the overlap for that boundary (a start at `end` still
 *      covers everything), and if even that cannot advance, the walk moves one
 *      character. The loop cannot spin, whatever the input.
 *
 * The chunker never throws: an empty file, one 1 MB line, a lone fence, CRLF, a
 * BOM and binary junk all return a result a caller can use.
 */

const crypto = require("node:crypto");

const DEFAULTS = { targetChars: 1200, overlapChars: 150, maxChunks: 400, version: 1 };

/** Below this every separator is noise; chunking has stopped being a reduction. */
const MIN_TARGET = 16;

/** Combine prose and a closed fence up to this multiple of the target. */
const FENCE_HEADROOM = 4;

/**
 * Coarsest first. Every cut lands at the *end* of a separator match, so pieces
 * concatenate back to the original text with nothing dropped or duplicated.
 */
const SEPARATOR_LADDER = [
  { name: "blank-line", re: /\r?\n[ \t]*\r?\n/ },
  { name: "newline", re: /\r?\n/ },
  { name: "sentence", re: /[.!?]["')\]]?(?=[ \t])/ },
  { name: "space", re: /[ \t]+/ },
];

/* ------------------------------------------------------------------- options */

function wholeNumber(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.floor(n);
}

function normalizeOptions(options) {
  const opts = options && typeof options === "object" ? options : {};

  let target = wholeNumber(opts.targetChars, DEFAULTS.targetChars);
  if (target <= 0) target = DEFAULTS.targetChars;
  target = Math.max(MIN_TARGET, target);

  let overlap = wholeNumber(opts.overlapChars, DEFAULTS.overlapChars);
  if (overlap < 0) overlap = DEFAULTS.overlapChars;
  // An overlap as wide as the target could never advance: one chunk's tail would
  // be the whole of the next. Half the target is the widest that still leaves
  // text to move forward over.
  overlap = Math.min(overlap, Math.floor(target / 2));

  let maxChunks = wholeNumber(opts.maxChunks, DEFAULTS.maxChunks);
  if (maxChunks <= 0) maxChunks = DEFAULTS.maxChunks;

  const version = Math.max(1, wholeNumber(opts.version, DEFAULTS.version) || DEFAULTS.version);
  // The file the text came from, when the caller knows it: two byte-identical
  // files must not share a chunk id.
  const where = typeof opts.path === "string" ? opts.path : "";
  return { target, overlap, maxChunks, version, path: where };
}

/* --------------------------------------------------------------- measurement */

/**
 * Byte offset of every code-unit index, `Buffer.byteLength`-exact.
 *
 * `for…of` walks code points, so a surrogate pair adds its 4 bytes once and the
 * interior index (between the halves) maps to the end of the pair. Boundaries
 * are snapped away from that index later, so the arithmetic only has to be
 * monotone; the accumulated total is what must be exact, and it is.
 */
function byteIndex(text) {
  const out = new Float64Array(text.length + 1);
  let bytes = 0;
  let i = 0;
  for (const point of text) {
    const size = Buffer.byteLength(point);
    out[i] = bytes;
    for (let k = i + 1; k < i + point.length; k += 1) out[k] = bytes + size;
    i += point.length;
    bytes += size;
  }
  out[text.length] = bytes;
  return out;
}

/** Never cut between the halves of a surrogate pair. */
function snapIndex(text, index) {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const code = text.charCodeAt(index);
  if (code >= 0xdc00 && code <= 0xdfff) return index - 1;
  return index;
}

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/** 1-based line number of a character offset. */
function lineOf(starts, position) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= position) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

const HEADING = /^[ \t]{0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/;

/** Markdown ATX headings, in document order, with their char offsets. */
function headings(text) {
  const out = [];
  let pos = 0;
  while (pos <= text.length) {
    let end = text.indexOf("\n", pos);
    if (end < 0) end = text.length;
    // A BOM sits in front of the first line's marker; it is not part of the heading.
    const line = text.slice(pos, end).replace(/^\uFEFF/, "");
    const match = HEADING.exec(line);
    if (match && match[2]) {
      out.push({ start: pos, level: match[1].length, title: match[2].replace(/[ \t]+#+$/, "").trim() });
    }
    if (end >= text.length) break;
    pos = end + 1;
  }
  return out;
}

/** The most recent heading at or before `position` — the section it belongs to. */
function headingAt(list, position) {
  let lo = 0;
  let hi = list.length - 1;
  let found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].start <= position) {
      found = list[mid];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/**
 * Fenced code blocks, in document order. `end` is just past the closing fence
 * line's newline so a boundary there starts the next chunk on a fresh line.
 */
function fences(text) {
  const out = [];
  let open = null;
  let pos = 0;
  while (pos < text.length) {
    const newline = text.indexOf("\n", pos);
    const lineEnd = newline < 0 ? text.length : newline;
    const next = newline < 0 ? text.length : newline + 1;
    const match = FENCE.exec(text.slice(pos, lineEnd));
    if (match) {
      const marker = match[1][0];
      if (!open) open = { start: pos, marker, end: next, closed: false };
      else if (marker === open.marker) {
        open.end = next;
        open.closed = true;
        out.push(open);
        open = null;
      }
    }
    if (newline < 0) break;
    pos = next;
  }
  if (open) {
    open.end = text.length;
    out.push(open);
  }
  return out;
}

/** The fence strictly containing `position`, if any. */
function fenceAt(list, position) {
  let lo = 0;
  let hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const fence = list[mid];
    if (position <= fence.start) hi = mid - 1;
    else if (position >= fence.end) lo = mid + 1;
    else return fence;
  }
  return null;
}

/** Keep a boundary out of a code block, or fall back to before the fence. */
function fenceSafeEnd(text, list, start, end, target) {
  if (end >= text.length) return end;
  const fence = fenceAt(list, end);
  if (!fence) return end;
  if (fence.closed && fence.end - start <= target * FENCE_HEADROOM) return fence.end;
  // Put a large or unclosed fence in its own chunk. Once at its opening,
  // consume the entire fence (even above the target); a partial chunk would
  // make fenceSafeStart skip bytes that have never been emitted.
  return fence.start > start ? fence.start : fence.end;
}

/** Keep the next chunk's start out of a code block. */
function fenceSafeStart(list, position) {
  const fence = fenceAt(list, position);
  // A safe previous end means this fence was already emitted in full.
  return fence ? fence.end : position;
}

/* ---------------------------------------------------------------- segmenting */

/** Cut `[start, end)` at one separator level. Pieces cover the range exactly. */
function splitAt(text, start, end, separator) {
  const region = text.slice(start, end);
  const re = new RegExp(separator.re.source, "g");
  const pieces = [];
  let cursor = start;
  let match;
  while ((match = re.exec(region)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const at = start + match.index + match[0].length;
    if (at <= cursor || at >= end) continue;
    pieces.push({ start: cursor, end: at });
    cursor = at;
  }
  if (cursor < end) pieces.push({ start: cursor, end });
  return pieces;
}

function hardSplit(text, start, end, target, out) {
  let pos = start;
  while (pos < end) {
    let next = snapIndex(text, Math.min(end, pos + target));
    if (next <= pos) next = Math.min(end, pos + 2);
    out.push({ start: pos, end: next });
    pos = next;
  }
}

/**
 * Descend the ladder for over-long pieces only. A piece already under the target
 * keeps the boundary it was given, which is what makes the coarsest separator
 * win: a 900-char paragraph is never re-cut at a sentence just because the
 * target is 1200.
 */
function refine(text, start, end, level, target, out) {
  if (end <= start) return;
  if (end - start <= target) {
    out.push({ start, end });
    return;
  }
  if (level >= SEPARATOR_LADDER.length) {
    hardSplit(text, start, end, target, out);
    return;
  }
  const pieces = splitAt(text, start, end, SEPARATOR_LADDER[level]);
  if (pieces.length <= 1) {
    refine(text, start, end, level + 1, target, out);
    return;
  }
  for (const piece of pieces) refine(text, piece.start, piece.end, level + 1, target, out);
}

function segments(text, target) {
  const out = [];
  refine(text, 0, text.length, 0, target, out);
  return out;
}

/** Largest segment end at or before `value`, or null. */
function boundaryAtOrBefore(ends, value) {
  let lo = 0;
  let hi = ends.length - 1;
  let found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ends[mid] <= value) {
      found = ends[mid];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/* ------------------------------------------------------------------ chunking */

/**
 * The best end at or before `limit`.
 *
 * A declared boundary wins when it uses at least half the window. When it does
 * not, the following piece is one long run — a minified line, a wall of code —
 * and stopping at the boundary would hand back a stub of a chunk; cutting at the
 * limit is the same cut the ladder would have made, so take it.
 */
function preferredEnd(text, ends, start, limit) {
  const boundary = boundaryAtOrBefore(ends, limit);
  if (boundary !== null && boundary > start && boundary - start >= (limit - start) / 2) return boundary;
  const inside = snapIndex(text, limit);
  if (inside > start) return inside;
  return boundary !== null && boundary > start ? boundary : Math.min(text.length, start + 1);
}

function build(text, opts) {
  const { target, overlap, maxChunks, version } = opts;
  const bytes = byteIndex(text);
  const lineList = lineStarts(text);
  const headingList = headings(text);
  const fenceList = fences(text);
  const ends = segments(text, target).map((piece) => piece.end);
  // Provenance: content + where + which settings produced it. Re-chunking under
  // a different target or version must not reuse an id, and neither may two
  // byte-identical files: an id that named only the text collided for every
  // copy of a boilerplate file, so the path is part of it when the caller knows
  // the path.
  const digest = crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
  const where = typeof opts.path === "string" && opts.path
    ? `${crypto.createHash("sha256").update(opts.path, "utf8").digest("hex").slice(0, 8)}-`
    : "";

  const chunks = [];
  const push = (start, end) => {
    const startLine = lineOf(lineList, start);
    const endLine = Math.max(startLine, lineOf(lineList, Math.max(start, end - 1)));
    const heading = headingAt(headingList, start);
    chunks.push({
      id: `${where}${digest}-${bytes[start]}-${version}`,
      index: chunks.length,
      startByte: bytes[start],
      endByte: bytes[end],
      startLine,
      endLine,
      heading: heading ? heading.title : null,
      text: text.slice(start, end),
    });
  };

  let start = 0;
  while (start < text.length && chunks.length < maxChunks) {
    const remaining = text.length - start;
    let end;
    if (remaining <= target) {
      end = text.length;
    } else if (remaining < target * 2) {
      // Tail-halving: the remainder is between 1× and 2× the target, so halving
      // it is the last chance to avoid a stub followed by a long chunk.
      end = preferredEnd(text, ends, start, start + Math.floor(remaining / 2));
    } else {
      end = preferredEnd(text, ends, start, Math.min(text.length, start + target));
    }
    end = fenceSafeEnd(text, fenceList, start, end, target);
    if (end <= start) end = Math.min(text.length, start + Math.max(1, Math.min(target, remaining)));
    push(start, end);
    if (end >= text.length) break;

    // The overlap shares this chunk's tail with the next one; the guards keep the
    // walk monotone when that tail is all there is.
    // Snapping is not cosmetic: `end - overlap` can land between the halves of a
    // surrogate pair, and a chunk that starts mid-pair cannot be sliced back.
    let next = snapIndex(text, end - overlap);
    if (next <= start) next = end;
    next = fenceSafeStart(fenceList, next);
    if (next <= start) next = start + 1;
    if (next >= text.length) break;
    start = next;
  }

  const totalBytes = bytes[text.length];
  const totalChars = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
  const last = chunks.length ? chunks[chunks.length - 1] : null;
  return {
    chunks,
    stats: {
      chunks: chunks.length,
      totalBytes,
      avgChars: chunks.length ? Math.round(totalChars / chunks.length) : 0,
      truncated: Boolean(last && last.endByte < totalBytes),
    },
  };
}

/**
 * @param {string} source
 * @param {{ targetChars?: number, overlapChars?: number, maxChunks?: number, version?: number }} [options]
 * @returns {{ chunks: Array<{ id: string, index: number, startByte: number, endByte: number, startLine: number, endLine: number, heading: string|null, text: string }>, stats: { chunks: number, totalBytes: number, avgChars: number, truncated: boolean } }}
 */
function chunkText(source, options) {
  const text = typeof source === "string" ? source : source === null || source === undefined ? "" : String(source);
  const opts = normalizeOptions(options);
  if (text.length === 0) {
    return { chunks: [], stats: { chunks: 0, totalBytes: 0, avgChars: 0, truncated: false } };
  }
  try {
    return build(text, opts);
  } catch {
    // Never throw at a caller mid-turn: an empty chunk list is a usable answer.
    return { chunks: [], stats: { chunks: 0, totalBytes: Buffer.byteLength(text, "utf8"), avgChars: 0, truncated: true } };
  }
}

/**
 * Join two adjacent chunks back into one, trimming the longest suffix of `a` that
 * is a prefix of `b` — the inverse of the overlap, for callers that want the
 * passage whole again.
 */
function mergeOverlappingStrings(a, b) {
  const left = typeof a === "string" ? a : a === null || a === undefined ? "" : String(a);
  const right = typeof b === "string" ? b : b === null || b === undefined ? "" : String(b);
  if (!left) return right;
  if (!right) return left;
  const max = Math.min(left.length, right.length);
  for (let k = max; k > 0; k -= 1) {
    if (left.endsWith(right.slice(0, k))) return left + right.slice(k);
  }
  return left + right;
}

module.exports = { DEFAULTS, chunkText, mergeOverlappingStrings };
