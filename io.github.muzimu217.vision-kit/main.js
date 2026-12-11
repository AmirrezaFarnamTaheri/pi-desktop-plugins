/**
 * Vision Kit (io.github.muzimu217.vision-kit) — lets an agent actually "see" local images.
 *
 * Three tools, ONE inspection path (inspectImage): read_image, image_info and list_images all go
 * through the same magic-byte probe and the same two host attachment limits, so a file that
 * image_info describes is exactly a file read_image will attach — and a file read_image refuses
 * is a file image_info refuses too.
 *
 *   - READ: pi.fs.readRange only, in slices of at most 8MiB, because the host refuses a single
 *     call longer than MAX_FS_READ_RANGE_BYTES = 8MiB; the first 256KiB slice doubles as the
 *     header probe. The base64 is produced slice by slice and the slices are joined, so the whole
 *     file is never held twice.
 *   - FORMAT: the MIME type comes only from the file's magic bytes (image-meta.probeImage); the
 *     extension is a cheap first gate and is never reported. Unrecognized magic bytes are refused.
 *   - LIMITS: both host attachment limits are enforced. MAX_INLINE_IMAGE_BYTES (1e7 bytes, not
 *     10MiB) is the file-size gate, and MAX_INLINE_IMAGE_EDGE_PX (8000px) is checked whenever the
 *     header yields real dimensions — the host will not inline a bigger image.
 *   - RETURN: a bare block array ([{type:"text"},{type:"image", mimeType, data(base64)}]), which is
 *     the engine's tool-result content contract (see buildToolResult); text holds only a short
 *     summary, and base64 never enters any text field, so the model context stays clean
 *
 * Permission surface: fs.read (scope=workspace, image extensions) + agent.tool.register.
 * Declares no net.domains (zero network egress), no write or delete, no panel, and never
 * executes image content.
 */
"use strict";

const imageMeta = require("./image-meta.js");

const SUPPORTED_EXTENSIONS = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

/** The host's MAX_INLINE_IMAGE_BYTES (`const MAX_INLINE_IMAGE_BYTES=1e7`, app.asar @4585672). */
const MAX_IMAGE_BYTES = 10_000_000;

/** The host's MAX_INLINE_IMAGE_EDGE_PX (`const MAX_INLINE_IMAGE_EDGE_PX=8e3`, same chunk). */
const MAX_INLINE_IMAGE_EDGE_PX = 8000;

/** The host rejects any fs.readRange call longer than this (MAX_FS_READ_RANGE_BYTES, 8MiB). */
const MAX_READ_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * Read slice size. Slices are cut to a multiple of 3 bytes so that each slice encodes to standalone
 * base64: joining those encodings is identical to encoding the whole file, which is what lets the
 * reader skip the extra whole-file copy.
 */
const READ_CHUNK_BYTES = MAX_READ_CHUNK_BYTES - (MAX_READ_CHUNK_BYTES % 3);

/** Header probe size: enough for PNG/JPEG/WEBP/GIF magic bytes and dimensions, same as image_info. */
const PROBE_BYTES = 256 * 1024;

/** A real png/jpeg/webp/gif file is far bigger than this; a bare magic-number prefix is not an image. */
const MIN_IMAGE_BYTES = 128;

const TOOL_DESCRIPTION =
  "Read ONE local image file and attach it to the conversation as a multimodal image block, so a " +
  "vision-capable model can actually see it (the built-in Read tool is text-only and cannot do " +
  "this). Use it whenever the user references a screenshot, mockup, diagram, photo or any image " +
  "file by path and wants the agent to look at it. Supports png, jpg, jpeg, webp and gif up to " +
  "10MB and at most 8000 pixels per edge (the host refuses to inline anything larger). Only files " +
  "inside the open workspace are readable; paths outside it are refused, so do not retry them. " +
  "Returns a short text summary plus the attached image — never echo base64 image data into your " +
  "reply.";

