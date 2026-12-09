"use strict";

/**
 * shared/chunk.cjs — pure text in, chunks out.
 *
 * Everything here is offline and deterministic. The properties that matter are
 * the ones a caller can be wrong about: that a returned span really slices the
 * file (including past non-ASCII), that a fenced block is never handed back in
 * halves, that adjacent chunks share a tail, and that a hostile input returns a
 * result instead of throwing.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { chunkText, mergeOverlappingStrings, DEFAULTS } = require("../shared/chunk.cjs");

/** The byte window a chunk claims, read straight out of the source. */
function sliceOf(source, chunk) {
  return Buffer.from(source, "utf8").subarray(chunk.startByte, chunk.endByte).toString("utf8");
}

/** Fence marker lines in a text — an odd count is an unterminated fence. */
function fenceLines(text) {
  return text.split(/\r?\n/).filter((line) => /^ {0,3}(`{3,}|~{3,})/.test(line)).length;
}

/** Reference heading lookup: the last ATX heading at or before `startLine`. */
function headingBefore(source, startLine) {
  const lines = source.split(/\r?\n/);
  let found = null;
  for (let i = 0; i < Math.min(startLine, lines.length); i += 1) {
    const match = /^ {0,3}#{1,6}[ \t]+(.+)$/.exec(lines[i]);
    if (match) found = match[1].replace(/[ \t]+#+$/, "").trim();
  }
  return found;
}

/* ---------------------------------------------------------------- provenance */

test("byte offsets slice the original text back out, non-ASCII included", () => {
  const source = [
    "# 标题",
    "",
    "引言：这是很长的介绍。".repeat(40),
    "",
    "## 安装 Install",
    "",
    "步骤。".repeat(300),
    "🙂 emoji tail 🙂".repeat(40),
  ].join("\n");

  const { chunks, stats } = chunkText(source, { targetChars: 400, overlapChars: 80 });

  assert.ok(chunks.length > 1, "the fixture should produce several chunks");
  for (const chunk of chunks) {
    assert.equal(sliceOf(source, chunk), chunk.text, `chunk #${chunk.index} must round-trip by bytes`);
    assert.ok(chunk.endByte > chunk.startByte, "a chunk covers at least one byte");
    assert.ok(chunk.text.length > 0);
    assert.ok(chunk.endLine >= chunk.startLine, "line range is ordered");
  }
  assert.equal(stats.totalBytes, Buffer.byteLength(source, "utf8"));
  assert.equal(stats.chunks, chunks.length);
  assert.equal(stats.truncated, false);
  // Naive arithmetic on character counts would drift here: 4645 bytes of text is
  // 1881 characters, so any offset past the first CJK paragraph proves the point.
  assert.notEqual(stats.totalBytes, source.length);
});

test("ids carry content, offset and version, and change with the settings", () => {
  const source = "hello world ".repeat(200);
  const one = chunkText(source, { targetChars: 200, overlapChars: 0, version: 1 });
  const two = chunkText(source, { targetChars: 200, overlapChars: 0, version: 2 });
  const other = chunkText(source, { targetChars: 400, overlapChars: 0, version: 1 });

  for (const chunk of one.chunks) {
    assert.match(chunk.id, /^[0-9a-f]{12}-\d+-\d+$/, "id is <sha[:12]>-<startByte>-<version>");
    assert.ok(chunk.id.includes(`-${chunk.startByte}-1`));
  }
  assert.notEqual(one.chunks[0].id, two.chunks[0].id, "a new version is a new id");
  assert.notDeepEqual(
    one.chunks.map((chunk) => chunk.id),
    other.chunks.map((chunk) => chunk.id),
    "a different target produces different ids",
  );
});

