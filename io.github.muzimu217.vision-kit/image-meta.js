/**
 * image-meta.js — pure-JS image header parsing (no dependencies, no decoding).
 * Extracts the format and dimensions from the file's header bytes for image_info / list_images.
 * Every function is pure: it takes Uint8Array/number and returns serializable values, so it unit-tests offline.
 */
"use strict";

/** Sniff the MIME type from the header bytes (magic number first; the caller handles the extension fallback). */
function sniffMime(bytes) {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

function u16be(b, o) { return (b[o] << 8) | b[o + 1]; }
function u16le(b, o) { return b[o] | (b[o + 1] << 8); }
function u24le(b, o) { return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16); }
function u32be(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }

/** PNG: IHDR width/height at fixed offsets 16/20 (big-endian u32). */
function pngSize(b) {
  if (b.length < 24) return null;
  return { width: u32be(b, 16), height: u32be(b, 20) };
}

/** GIF: logical screen size at offsets 6/8 (little-endian u16). */
function gifSize(b) {
  if (b.length < 10) return null;
  return { width: u16le(b, 6), height: u16le(b, 8) };
}

/** JPEG: scan the SOF0/SOF1/SOF2 segment for width/height (probes at most 256KB). */
function jpegSize(b) {
  let o = 2;
  const limit = Math.min(b.length, 256 * 1024);
  while (o + 9 < limit) {
    if (b[o] !== 0xff) { o += 1; continue; }
    const marker = b[o + 1];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { o += 2; continue; }
    const segLen = u16be(b, o + 2);
    if (segLen < 2) return null;
    if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (o + 9 > b.length) return null;
      return { height: u16be(b, o + 5), width: u16be(b, o + 7) };
    }
    o += 2 + segLen;
  }
  return null;
}

/** WEBP: the three chunk variants VP8 (lossy), VP8L (lossless) and VP8X (extended). */
function webpSize(b) {
  if (b.length < 30) return null;
  const fourcc = String.fromCharCode(b[12], b[13], b[14], b[15]);
  if (fourcc === "VP8 ") {
    // After the 6-byte frame tag and the 3-byte start code, 4 bytes hold width and height as 14-bit little-endian interleaved values.
    if (b.length < 30) return null;
    const w = u16le(b, 26) & 0x3fff;
    const h = u16le(b, 28) & 0x3fff;
    return { width: w, height: h };
  }
  if (fourcc === "VP8X") {
    // 24-bit canvas size minus 1 (little-endian): width at offset 24, height at offset 27.
    return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  }
  if (fourcc === "VP8L") {
    // Bitstream: 14 bits of width-1 then 14 bits of height-1 starting at offset 21.
    const o = 21;
    if (b.length < o + 4) return null;
    const bits = b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

/** Unified entry point: returns { mimeType, width, height }, or null when unrecognized. */
function probeImage(bytes) {
  const mimeType = sniffMime(bytes);
  if (!mimeType) return null;
  let size = null;
  if (mimeType === "image/png") size = pngSize(bytes);
  else if (mimeType === "image/gif") size = gifSize(bytes);
  else if (mimeType === "image/jpeg") size = jpegSize(bytes);
  else if (mimeType === "image/webp") size = webpSize(bytes);
  return {
    mimeType,
    width: size && size.width > 0 ? size.width : null,
    height: size && size.height > 0 ? size.height : null,
  };
}

module.exports = { sniffMime, pngSize, gifSize, jpegSize, webpSize, probeImage };