const INFO_DESCRIPTION =
  "Inspect ONE local image's metadata WITHOUT loading it into the conversation: format (by magic " +
  "bytes), pixel dimensions and file size. Use it to check an image before reading it visually " +
  "(read_image), or to answer size/dimension questions cheaply. Same path rules, same magic-byte " +
  "check and same size/pixel limits as read_image: a file read_image refuses is refused here too, " +
  "and the extension is never reported as the format. Only files inside the open workspace are " +
  "readable.";

const LIST_DESCRIPTION =
  "List image files in the open workspace (png/jpg/jpeg/webp/gif) with sizes, so the agent can " +
  "discover which images exist before reading any. Optionally scope to a workspace-relative " +
  "directory. Read-only, results capped at 200 entries. Reports a host failure instead of " +
  "pretending the workspace is empty.";

/**
 * The engine's tool-result content contract is a bare array of blocks: the desktop forwards
 * execute's return value verbatim (payload.content = result) and the engine's provider adapters
 * iterate it as the tool-result message content (`msg.content.some(c => c.type === "image")`,
 * then `{inlineData:{mimeType, data}}`). Wrapping the blocks in `{content: [...]}` would break
 * that, so every tool returns this shape — read_image adds the image block.
 */
function textResult(text) {
  return [{ type: "text", text }];
}

/**
 * Each schema requires `action`, and each handler implements exactly one action. A mismatched
 * value (e.g. action:"info" sent to read_image) must be refused instead of silently running the
 * tool as if the model had asked for something else.
 */
function assertAction(args, expected, toolName) {
  const action = args ? args.action : undefined;
  if (action === expected) return;
  throw new Error(
    `${toolName}: unsupported action ${JSON.stringify(action === undefined ? null : action)} — ` +
      `expected "${expected}".`,
  );
}

/** Validate extension and size together; throws an error with guidance. */
function assertReadableImage(filePath, sizeBytes) {
  const mimeType = extensionToMime(filePath);
  if (!mimeType) {
    throw new Error(
      `Unsupported image type: ${String(filePath)} — read_image supports ` +
        Object.keys(SUPPORTED_EXTENSIONS).join(", ") +
        " only.",
    );
  }
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new Error(`File is empty or unreadable: ${filePath}`);
  }
  if (sizeBytes > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image too large: ${filePath} is ${(sizeBytes / 1e6).toFixed(1)}MB, ` +
        `limit is ${MAX_IMAGE_BYTES / 1e6}MB. Compress or resize it first.`,
    );
  }
  return mimeType;
}

/**
 * The single inspection path shared by read_image and image_info.
 * Returns the probed header plus everything the tools need; throws with a specific reason when the
 * file cannot be attached, so both tools agree byte for byte about what is a readable image.
 */
async function inspectImage(pi, candidate) {
  const stat = await pi.fs.stat(candidate);
  const size = stat ? stat.size : NaN;
  assertReadableImage(candidate, size);

  const probeLength = Math.max(1, Math.min(size, PROBE_BYTES));
  const probe = toBytes(await pi.fs.readRange(candidate, 0, probeLength));
  if (probe.length === 0) throw new Error(`File is empty or unreadable: ${candidate}`);

  const meta = imageMeta.probeImage(probe);
  if (!meta) {
    throw new Error(
      `Not a supported image: ${candidate} — its magic bytes are not png, jpeg, webp or gif ` +
        "(the extension is a hint, never the format).",
    );
  }
  const hasDimensions = meta.width !== null && meta.height !== null;
  if (!hasDimensions && size < MIN_IMAGE_BYTES) {
    throw new Error(
      `Not a readable image: ${candidate} is only ${size} bytes — a real ${meta.mimeType} file ` +
        "is larger, so this is truncated or not really an image.",
    );
  }

  return {
    path: candidate,
    probe,
    size,
    mimeType: meta.mimeType,
    width: hasDimensions ? meta.width : null,
    height: hasDimensions ? meta.height : null,
  };
}

/** The dimensions of a real header, or the explicit "unknown" wording — never "256xnull". */
function dimensionsText(info) {
  return info.width !== null && info.height !== null ? `${info.width}x${info.height}` : "unknown dimensions";
}

/** The host will not inline an image this large, so read_image must not pretend it can. */
function exceedsInlineEdge(info) {
  return (
    (info.width !== null && info.width > MAX_INLINE_IMAGE_EDGE_PX) ||
    (info.height !== null && info.height > MAX_INLINE_IMAGE_EDGE_PX)
  );
}

/** image_info: sniff format, dimensions and size from the header — no decoding, no base64. */
async function executeImageInfo(args /* , ctx */) {
  assertAction(args, "info", "image_info");
  const pi = globalThis.pi;
  if (!pi || !pi.fs) throw new Error("vision-kit: host fs API unavailable");
  const rawPath = args && typeof args.path === "string" ? args.path.trim() : "";
  if (!rawPath) throw new Error("image_info requires a non-empty `path` argument.");
  if (!extensionToMime(rawPath)) {
    throw new Error(
      `Unsupported image type: ${rawPath} — image_info supports ` +
        Object.keys(SUPPORTED_EXTENSIONS).join(", ") + " only.",
    );
  }
  const candidates = pathCandidates(rawPath, await workspacePath(pi));
  let lastError = null;
  for (const candidate of candidates) {
    try {
      const info = await inspectImage(pi, candidate);
      const edgeWarning = exceedsInlineEdge(info)
        ? ` Its ${dimensionsText(info)} size exceeds the host's ${MAX_INLINE_IMAGE_EDGE_PX}px` +
          " per-edge inline limit, so read_image will refuse to attach it — resize it first."
        : "";
      return textResult(
        `${info.path}: ${info.mimeType}, ${dimensionsText(info)}, ${humanSize(info.size)} ` +
          `(${info.size} bytes).${edgeWarning} ` +
          "Metadata only — call read_image to attach the visual content.",
      );
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    (
      `image_info could not read ${rawPath}.` +
      (lastError ? ` Last error: ${lastError.message}.` : "")
    ).trim()
  );
}