test("document order is monotone and the first chunk starts at byte 0", () => {
  const source = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} ${"text ".repeat(40)}`).join("\n\n");
  const { chunks, stats } = chunkText(source, { targetChars: 500, overlapChars: 100 });

  assert.equal(chunks[0].startByte, 0);
  assert.equal(chunks[chunks.length - 1].endByte, stats.totalBytes, "the last chunk reaches the end");
  for (let i = 1; i < chunks.length; i += 1) {
    assert.ok(chunks[i].startByte > chunks[i - 1].startByte, "starts increase");
    assert.ok(chunks[i].endByte >= chunks[i - 1].endByte, "ends do not go backwards");
    assert.equal(chunks[i].index, i);
  }
});

/* ------------------------------------------------------------------- fences */

test("a fenced code block is never cut in half", () => {
  const source = [
    "Intro paragraph that runs on for a while so the boundary has to be chosen carefully.".repeat(2),
    "",
    "```js",
    "const alpha = 1;",
    "const beta = 2;",
    "// " + "filler ".repeat(20),
    "```",
    "",
    "Closing paragraph with a little more prose to push the boundary past the fence.".repeat(2),
  ].join("\n");

  const { chunks } = chunkText(source, { targetChars: 120, overlapChars: 0 });

  for (const chunk of chunks) {
    assert.equal(fenceLines(chunk.text) % 2, 0, `chunk #${chunk.index} must not end inside a fence: ${JSON.stringify(chunk.text.slice(0, 60))}`);
  }
  const holders = chunks.filter((chunk) => chunk.text.includes("const alpha = 1;"));
  assert.equal(holders.length, 1, "the code block appears in exactly one chunk");
  const body = holders[0].text;
  assert.ok(body.includes("```js"), "the opening fence is inside the same chunk");
  assert.ok(body.includes("const beta = 2;"));
  assert.equal(fenceLines(body), 2, "opening and closing fence, both present");
});

test("an unterminated fence never ends a chunk that could have stopped before it", () => {
  const source = ["A paragraph of prose.", "", "```", "code that opens a fence and never closes it", "more"].join("\n");
  const { chunks } = chunkText(source, { targetChars: 30, overlapChars: 0 });
  const prose = chunks.find((chunk) => chunk.text.includes("A paragraph of prose."));
  assert.ok(prose, "the prose is chunked");
  assert.equal(fenceLines(prose.text), 0, "a lone fence does not leak into the prose chunk");
});

/* ------------------------------------------------------------- overlap/tail */

test("adjacent chunks share a tail", () => {
  const source = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} ${"body ".repeat(30)}`).join("\n\n");
  const { chunks } = chunkText(source, { targetChars: 400, overlapChars: 100 });

  assert.ok(chunks.length > 2);
  const [first, second] = chunks;
  assert.ok(second.startByte < first.endByte, "the byte ranges overlap");
  const shared = Buffer.from(source, "utf8").subarray(second.startByte, first.endByte).toString("utf8");
  assert.ok(shared.length > 0);
  assert.ok(first.text.endsWith(shared), "the first chunk ends with the shared tail");
  assert.ok(second.text.startsWith(shared), "the second chunk starts with it");
});

test("with no overlap the chunks abut exactly", () => {
  const source = Array.from({ length: 20 }, (_, i) => `Paragraph ${i} ${"body ".repeat(30)}`).join("\n\n");
  const { chunks } = chunkText(source, { targetChars: 400, overlapChars: 0 });
  for (let i = 1; i < chunks.length; i += 1) {
    assert.equal(chunks[i].startByte, chunks[i - 1].endByte, "no gap, no overlap");
  }
});

test("the tail-halving rule splits a 1.5x remainder instead of making a stub", () => {
  // 1800 characters with a 1200-character target is exactly the case the rule
  // exists for: a greedy fill would emit 1200 + a 600 stub.
  const { chunks } = chunkText("x".repeat(1800), { targetChars: 1200, overlapChars: 0 });
  assert.equal(chunks.length, 2);
  const sizes = chunks.map((chunk) => chunk.text.length);
  assert.deepEqual(sizes, [900, 900], "halved, not 1200 + 600");
  assert.ok(Math.max(...sizes) <= 1200);
});

test("the progress guard terminates on a pathologically repetitive source", () => {
  const started = Date.now();
  const source = ("ab ".repeat(6)).repeat(4000);
  const { chunks, stats } = chunkText(source, {
    targetChars: 16,
    overlapChars: 200, // clamped to half the target, but still a wide window
    maxChunks: 400,
  });

  assert.ok(Date.now() - started < 5000, "terminates promptly");
  assert.equal(chunks.length, 400, "the maxChunks cap stops the walk");
  assert.equal(stats.truncated, true);
  for (let i = 0; i < chunks.length; i += 1) {
    assert.ok(chunks[i].text.length > 0, `chunk #${i} is not empty`);
    if (i > 0) assert.ok(chunks[i].startByte > chunks[i - 1].startByte, "every step advances");
  }
});

