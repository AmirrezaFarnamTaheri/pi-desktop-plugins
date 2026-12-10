"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const imageMeta = require("../image-meta.js");
const plugin = require("../main.js");

/** The host's MAX_FS_READ_RANGE_BYTES (app.asar @7307338), enforced at @7422657. */
const HOST_MAX_READ_RANGE_BYTES = 8 * 1024 * 1024;
/** The host's MAX_INLINE_IMAGE_BYTES (app.asar @4585672, `const MAX_INLINE_IMAGE_BYTES=1e7`). */
const HOST_MAX_INLINE_IMAGE_BYTES = 1e7;
/** The host's MAX_INLINE_IMAGE_EDGE_PX (same chunk, `const MAX_INLINE_IMAGE_EDGE_PX=8e3`). */
const HOST_MAX_INLINE_IMAGE_EDGE_PX = 8000;

function makePngHeader(width, height, chunkName = "IHDR") {
  const b = Buffer.alloc(24);
  b[0] = 0x89;
  b[1] = 0x50;
  b[2] = 0x4e;
  b[3] = 0x47;
  b[4] = 0x0d;
  b[5] = 0x0a;
  b[6] = 0x1a;
  b[7] = 0x0a;
  b.write(chunkName, 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function makeGifHeader(width, height) {
  const b = Buffer.alloc(10);
  b.write("GIF89a", 0, "ascii");
  b.writeUInt16LE(width, 6);
  b.writeUInt16LE(height, 8);
  return b;
}

function makeJpegHeader(width, height) {
  const b = Buffer.alloc(12);
  b[0] = 0xff;
  b[1] = 0xd8;
  b[2] = 0xff;
  b[3] = 0xc0;
  b.writeUInt16BE(8, 4);
  b[6] = 8;
  b.writeUInt16BE(height, 7);
  b.writeUInt16BE(width, 9);
  return b;
}
/**
 * The audit's craft: SOI, then an APP0 segment whose declared length skips over a byte that is not
 * a marker start, then a payload that happens to contain an SOF0 frame. The host's own
 * jpegDimensions returns nothing for this; a byte-by-byte resync happily parses 480x240 out of the
 * skipped payload.
 */
function makeJpegWithSkippedPayload() {
  const b = Buffer.alloc(44);
  b[0] = 0xff;
  b[1] = 0xd8;
  b[2] = 0xff;
  b[3] = 0xe0; // APP0
  b.writeUInt16BE(18, 4);
  b[22] = 0x00; // not a marker start: the header is corrupt from here on
  b[23] = 0xff;
  b[24] = 0xc0;
  b.writeUInt16BE(8, 25);
  b[27] = 8;
  b.writeUInt16BE(480, 28);
  b.writeUInt16BE(240, 30);
  return b;
}


/** RIFF/WebP container with the given chunk fourcc at offset 12. */
function makeWebpHeader(fourcc, width, height, { vp8lSignature = 0x2f, vp8StartCode = true } = {}) {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(22, 4);
  b.write("WEBP", 8, "ascii");
  b.write(fourcc, 12, "ascii");
  b.writeUInt32LE(10, 16); // chunk length field (not used by the parser)
  if (fourcc === "VP8L") {
    b[20] = vp8lSignature;
    const bits = (width - 1) | ((height - 1) << 14);
    b.writeUInt32LE(bits >>> 0, 21);
  } else if (fourcc === "VP8 ") {
    b[20] = 0x10; // 3-byte frame tag
    b[21] = 0x00;
    b[22] = 0x00;
    b[23] = vp8StartCode ? 0x9d : 0x00;
    b[24] = vp8StartCode ? 0x01 : 0x00;
    b[25] = vp8StartCode ? 0x2a : 0x00;
    b.writeUInt16LE(width, 26);
    b.writeUInt16LE(height, 28);
  } else if (fourcc === "VP8X") {
    b.writeUIntLE(width - 1, 24, 3);
    b.writeUIntLE(height - 1, 27, 3);
  }
  return b;
}

/** A PNG body of `size` bytes whose tail is non-zero so chunk reassembly is actually checked. */
function makeBigPng(size, width, height) {
  const b = Buffer.alloc(size);
  makePngHeader(width, height).copy(b, 0);
  for (let i = 24; i < size; i += 1) b[i] = (i * 31 + 7) & 0xff;
  return b;
}

function makeBmpBytes() {
  const b = Buffer.alloc(64);
  b.write("BM", 0, "ascii");
  return b;
}

/**
 * Install a host facade that mirrors the shipped one: fs.readRange(pathFromRoot, byteOffset, length)
 * returns {bytes,totalSize} and refuses any call longer than MAX_FS_READ_RANGE_BYTES.
 * `globThrows: "all"` (or an array of patterns) makes fs.glob reject, `workspace: null` makes
 * workspace.get() resolve without a path, `failRegisterAt` makes the Nth registerTool call reject.
 */
function installHost({
  files,
  globResults,
  globThrows,
  workspace = "/repo",
  failRegisterAt,
} = {}) {
  const tools = new Map();
  const calls = { readRange: [], glob: [], unregistered: [] };
  const bytesFor = files instanceof Map ? files : new Map(Object.entries(files || {}));
  const globs = globResults instanceof Map ? globResults : new Map(Object.entries(globResults || {}));
  let registerCalls = 0;
  const pi = {
    agent: {
      registerTool: async (t) => {
        registerCalls += 1;
        if (failRegisterAt === registerCalls) throw new Error(`registerTool failed for ${t.name}`);
        tools.set(t.name, t);
      },
      unregisterTool: async (name) => {
        calls.unregistered.push(name);
        tools.delete(name);
      },
    },
    workspace: { get: async () => (workspace === null ? null : { path: workspace }) },
    fs: {
      glob: async (pattern) => {
        calls.glob.push(pattern);
        if (globThrows === "all" || (Array.isArray(globThrows) && globThrows.includes(pattern))) {
          throw new Error("PERMISSION_DENIED: fs.glob refused this workspace");
        }
        const found = globs.get(pattern);
        return found === undefined ? [] : found;
      },
      stat: async (p) => {
        if (bytesFor.has(p)) return { size: bytesFor.get(p).length };
        throw new Error("ENOENT");
      },
      readRange: async (p, offset, length) => {
        calls.readRange.push({ path: p, offset, length });
        if (!bytesFor.has(p)) throw new Error("ENOENT");
        if (
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          !Number.isSafeInteger(length) ||
          length < 0 ||
          length > HOST_MAX_READ_RANGE_BYTES
        ) {
          throw new Error(
            `byte range must be a non-negative offset and a length up to ${HOST_MAX_READ_RANGE_BYTES} bytes`,
          );
        }
        const buffer = bytesFor.get(p);
        const end = Math.min(buffer.length, offset + length);
        return { bytes: buffer.subarray(offset, end), totalSize: buffer.length };
      },
    },
  };
  globalThis.pi = pi;
  return { tools, calls };
}

let previousPi = globalThis.pi;
afterEach(async () => {
  globalThis.pi = previousPi;
});

describe("io.github.muzimu217.vision-kit image-meta", () => {
  it("detects PNG, GIF, and JPEG headers and dimensions", () => {
    assert.deepEqual(imageMeta.probeImage(makePngHeader(320, 240)), {
      mimeType: "image/png",
      width: 320,
      height: 240,
    });
    assert.deepEqual(imageMeta.probeImage(makeGifHeader(64, 32)), {
      mimeType: "image/gif",
      width: 64,
      height: 32,
    });
    assert.deepEqual(imageMeta.probeImage(makeJpegHeader(800, 600)), {
      mimeType: "image/jpeg",
      width: 800,
      height: 600,
    });
    assert.equal(imageMeta.probeImage(Buffer.from("plain text")), null);
  });

  it("refuses PNG dimensions from a chunk that is not IHDR", () => {
    const fake = makePngHeader(16, 16, "XXXX");
    const meta = imageMeta.probeImage(fake);
    assert.equal(meta.mimeType, "image/png");
    assert.equal(meta.width, null, "a chunk named XXXX must not be read as IHDR dimensions");
    assert.equal(meta.height, null);
  });

  it("bails on a non-marker byte in a JPEG instead of resyncing into the payload", () => {
    const craft = makeJpegWithSkippedPayload();
    assert.equal(craft.length, 44);
    const meta = imageMeta.probeImage(craft);
    assert.equal(meta.width, null, "480x240 was parsed from inside a skipped payload");
    assert.equal(meta.height, null);
  });

  it("does not report implausible pixel dimensions", () => {
    const absurd = makePngHeader(0xffffffff, 0xffffffff);
    const meta = imageMeta.probeImage(absurd);
    assert.equal(meta.mimeType, "image/png");
    assert.equal(meta.width, null, "4294967295 is not a plausible image edge");
    assert.equal(meta.height, null);
  });

  it("reads the VP8X, VP8L and VP8 WebP variants", () => {
    assert.deepEqual(imageMeta.probeImage(makeWebpHeader("VP8X", 320, 240)), {
      mimeType: "image/webp",
      width: 320,
      height: 240,
    });

    // A 25-byte VP8L (the minimum the container allows) with the 0x2f signature at offset 20.
    const vp8l = makeWebpHeader("VP8L", 128, 96).subarray(0, 25);
    assert.equal(vp8l.length, 25);
    assert.deepEqual(imageMeta.probeImage(vp8l), {
      mimeType: "image/webp",
      width: 128,
      height: 96,
    });

    assert.deepEqual(imageMeta.probeImage(makeWebpHeader("VP8 ", 128, 96)), {
      mimeType: "image/webp",
      width: 128,
      height: 96,
    });

    const badStartCode = makeWebpHeader("VP8 ", 128, 96, { vp8StartCode: false });
    const badVp8 = imageMeta.probeImage(badStartCode);
    assert.equal(badVp8.mimeType, "image/webp");
    assert.equal(badVp8.width, null, "a VP8 chunk without the 9d 01 2a start code has no dimensions");

    const badSignature = makeWebpHeader("VP8L", 128, 96, { vp8lSignature: 0x00 });
    const badVp8l = imageMeta.probeImage(badSignature);
    assert.equal(badVp8l.width, null, "a VP8L chunk without the 0x2f signature has no dimensions");

    const unknownChunk = imageMeta.probeImage(makeWebpHeader("XXXX", 0, 0));
    assert.equal(unknownChunk.width, null);
    assert.equal(unknownChunk.height, null);
  });
});

describe("io.github.muzimu217.vision-kit host limits", () => {
  it("uses the host's MAX_INLINE_IMAGE_BYTES (1e7), not 10 MiB", () => {
    assert.equal(plugin._internal.MAX_IMAGE_BYTES, HOST_MAX_INLINE_IMAGE_BYTES);
    assert.equal(plugin._internal.MAX_INLINE_IMAGE_EDGE_PX, HOST_MAX_INLINE_IMAGE_EDGE_PX);
  });

  it("accepts a file just under 1e7 bytes and refuses one just over", async () => {
    const under = makeBigPng(HOST_MAX_INLINE_IMAGE_BYTES - 1, 64, 64);
    installHost({ files: { "under.png": under } });
    const res = await plugin.executeReadImage({ action: "read_image", path: "under.png" });
    assert.equal(res.find((block) => block.type === "image").mimeType, "image/png");

    const over = makeBigPng(HOST_MAX_INLINE_IMAGE_BYTES + 1, 64, 64);
    installHost({ files: { "over.png": over } });
    await assert.rejects(
      () => plugin.executeReadImage({ action: "read_image", path: "over.png" }),
      /Image too large: .*limit is 10MB/,
    );
  });

  it("refuses an image whose edge exceeds the host's 8000px inline limit", async () => {
    const huge = makeBigPng(4096, 20000, 1000);
    installHost({ files: { "wide.png": huge } });

    await assert.rejects(
      () => plugin.executeReadImage({ action: "read_image", path: "wide.png" }),
      /20000x1000.*8000/,
    );

    const info = await plugin.executeImageInfo({ action: "info", path: "wide.png" });
    assert.match(info[0].text, /20000x1000/);
    assert.match(info[0].text, /8000/, "image_info must warn that the host will not inline it");
  });

  it("refuses a bare magic-number prefix that no decoder could render", async () => {
    installHost({ files: { "tiny.jpg": Buffer.from([0xff, 0xd8, 0xff]) } });

    await assert.rejects(
      () => plugin.executeReadImage({ action: "read_image", path: "tiny.jpg" }),
      /truncated or not really an image/,
    );
    await assert.rejects(
      () => plugin.executeImageInfo({ action: "info", path: "tiny.jpg" }),
      /truncated or not really an image/,
    );
  });
});

describe("io.github.muzimu217.vision-kit read size handling", () => {
  it("reads an image larger than the host's 8MiB single-call cap completely, in bounded chunks", async () => {
    const bytes = makeBigPng(9 * 1024 * 1024, 64, 64);
    const { calls } = installHost({ files: { "large.png": bytes } });

    const res = await plugin.executeReadImage({ action: "read_image", path: "large.png" });

    assert.ok(Array.isArray(res), "read_image must return a bare block array");
    const image = res.find((block) => block.type === "image");
    assert.ok(image, "read_image must return an image block");
    assert.equal(image.mimeType, "image/png");
    assert.equal(image.data, bytes.toString("base64"), "the image bytes must be byte-exact");

    assert.ok(calls.readRange.length >= 2, "a >8MiB image needs more than one readRange call");
    for (const call of calls.readRange) {
      assert.ok(
        call.length <= HOST_MAX_READ_RANGE_BYTES,
        `readRange length ${call.length} exceeds the host cap`,
      );
    }
    const reassembled = Buffer.concat(
      calls.readRange.map((call) => bytes.subarray(call.offset, call.offset + call.length)),
    );
    assert.equal(reassembled.length, bytes.length, "chunk offsets must cover the whole file");
    assert.equal(reassembled.equals(bytes), true, "chunk offsets must not overlap or skip bytes");
  });

  it("encodes base64 slice by slice instead of concatenating a second copy of the file", async () => {
    const size = HOST_MAX_INLINE_IMAGE_BYTES - 1;
    const bytes = makeBigPng(size, 64, 64);
    const { calls } = installHost({ files: { "big.png": bytes } });

    const res = await plugin.executeReadImage({ action: "read_image", path: "big.png" });
    const image = res.find((block) => block.type === "image");
    assert.equal(image.data, bytes.toString("base64"));
    assert.ok(
      calls.readRange.length <= 3,
      `a ${size}-byte image should need the probe plus two reads, got ${calls.readRange.length}`,
    );
  });
});

describe("io.github.muzimu217.vision-kit MIME sniffing", () => {
  it("labels a mislabelled file by its magic bytes, agreeing with image_info", async () => {
    const jpegBytes = Buffer.concat([makeJpegHeader(320, 200), Buffer.alloc(64)]);
    installHost({ files: { "mislabelled.png": jpegBytes } });

    const readRes = await plugin.executeReadImage({ action: "read_image", path: "mislabelled.png" });
    const image = readRes.find((block) => block.type === "image");
    assert.equal(image.mimeType, "image/jpeg", "a JPEG named .png must be attached as image/jpeg");
    assert.equal(image.data, jpegBytes.toString("base64"));

    const infoRes = await plugin.executeImageInfo({ action: "info", path: "mislabelled.png" });
    assert.match(infoRes[0].text, /image\/jpeg/);
    assert.match(infoRes[0].text, /320x200/);
  });

  it("refuses a file whose magic bytes are not an image", async () => {
    installHost({ files: { "fake.png": Buffer.from("this is not an image at all") } });

    await assert.rejects(
      () => plugin.executeReadImage({ action: "read_image", path: "fake.png" }),
      /magic bytes are not png, jpeg, webp or gif/,
    );
  });

  it("image_info refuses the same files read_image refuses, instead of naming the extension", async () => {
    installHost({ files: { "fake.png": makeBmpBytes() } });

    await assert.rejects(
      () => plugin.executeImageInfo({ action: "info", path: "fake.png" }),
      /magic bytes are not png, jpeg, webp or gif/,
    );
  });

  it("image_info says 'unknown dimensions' instead of interpolating a null height", async () => {
    const flat = Buffer.concat([makePngHeader(256, 0), Buffer.alloc(176)]);
    installHost({ files: { "flat.png": flat } });

    const info = await plugin.executeImageInfo({ action: "info", path: "flat.png" });
    assert.doesNotMatch(info[0].text, /256xnull/);
    assert.match(info[0].text, /unknown dimensions/);
  });
});
describe("io.github.muzimu217.vision-kit paths", () => {
  it("strips an upper-case workspace prefix on Windows instead of echoing the absolute path", { skip: process.platform !== "win32" && "case folding only applies on Windows" }, async () => {
    installHost({ files: { "assets/logo.png": makePngHeader(128, 96) }, workspace: "/repo" });

    const res = await plugin.executeImageInfo({ action: "info", path: "/REPO/assets/logo.png" });

    assert.match(res[0].text, /^assets\/logo\.png: image\/png/);
    assert.doesNotMatch(res[0].text, /\/REPO\//, "the absolute sandbox path must not reach the model");
  });

  it("reports the host's glob error when every glob fails, and keeps listing when one fails", async () => {
    installHost({ files: {}, globThrows: "all" });
    await assert.rejects(
      () => plugin.executeListImages({ action: "list" }),
      /PERMISSION_DENIED/,
      "total glob failure must not look like an empty workspace",
    );

    installHost({
      files: { "a/keep.png": makePngHeader(8, 8) },
      globResults: { "**/*.png": ["a/keep.png"] },
      globThrows: ["**/*.jpg"],
    });
    const res = await plugin.executeListImages({ action: "list" });
    assert.match(res[0].text, /a\/keep\.png/);
  });
});

describe("io.github.muzimu217.vision-kit result shape", () => {
  it("returns the same bare block array from all three tools", async () => {
    const pngBytes = Buffer.concat([makePngHeader(128, 96), Buffer.alloc(128)]);
    installHost({
      files: { "assets/logo.png": pngBytes },
      globResults: { "**/*.png": ["assets/logo.png"] },
    });

    const results = {
      read_image: await plugin.executeReadImage({ action: "read_image", path: "assets/logo.png" }),
      image_info: await plugin.executeImageInfo({ action: "info", path: "assets/logo.png" }),
      list_images: await plugin.executeListImages({ action: "list" }),
    };

    for (const [name, result] of Object.entries(results)) {
      assert.ok(Array.isArray(result), `${name} must return a bare block array, got ${typeof result}`);
      assert.ok(result.length > 0, `${name} must return at least one block`);
      assert.equal(result[0].type, "text", `${name} must start with a text block`);
      assert.equal(typeof result[0].text, "string");
      assert.equal(result[0].content, undefined, `${name} must not wrap the blocks in {content:[...]}`);
    }
  });

  it("returns a bare block array for the empty list_images result too", async () => {
    installHost({ files: {} });
    const res = await plugin.executeListImages({ action: "list" });
    assert.ok(Array.isArray(res));
    assert.equal(res[0].type, "text");
    assert.match(res[0].text, /No image files found/);
  });
});

describe("io.github.muzimu217.vision-kit documentation matches the host", () => {
  const GRANT_CLAIM =
    /(one-time user grant|per-path user grant|per-call host grants?|requires? an explicit user (grant|authorization)|explicit user grant per path)/i;

  it("does not claim an out-of-workspace consent flow that fs.read does not have", async () => {
    const { tools } = installHost({ files: {} });
    await plugin.onLoad();
    try {
      for (const name of ["read_image", "image_info", "list_images"]) {
        const description = tools.get(name).description;
        assert.doesNotMatch(description, GRANT_CLAIM, `${name} description still promises a grant`);
      }
    } finally {
      await plugin.onUnload();
    }

    for (const file of ["README.md", "manifest.json"]) {
      const text = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
      assert.doesNotMatch(text, GRANT_CLAIM, `${file} still promises a grant for paths outside the workspace`);
    }
  });

  it("tells the model that out-of-workspace paths are refused, and the error says so", async () => {
    const { tools } = installHost({ files: {} });
    await plugin.onLoad();
    try {
      assert.match(tools.get("read_image").description, /only files inside the open workspace are readable/i);
    } finally {
      await plugin.onUnload();
    }

    installHost({ files: {} });
    await assert.rejects(
      () => plugin.executeReadImage({ action: "read_image", path: "../../outside/secret.png" }),
      /only files inside the open workspace are readable/i,
    );
  });
});

describe("io.github.muzimu217.vision-kit argument validation", () => {
  it("rejects a non-string, absolute or escaping list_images dir", async () => {
    const { calls } = installHost({ files: {} });

    await assert.rejects(() => plugin.executeListImages({ action: "list", dir: 7 }), /must be a string/);
    await assert.rejects(
      () => plugin.executeListImages({ action: "list", dir: "../outside" }),
      /must stay inside the workspace/,
    );
    await assert.rejects(
      () => plugin.executeListImages({ action: "list", dir: "C:\\repo\\photos" }),
      /must be workspace-relative, not absolute/,
    );
    assert.deepEqual(calls.glob, [], "an invalid dir must not reach the host at all");
  });

  it("normalizes a './'-prefixed dir instead of building an unmatchable pattern", async () => {
    const { calls } = installHost({ files: {} });

    const res = await plugin.executeListImages({ action: "list", dir: "./photos/" });

    assert.ok(calls.glob.includes("photos/**/*.png"), `got patterns ${JSON.stringify(calls.glob)}`);
    assert.match(res[0].text, /No image files found under "photos"/);
  });

  it("rejects an action the handler does not implement", async () => {
    const pngBytes = makePngHeader(128, 96);
    installHost({ files: { "assets/logo.png": pngBytes } });

    await assert.rejects(
      () => plugin.executeReadImage({ action: "info", path: "assets/logo.png" }),
      /read_image: unsupported action "info"/,
    );
    await assert.rejects(
      () => plugin.executeImageInfo({ action: "read_image", path: "assets/logo.png" }),
      /image_info: unsupported action "read_image"/,
    );
    await assert.rejects(
      () => plugin.executeListImages({ action: "read_image" }),
      /list_images: unsupported action "read_image"/,
    );
    await assert.rejects(() => plugin.executeReadImage({ path: "assets/logo.png" }), /unsupported action/);
  });
});

describe("io.github.muzimu217.vision-kit tools & lifecycle", () => {
  it("registers tools and reads, inspects, and lists workspace images", async () => {
    const pngBytes = Buffer.concat([makePngHeader(128, 96), Buffer.alloc(128)]);
    const { tools } = installHost({
      files: { "assets/logo.png": pngBytes, "big.png": Buffer.alloc(11 * 1024 * 1024) },
      globResults: { "**/*.png": ["assets/logo.png"] },
    });

    try {
      await plugin.onLoad();
      assert.deepEqual([...tools.keys()].sort(), ["image_info", "list_images", "read_image"]);

      const readRes = await plugin.executeReadImage({ action: "read_image", path: "/repo/assets/logo.png" });
      assert.equal(readRes.length, 2);
      assert.equal(readRes[0].type, "text");
      assert.equal(readRes[1].type, "image");
      assert.equal(readRes[1].mimeType, "image/png");
      assert.equal(readRes[1].data, pngBytes.toString("base64"));

      const infoRes = await plugin.executeImageInfo({ action: "info", path: "assets/logo.png" });
      assert.match(infoRes[0].text, /128x96/);

      const listRes = await plugin.executeListImages({ action: "list" });
      assert.match(listRes[0].text, /assets\/logo\.png/);

      await assert.rejects(
        () => plugin.executeReadImage({ action: "read_image", path: "" }),
        /non-empty `path`/,
      );
      await assert.rejects(
        () => plugin.executeReadImage({ action: "read_image", path: "notes.txt" }),
        /Unsupported image type/,
      );
      await assert.rejects(
        () => plugin.executeReadImage({ action: "read_image", path: "big.png" }),
        /Image too large/,
      );
    } finally {
      await plugin.onUnload();
      assert.equal(tools.size, 0);
    }
  });

  it("unregisters the tools it already registered when onLoad fails part-way", async () => {
    const { tools, calls } = installHost({ files: {}, failRegisterAt: 2 });

    await assert.rejects(() => plugin.onLoad(), /registerTool failed for image_info/);
    assert.equal(tools.size, 0, "the first tool must not stay registered after a failed load");
    assert.deepEqual(calls.unregistered, ["read_image"]);
  });
});

describe("io.github.muzimu217.vision-kit manifest and code agree", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
  const declared = new Map((manifest.contributes?.agentTools || []).map((tool) => [tool.name, tool]));

  it("declares each tool once, with the same description, risk, schema and planSafeActions", () => {
    const { READ_IMAGE_TOOL, IMAGE_INFO_TOOL, LIST_IMAGES_TOOL } = plugin._internal;
    for (const tool of [READ_IMAGE_TOOL, IMAGE_INFO_TOOL, LIST_IMAGES_TOOL]) {
      const entry = declared.get(tool.name);
      assert.ok(entry, `${tool.name} is missing from manifest.json`);
      assert.equal(entry.description, tool.description, `${tool.name} description differs from main.js`);
      assert.equal(entry.risk, tool.risk, `${tool.name} risk differs from main.js`);
      assert.deepEqual(entry.schema, tool.schema, `${tool.name} schema differs from main.js`);
      assert.deepEqual(entry.planSafeActions, tool.planSafeActions, `${tool.name} planSafeActions differ`);
    }
  });
});
