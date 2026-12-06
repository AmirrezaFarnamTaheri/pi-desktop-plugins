"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const imageMeta = require("../image-meta.js");
const plugin = require("../main.js");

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

describe("io.github.muzimu217.vision-kit tools & lifecycle", () => {
  it("registers tools and reads, inspects, and lists workspace images", async () => {
    const prevPi = globalThis.pi;
    const tools = new Map();
    const pngBytes = makePngHeader(128, 96);

    globalThis.pi = {
      agent: {
        registerTool: async (t) => tools.set(t.name, t),
        unregisterTool: async (name) => tools.delete(name),
      },
      workspace: {
        get: async () => ({ path: "/repo" }),
      },
      fs: {
        glob: async (pattern) => (pattern === "**/*.png" ? ["assets/logo.png"] : []),
        stat: async (p) => {
          if (p === "assets/logo.png") return { size: pngBytes.length };
          if (p === "big.png") return { size: 11 * 1024 * 1024 };
          throw new Error("ENOENT");
        },
        readRange: async (p) => {
          if (p === "assets/logo.png") return { bytes: pngBytes };
          throw new Error("ENOENT");
        },
      },
    };

    try {
      await plugin.onLoad();
      assert.deepEqual([...tools.keys()].sort(), ["image_info", "list_images", "read_image"]);

      const readRes = await plugin.executeReadImage({ path: "/repo/assets/logo.png" });
      assert.equal(readRes.length, 2);
      assert.equal(readRes[0].type, "text");
      assert.equal(readRes[1].type, "image");
      assert.equal(readRes[1].mimeType, "image/png");
      assert.equal(readRes[1].data, pngBytes.toString("base64"));

      const infoRes = await plugin.executeImageInfo({ path: "assets/logo.png" });
      assert.match(infoRes.content[0].text, /128x96/);

      const listRes = await plugin.executeListImages({});
      assert.match(listRes.content[0].text, /assets\/logo\.png/);

      await assert.rejects(() => plugin.executeReadImage({ path: "" }), /non-empty `path`/);
      await assert.rejects(() => plugin.executeReadImage({ path: "notes.txt" }), /Unsupported image type/);
      await assert.rejects(() => plugin.executeReadImage({ path: "big.png" }), /Image too large/);
    } finally {
      await plugin.onUnload();
      assert.equal(tools.size, 0);
      globalThis.pi = prevPi;
    }
  });
});
