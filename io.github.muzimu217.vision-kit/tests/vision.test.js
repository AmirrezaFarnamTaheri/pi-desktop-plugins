"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const imageMeta = require("../image-meta.js");
const plugin = require("../main.js");

/** The host's MAX_FS_READ_RANGE_BYTES (app.asar @7307338), enforced at @7422657. */
const HOST_MAX_READ_RANGE_BYTES = 8 * 1024 * 1024;

function makePngHeader(width, height) {
  const b = Buffer.alloc(24);
  b[0] = 0x89;
  b[1] = 0x50;
  b[2] = 0x4e;
  b[3] = 0x47;
  b[4] = 0x0d;
  b[5] = 0x0a;
  b[6] = 0x1a;
  b[7] = 0x0a;
  b.write("IHDR", 12, "ascii");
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

/** A PNG body of `size` bytes whose tail is non-zero so chunk reassembly is actually checked. */
function makeBigPng(size, width, height) {
  const b = Buffer.alloc(size);
  makePngHeader(width, height).copy(b, 0);
  for (let i = 24; i < size; i += 1) b[i] = (i * 31 + 7) & 0xff;
  return b;
}

/**
 * Install a host facade that mirrors the shipped one: fs.readRange(pathFromRoot, byteOffset, length)
 * returns {bytes,totalSize} and refuses any call longer than MAX_FS_READ_RANGE_BYTES.
 */
function installHost({ files, globResults }) {
  const tools = new Map();
  const calls = { readRange: [], glob: [] };
  const bytesFor = files instanceof Map ? files : new Map(Object.entries(files));
  const globs = globResults instanceof Map ? globResults : new Map(Object.entries(globResults || {}));
  const pi = {
    agent: {
      registerTool: async (t) => tools.set(t.name, t),
      unregisterTool: async (name) => tools.delete(name),
    },
    workspace: { get: async () => ({ path: "/repo" }) },
    fs: {
      glob: async (pattern) => {
        calls.glob.push(pattern);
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

  it("still refuses an image above the 10MB inline-attachment limit, naming the limit", async () => {
    const bytes = makeBigPng(11 * 1024 * 1024, 64, 64);
    installHost({ files: { "huge.png": bytes } });

    await assert.rejects(
      () => plugin.executeReadImage({ action: "read_image", path: "huge.png" }),
      /Image too large: .*limit is 10MB/,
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
});

describe("io.github.muzimu217.vision-kit result shape", () => {
  it("returns the same bare block array from all three tools", async () => {
    const pngBytes = makePngHeader(128, 96);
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
    const pngBytes = makePngHeader(128, 96);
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
});