/** list_images: glob the workspace for images by extension, merge, dedupe, sort, cap the count and add sizes. */
async function executeListImages(args /* , ctx */) {
  assertAction(args, "list", "list_images");
  const pi = globalThis.pi;
  if (!pi || !pi.fs || !pi.fs.glob) throw new Error("vision-kit: host fs API unavailable");
  const dir = normalizeDir(args ? args.dir : undefined);
  const LIMIT = 200;
  const patterns = Object.keys(SUPPORTED_EXTENSIONS).map((ext) =>
    dir ? `${dir}/**/*.${ext}` : `**/*.${ext}`,
  );
  const all = new Set();
  const failures = [];
  for (const pattern of patterns) {
    try {
      const found = await pi.fs.glob(pattern);
      for (const p of Array.isArray(found) ? found : []) all.add(String(p));
    } catch (e) {
      failures.push(e);
    }
  }
  // Every pattern failing is a host problem (no workspace open, permission refused, fs.glob
  // unavailable), not an empty workspace: reporting "no images" here hides the real cause.
  if (failures.length === patterns.length) {
    const first = failures[0];
    throw new Error(
      `list_images could not search the workspace: ${(first && first.message) || String(first)}. ` +
        "This is a host-side failure (no workspace open, or the workspace is not readable), not an " +
        "empty workspace — fix that before listing images.",
    );
  }
  const paths = [...all].sort().slice(0, LIMIT);
  if (paths.length === 0) {
    const scope = dir ? ` under "${dir}"` : "";
    const partial =
      failures.length > 0
        ? ` ${failures.length} of ${patterns.length} searches failed ` +
          `(${(failures[0] && failures[0].message) || "unknown error"}), so this list may be incomplete.`
        : "";
    return textResult(
      `No image files found${scope} in the workspace (searched png/jpg/jpeg/webp/gif).${partial}`,
    );
  }
  const lines = [];
  for (const p of paths) {
    let sizeNote = "";
    try {
      const stat = await pi.fs.stat(p);
      if (stat && Number.isFinite(stat.size)) sizeNote = ` ${humanSize(stat.size)}`;
    } catch (e) { /* a failed stat just omits the size */ }
    lines.push(`- ${p}${sizeNote}`);
  }
  const truncated = all.size > LIMIT ? `\n(+${all.size - LIMIT} more not shown)` : "";
  return textResult(
    `${paths.length} image file(s) in the workspace:\n${lines.join("\n")}${truncated}`,
  );
}

