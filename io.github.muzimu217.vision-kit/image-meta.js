/**
 * image-meta.js — pure-JS image header parsing (no dependencies, no decoding).
 * Extracts the format and dimensions from the file's header bytes for read_image / image_info.
 * Every function is pure: it takes Uint8Array/number and returns serializable values, so it unit-tests offline.
 *
 * The parsers follow the host's own attachment probes (packages/shared, app.asar @4585672):
 * they bail on a malformed header instead of resynchronizing, they verify the PNG IHDR chunk name
 * and both WebP signatures, and they treat an implausible pixel edge as "unknown" rather than
 * reporting a number no decoder could produce.
 */
"use strict";

/** Widest plausible pixel edge; anything above this is a malformed header, not a real image. */
const MAX_PLAUSIBLE_EDGE = 65535;

/** Sniff the MIME type from the header bytes (magic number only; the caller rejects a null result). */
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

/** Same helper as the host's `ascii(bytes, offset, text)`: compare a literal chunk/marker name. */
function ascii(b, o, text) {
  if (b.length < o + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (b[o + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** PNG: the first chunk MUST be IHDR; width/height are big-endian u32 at offsets 16/20. */
function pngSize(b) {
  if (b.length < 24 || !ascii(b, 12, "IHDR")) return null;
  return { width: u32be(b, 16), height: u32be(b, 20) };
}

/** GIF: logical screen size at offsets 6/8 (little-endian u16). */
function gifSize(b) {
  if (b.length < 10) return null;
  return { width: u16le(b, 6), height: u16le(b, 8) };
}

/**
 * JPEG: walk the marker segments to the first SOFn (probes at most 256KB).
 * A non-0xFF byte where a marker must start means the header is corrupt: bail out, exactly like
 * the host's jpegDimensions — resynchronizing byte-by-byte lets a payload that happens to contain
 * an SOF sequence masquerade as the frame header.
 */
function jpegSize(b) {
  let o = 2;
  const limit = Math.min(b.length, 256 * 1024);
  while (o + 9 < limit) {
    if (b[o] !== 0xff) return null;
    const marker = b[o + 1];
    if (marker === 0xff) { o += 1; continue; } // fill byte
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue; }
    const segLen = u16be(b, o + 2);
    if (segLen < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (o + 9 > b.length) return null;
      return { height: u16be(b, o + 5), width: u16be(b, o + 7) };
    }
    o += 2 + segLen;
  }
  return null;
}

/**
 * WEBP: the three chunk variants — VP8 (lossy), VP8L (lossless) and VP8X (extended).
 * Each variant is checked after its fourcc and its own signature (0x2f for VP8L, the
 * 9d 01 2a start code for VP8), because the dimensions sit behind them.
 */
function webpSize(b) {
  if (b.length < 16) return null;
  if (ascii(b, 12, "VP8X")) {
    // 24-bit canvas size minus 1 (little-endian): width at offset 24, height at offset 27.
    if (b.length < 30) return null;
    return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  }
  if (ascii(b, 12, "VP8L")) {
    // Lossless: 0x2f signature byte at 20, then 14 bits of width-1 and 14 bits of height-1 at 21.
    if (b.length < 25 || b[20] !== 0x2f) return null;
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (ascii(b, 12, "VP8 ")) {
    // Lossy: 3-byte frame tag at 20, the 9d 01 2a start code at 23, then interleaved 14-bit dims.
    if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
  }
  return null;
}

/** A dimension is reported only when it is a plausible pixel edge; otherwise it stays unknown. */
function plausibleEdge(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_PLAUSIBLE_EDGE ? value : null;
}

/**
 * Unified entry point: returns { mimeType, width, height }, or null when unrecognized.
 * A dimension the header did not really contain is null — the caller must never interpolate it.
 */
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
    width: size ? plausibleEdge(size.width) : null,
    height: size ? plausibleEdge(size.height) : null,
  };
}

module.exports = { sniffMime, pngSize, gifSize, jpegSize, webpSize, probeImage, MAX_PLAUSIBLE_EDGE };