/* ----------------------------------------------------------------- headings */

test("a chunk carries the heading it sits under, and starting a section carries its own", () => {
  const source = [
    "# Title",
    "",
    "Intro paragraph that is long enough to be its own chunk on a small target. ".repeat(2),
    "",
    "## Install",
    "",
    "Run the installer with the flags below. ".repeat(3),
    "",
    "### Offline install",
    "",
    "Pass --offline and the cache is used. ".repeat(3),
    "",
    "## Usage",
    "",
    "Use the tool daily. ".repeat(3),
  ].join("\n");

  // A small target puts a boundary on every heading line, which is where the two
  // halves of the rule can be told apart.
  const { chunks } = chunkText(source, { targetChars: 24, overlapChars: 0 });
  assert.ok(chunks.length >= 8);
  const lines = source.split("\n");
  const headingOnLine = (line) => {
    const match = /^ {0,3}#{1,6}[ \t]+(.+)$/.exec(lines[line - 1] || "");
    return match ? match[1].trim() : null;
  };

  // Every chunk's heading is the last heading at or before its start line — the
  // enclosing section, whichever chunk happened to open it.
  for (const chunk of chunks) {
    assert.equal(chunk.heading, headingBefore(source, chunk.startLine), `chunk at line ${chunk.startLine}`);
  }

  // A chunk that starts a section carries its own title...
  const ownSection = chunks.filter((chunk) => headingOnLine(chunk.startLine) !== null);
  assert.deepEqual(
    ownSection.map((chunk) => chunk.heading),
    ["Title", "Install", "Offline install"],
    "each heading line opens a chunk that is titled with that heading",
  );
  // ...and a chunk that merely runs into a later heading keeps the enclosing one.
  const inherited = chunks.filter((chunk) => headingOnLine(chunk.startLine) === null);
  assert.ok(inherited.length > 0);
  assert.ok(
    inherited.some((chunk) => chunk.heading === "Install"),
    "the Install body carries Install without starting the section",
  );
  for (const chunk of inherited) {
    assert.equal(chunk.heading, headingBefore(source, chunk.startLine));
  }
});

test("a chunk with no heading above it has a null heading", () => {
  const plain = "Just prose with no markdown structure at all. ".repeat(40);
  const { chunks } = chunkText(plain, { targetChars: 200, overlapChars: 0 });
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.heading === null));
});

/* ------------------------------------------------------------------- bounds */

test("maxChunks truncates and says so", () => {
  const source = "z".repeat(100000);
  const full = chunkText(source, { targetChars: 100, maxChunks: 5000 });
  assert.equal(full.stats.truncated, false, "the whole text fits under the cap");

  const capped = chunkText(source, { targetChars: 100, maxChunks: 3 });
  assert.equal(capped.chunks.length, 3);
  assert.equal(capped.stats.truncated, true, "the cap bit, and stats is honest about it");
  assert.ok(capped.chunks[2].endByte < capped.stats.totalBytes);
});

test("stats report chunks, totalBytes and avgChars", () => {
  const source = "word ".repeat(500);
  const { chunks, stats } = chunkText(source, { targetChars: 300, overlapChars: 0 });
  assert.equal(stats.chunks, chunks.length);
  assert.equal(stats.totalBytes, Buffer.byteLength(source, "utf8"));
  const totalChars = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
  assert.equal(stats.avgChars, Math.round(totalChars / chunks.length));
});

/* ------------------------------------------------------------------ hostile */

test("hostile inputs return a result instead of throwing", () => {
  const cases = [
    ["empty", ""],
    ["one 1 MB line", "y".repeat(1024 * 1024)],
    ["lone fence", "```\ncode that never closes"],
    ["crlf", "para one.\r\n\r\npara two.\r\n".repeat(200)],
    ["bom", "\uFEFF# Bommed\n\n" + "text ".repeat(400)],
    ["control bytes", "\u0000\u0001\u0002 junk \u0007\u001b more ".repeat(50)],
    ["whitespace only", " \n\t\n \r\n".repeat(100)],
  ];

  for (const [label, source] of cases) {
    const { chunks, stats } = chunkText(source);
    assert.equal(stats.totalBytes, Buffer.byteLength(source, "utf8"), `${label}: total bytes`);
    assert.equal(stats.chunks, chunks.length, `${label}: chunk count`);
    for (const chunk of chunks) {
      assert.ok(chunk.text.length > 0, `${label}: no empty chunk`);
      assert.equal(sliceOf(source, chunk), chunk.text, `${label}: offsets round-trip`);
    }
  }

  // Non-strings are not an error either: an object is coerced, null is empty.
  assert.deepEqual(chunkText(null).chunks, []);
  assert.deepEqual(chunkText(undefined).chunks, []);
  assert.equal(chunkText(42).chunks.length, 1);
  assert.deepEqual(chunkText("", { targetChars: 0, overlapChars: -5, maxChunks: 0 }).chunks, []);
  // A lone surrogate cannot be represented in UTF-8; the byte total still matches.
  const lone = "before \uD800 after ".repeat(20);
  assert.equal(chunkText(lone).stats.totalBytes, Buffer.byteLength(lone, "utf8"));
});