function extensionToMime(filePath) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(filePath || ""));
  if (!m) return null;
  return SUPPORTED_EXTENSIONS[m[1].toLowerCase()] || null;
}

/** The open workspace path, or null when there is no workspace context. */
async function workspacePath(pi) {
  try {
    const ws = await pi.workspace.get();
    return ws && ws.path ? ws.path : null;
  } catch (e) {
    return null;
  }
}

/**
 * list_images `dir`: optional, and must stay root-relative. The host's fs.glob patterns are
 * resolved against the plugin root, so an absolute path or a ".." segment can never match —
 * rejecting them gives the model an error instead of an empty listing. A leading "./" is
 * normalized away for the same reason.
 */
function normalizeDir(rawDir) {
  if (rawDir === undefined || rawDir === null) return "";
  if (typeof rawDir !== "string") {
    throw new Error(
      `list_images \`dir\` must be a string (a workspace-relative directory); got ${typeof rawDir}.`,
    );
  }
  const given = rawDir.trim().replace(/\\/g, "/");
  if (!given) return "";
  if (/^[A-Za-z]:/.test(given) || given.startsWith("/")) {
    throw new Error(`list_images \`dir\` must be workspace-relative, not absolute: ${rawDir}`);
  }
  if (given.split("/").includes("..")) {
    throw new Error(`list_images \`dir\` must stay inside the workspace: ${rawDir}`);
  }
  return given
    .split("/")
    .filter((segment) => segment && segment !== ".")
    .join("/");
}

/** Windows paths are case-insensitive, so a prefix test that is not would miss the workspace root. */
function startsWithPath(value, prefix) {
  return process.platform === "win32"
    ? value.toLowerCase().startsWith(prefix.toLowerCase())
    : value.startsWith(prefix);
}

/**
 * fs path candidates tried in order (the earlier ones disturb the user least):
 *   1. An absolute path inside the workspace → try the workspace-relative path first, so the
 *      absolute sandbox path never reaches the model context
 *   2. The path exactly as the model gave it (a workspace-relative form hits directly; anything
 *      outside the plugin's root is refused by the host — there is no grant fallback)
 */
function pathCandidates(rawPath, workspacePathValue) {
  const given = String(rawPath || "").trim();
  if (!given) return [];
  const normalized = given.replace(/\\/g, "/");
  const ws = workspacePathValue ? String(workspacePathValue).replace(/\/+$/, "") : "";
  const candidates = [];
  if (ws && startsWithPath(normalized, ws + "/")) {
    const rel = normalized.slice(ws.length + 1);
    if (rel) candidates.push(rel);
  }
  if (candidates[0] !== given) candidates.push(given);
  return candidates;
}

function humanSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0KB";
  return bytes >= 1048576
    ? (bytes / 1048576).toFixed(1) + "MB"
    : Math.max(1, Math.round(bytes / 1024)) + "KB";
}

/** readRange returns {bytes,totalSize} on the host; tolerate a bare byte array from a shim. */
function toBytes(range) {
  const value = range && range.bytes !== undefined ? range.bytes : range;
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value);
  throw new Error("host fs.readRange did not return image bytes.");
}

/**
 * The whole file as base64, produced slice by slice: each slice is encoded on its own and the
 * pieces are joined, so no second copy of the file (and no single 4/3-of-the-file string) is ever
 * materialized. Only the ≤2 bytes needed to keep the base64 group alignment are carried over.
 */
async function readImageBase64(pi, info) {
  const parts = [];
  let carry = new Uint8Array(0);
  const emit = (chunk) => {
    let buffer = chunk;
    if (carry.length) {
      buffer = new Uint8Array(carry.length + chunk.length);
      buffer.set(carry, 0);
      buffer.set(chunk, carry.length);
      carry = new Uint8Array(0);
    }
    const usable = buffer.length - (buffer.length % 3);
    if (usable > 0) parts.push(toBase64(buffer.subarray(0, usable)));
    if (usable < buffer.length) carry = buffer.slice(usable);
  };

  emit(info.probe);
  let offset = info.probe.length;
  while (offset < info.size) {
    const length = Math.min(READ_CHUNK_BYTES, info.size - offset);
    const chunk = toBytes(await pi.fs.readRange(info.path, offset, length));
    if (chunk.length === 0) {
      throw new Error(`Reading ${info.path} stopped at byte ${offset} of ${info.size}.`);
    }
    emit(chunk);
    offset += chunk.length;
  }
  if (carry.length) parts.push(toBase64(carry));
  return parts.join("");
}

function toBase64(bytes) {
  if (typeof Buffer !== "undefined" && Buffer.from) {
    return Buffer.from(bytes).toString("base64");
  }
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function buildToolResult({ path, mimeType, sizeBytes, base64 }) {
  // The engine's native tool-result content shape: a bare array of blocks (TextContent | ImageContent).
  // The desktop wraps execute's return value wholesale into ToolsExecuteResult.content, and the
  // engine's provider adapters iterate that array directly (tool-result image blocks become
  // {inlineData:{mimeType,data}} / {type:"image_url"}), so the image block must live at this
  // level; any nested object field gets downgraded to plain text.
  const summary =
    `Read image ${path} [${mimeType}, ${humanSize(sizeBytes)}]. ` +
    "The image is attached to this tool result as a visual input block — analyze it directly; do not echo image data.";
  return [
    { type: "text", text: summary },
    { type: "image", mimeType, data: base64 },
  ];
}

async function executeReadImage(args /* , ctx */) {
  assertAction(args, "read_image", "read_image");
  const pi = globalThis.pi;
  if (!pi || !pi.fs) throw new Error("vision-kit: host fs API unavailable");

  const rawPath = args && typeof args.path === "string" ? args.path.trim() : "";
  if (!rawPath) throw new Error("read_image requires a non-empty `path` argument.");
  if (!extensionToMime(rawPath)) {
    throw new Error(
      `Unsupported image type: ${rawPath} — read_image supports ` +
        Object.keys(SUPPORTED_EXTENSIONS).join(", ") +
        " only.",
    );
  }

  const candidates = pathCandidates(rawPath, await workspacePath(pi));
  let lastError = null;
  for (const candidate of candidates) {
    try {
      const info = await inspectImage(pi, candidate);
      if (exceedsInlineEdge(info)) {
        throw new Error(
          `Image too large in pixels: ${info.path} is ${dimensionsText(info)}, but the host only ` +
            `inlines images up to ${MAX_INLINE_IMAGE_EDGE_PX}px per edge. Resize it first.`,
        );
      }
      return buildToolResult({
        path: info.path,
        mimeType: info.mimeType,
        sizeBytes: info.size,
        base64: await readImageBase64(pi, info),
      });
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(
    (
      `read_image could not read ${rawPath}.` +
      (lastError ? ` Last error: ${lastError.message}` : "") +
      " Check the file exists and its contents are png, jpg/jpeg, webp or gif." +
      " Only files inside the open workspace are readable — nothing outside the plugin's" +
      " workspace root is accessible, and there is no user-grant fallback."
    ).trim(),
  );
}

/** Every name registered so far; onLoad rolls these back if a later registration throws. */
const registeredTools = new Set();

/**
 * Clears and unregisters every name recorded so far. The Set spans reloads on purpose: if a second
 * onLoad fails part-way, the names registered by the first load are still known and can be rolled
 * back. Clearing before the awaits also keeps a second call from unregistering the same name twice.
 */
async function unregisterRegisteredTools() {
  const names = [...registeredTools];
  registeredTools.clear();
  const pi = globalThis.pi;
  if (!pi || !pi.agent) return;
  await Promise.allSettled(names.map((name) => pi.agent.unregisterTool(name)));
}

/**
 * Registration failures must not leave a half-loaded plugin behind: whatever was registered before
 * the failing call is unregistered again before the error is rethrown (memcode's onLoad pattern).
 */
async function onLoad() {
  const pi = globalThis.pi;
  if (!pi) throw new Error("vision-kit: globalThis.pi missing at onLoad");
  try {
    await pi.agent.registerTool({ ...READ_IMAGE_TOOL });
    registeredTools.add(READ_IMAGE_TOOL.name);
    await pi.agent.registerTool({ ...IMAGE_INFO_TOOL });
    registeredTools.add(IMAGE_INFO_TOOL.name);
    await pi.agent.registerTool({ ...LIST_IMAGES_TOOL });
    registeredTools.add(LIST_IMAGES_TOOL.name);
  } catch (error) {
    await unregisterRegisteredTools();
    throw error;
  }
}

const READ_IMAGE_TOOL = {
  name: "read_image",
  description: TOOL_DESCRIPTION,
  risk: "low",
  planSafeActions: ["read_image"],
  schema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["read_image"], description: "Fixed action name." },
      path: {
        type: "string",
        description: "Image file path — absolute, or relative to the open workspace.",
      },
    },
    required: ["action", "path"],
    additionalProperties: false,
  },
  execute: executeReadImage,
};