test("options are clamped rather than trusted", () => {
  assert.equal(DEFAULTS.targetChars, 1200);
  assert.equal(DEFAULTS.overlapChars, 150);
  assert.equal(DEFAULTS.maxChunks, 400);
  // A tiny target is raised to the floor instead of producing 1-character chunks.
  const { chunks } = chunkText("abcdefghij ".repeat(100), { targetChars: 1 });
  assert.ok(chunks.every((chunk) => chunk.text.length >= 1));
  // An overlap wider than the target can never advance; halving it keeps the walk.
  const wide = chunkText("word ".repeat(400), { targetChars: 100, overlapChars: 10000 });
  assert.ok(wide.chunks.length > 1);
  for (let i = 1; i < wide.chunks.length; i += 1) assert.ok(wide.chunks[i].startByte > wide.chunks[i - 1].startByte);
});

/* -------------------------------------------------------------------- merge */

test("mergeOverlappingStrings trims the longest shared suffix/prefix", () => {
  assert.equal(mergeOverlappingStrings("abcdef", "defghi"), "abcdefghi");
  assert.equal(mergeOverlappingStrings("abc", "xyz"), "abcxyz", "no overlap means plain concatenation");
  assert.equal(mergeOverlappingStrings("aaaa", "aaaa"), "aaaa");
  assert.equal(mergeOverlappingStrings("", "xyz"), "xyz");
  assert.equal(mergeOverlappingStrings("xyz", ""), "xyz");
});

test("merging every overlap restores the source", () => {
  const source = Array.from({ length: 25 }, (_, i) => `paragraph ${i} ${"body ".repeat(20)}`).join("\n\n");
  const { chunks } = chunkText(source, { targetChars: 300, overlapChars: 80 });
  const rejoined = chunks.slice(1).reduce((whole, chunk) => mergeOverlappingStrings(whole, chunk.text), chunks[0].text);
  assert.equal(rejoined, source);
});

test("an oversized fence starting a chunk is preserved in full without gaps", () => {
  const marker = String.fromCharCode(96).repeat(3);
  const fence = [marker + "js", ...Array.from({ length: 60 }, (_, i) => "const line" + i + " = " + i + ";"), marker, ""].join("\n");
  const source = fence + "\nAfter the fence. ".repeat(20);
  for (const overlapChars of [0, 40]) {
    const { chunks, stats } = chunkText(source, { targetChars: 100, overlapChars });
    assert.equal(stats.truncated, false);
    assert.equal(chunks[0].startByte, 0);
    assert.ok(chunks[0].text.includes(fence), "the opening fence, full body and closing fence stay together");
    let covered = 0;
    for (const chunk of chunks) {
      assert.equal(sliceOf(source, chunk), chunk.text);
      assert.ok(chunk.startByte <= covered, "no source bytes are skipped");
      assert.equal(fenceLines(chunk.text) % 2, 0);
      covered = Math.max(covered, chunk.endByte);
    }
    assert.equal(covered, Buffer.byteLength(source));
  }
});

test("an oversized unterminated fence preserves its entire remaining source", () => {
  const marker = String.fromCharCode(96).repeat(3);
  const source = marker + "\n" + "unfinished line\n".repeat(100);
  const { chunks, stats } = chunkText(source, { targetChars: 100, overlapChars: 0 });
  assert.equal(stats.truncated, false);
  assert.equal(chunks.map((chunk) => chunk.text).join(""), source);
  assert.equal(chunks[0].endByte, Buffer.byteLength(source));
});