const IMAGE_INFO_TOOL = {
  name: "image_info",
  description: INFO_DESCRIPTION,
  risk: "low",
  planSafeActions: ["info"],
  schema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["info"], description: "Fixed action name." },
      path: {
        type: "string",
        description: "Image file path — absolute, or relative to the open workspace.",
      },
    },
    required: ["action", "path"],
    additionalProperties: false,
  },
  execute: executeImageInfo,
};

const LIST_IMAGES_TOOL = {
  name: "list_images",
  description: LIST_DESCRIPTION,
  risk: "low",
  planSafeActions: ["list"],
  schema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list"], description: "Fixed action name." },
      dir: { type: "string", description: "Optional workspace-relative directory to scope the listing." },
    },
    required: ["action"],
    additionalProperties: false,
  },
  execute: executeListImages,
};

async function onUnload() {
  try {
    const pi = globalThis.pi;
    if (pi && pi.agent) {
      await pi.agent.unregisterTool("read_image");
      await pi.agent.unregisterTool("image_info");
      await pi.agent.unregisterTool("list_images");
    }
  } catch (e) {
    /* the host unload path reclaims the tools anyway */
  } finally {
    // Nothing stays registered after an unload, so the rollback set must not outlive it.
    registeredTools.clear();
  }
}

module.exports = {
  onLoad,
  onUnload,
  executeReadImage,
  executeImageInfo,
  executeListImages,
  _internal: {
    SUPPORTED_EXTENSIONS,
    MAX_IMAGE_BYTES,
    MAX_INLINE_IMAGE_EDGE_PX,
    MAX_READ_CHUNK_BYTES,
    READ_CHUNK_BYTES,
    PROBE_BYTES,
    MIN_IMAGE_BYTES,
    TOOL_DESCRIPTION,
    INFO_DESCRIPTION,
    LIST_DESCRIPTION,
    extensionToMime,
    assertAction,
    normalizeDir,
    assertReadableImage,
    inspectImage,
    dimensionsText,
    exceedsInlineEdge,
    pathCandidates,
    startsWithPath,
    humanSize,
    toBytes,
    readImageBase64,
    toBase64,
    textResult,
    buildToolResult,
    READ_IMAGE_TOOL,
    IMAGE_INFO_TOOL,
    LIST_IMAGES_TOOL,
  },
};
