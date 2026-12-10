var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var shim_exports = {};
__export(shim_exports, {
  createWorkBuddyShim: () => createWorkBuddyShim,
  ensureHostToken: () => ensureHostToken
});
module.exports = __toCommonJS(shim_exports);
var import_node_crypto = require("node:crypto");
var import_node_fs = require("node:fs");
var import_node_http = require("node:http");
var import_node_path = require("node:path");
var import_node_stream = require("node:stream");
var import_upstream = require("./upstream");
const REQUEST_BODY_LIMIT = 64 * 1024 * 1024;
/**
 * How much of the token file one read takes.
 *
 * The credential is 32 random bytes as hex (64 characters) plus a trailing
 * newline, so anything beyond this is not a token. A bounded read means a
 * replaced file (a huge or wrong file) cannot make one request expensive, and
 * reading on every request is affordable enough that no cache can go stale.
 */
const HOST_TOKEN_BYTES = 256;
const LOOPBACK_HOSTS = /* @__PURE__ */ new Set(["127.0.0.1", "localhost", "[::1]"]);
const KIND_STATUS = {
  hard_credit: 402,
  soft_rate: 429,
  session_dead: 401,
  not_found: 502,
  server: 502,
  client: 400
};
function hostnameOfHost(host) {
  let hostname = host.trim().toLowerCase();
  if (hostname.startsWith("[")) {
    const end = hostname.indexOf("]");
    return end === -1 ? hostname : hostname.slice(0, end + 1);
  }
  const colon = hostname.lastIndexOf(":");
  if (colon !== -1 && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon);
  return hostname;
}
function hostIsLoopback(host) {
  if (host === void 0 || host.trim() === "") return false;
  return LOOPBACK_HOSTS.has(hostnameOfHost(host));
}
function originIsLoopback(origin) {
  if (origin === void 0 || origin.trim() === "") return true;
  try {
    const { hostname } = new URL(origin);
    return LOOPBACK_HOSTS.has(hostname) || hostname === "::1";
  } catch {
    return false;
  }
}
function isJsonContentType(req) {
  const type = req.headers["content-type"];
  return typeof type === "string" && type.trim().toLowerCase().startsWith("application/json");
}
function writeJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}
function writeOpenAIError(res, status, kind, message) {
  writeJson(res, status, { error: { message, type: kind, code: kind } });
}
function writeUnauthorized(res) {
  res.writeHead(401, { "Content-Length": "0" });
  res.end();
}
/**
 * 413 for a request body over `REQUEST_BODY_LIMIT`.
 *
 * The status is 413, not the 500 the generic catch used to produce: "your body
 * is too large" is something the caller can act on, and it must not leak the
 * internal error text. `Connection: close` lets the remaining upload be
 * discarded without tearing the socket down before the answer arrives.
 */
function writeTooLarge(res) {
  const payload = JSON.stringify({
    error: {
      message: `request body must not exceed ${REQUEST_BODY_LIMIT} bytes`,
      type: "payload_too_large",
      code: "payload_too_large"
    }
  });
  res.writeHead(413, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    Connection: "close"
  });
  res.end(payload);
}

function isContextTooLong(body) {
  if (body.includes("context_length_exceeded")) return true;
  if (body.includes("input length too long")) return true;
  if (body.includes('"code":11115')) return true;
  if (/exceeds?\s+(the\s+)?(model\s+)?context\s+(window|limit)/iu.test(body)) return true;
  return false;
}
/**
 * Buffer one request body, refusing anything over `REQUEST_BODY_LIMIT`.
 *
 * The connection is not torn down here: an oversized body is the caller's
 * business (it answers 413), and destroying the socket first means the answer
 * never arrives. The request is paused instead, so no more of an oversized body
 * is read while the 413 is written.
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > REQUEST_BODY_LIMIT) {
        const error = new Error("request body too large");
        error.code = "ERR_BODY_TOO_LARGE";
        fail(error);
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", fail);
  });
}
/**
 * Read one chat body, answering 413 itself when the body is over the cap.
 *
 * The declared `Content-Length` is checked before a single byte is read, so an
 * oversized upload is refused immediately instead of being buffered up to the
 * limit first. Resolves `undefined` when the 413 was already sent.
 */
async function readChatBody(req, res) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > REQUEST_BODY_LIMIT) {
    writeTooLarge(res);
    return void 0;
  }
  try {
    return (await readBody(req)).toString("utf8");
  } catch (error) {
    if (error.code !== "ERR_BODY_TOO_LARGE") throw error;
    writeTooLarge(res);
    return void 0;
  }
}
/**
 * Read the token file, bounded to `HOST_TOKEN_BYTES`, and trim it.
 *
 * Returns '' for a missing, empty, unreadable or non-file path. That is the
 * fail-closed answer: no value means `secretMatches` refuses everything.
 */
function readHostTokenFile(file) {
  if (file === "") return "";
  let fd;
  try {
    fd = (0, import_node_fs.openSync)(file, "r");
    const buffer = Buffer.alloc(HOST_TOKEN_BYTES);
    const read = (0, import_node_fs.readSync)(fd, buffer, 0, HOST_TOKEN_BYTES, 0);
    return buffer.toString("utf8", 0, read).trim();
  } catch {
    return "";
  } finally {
    if (fd !== void 0) {
      try {
        (0, import_node_fs.closeSync)(fd);
      } catch {
      }
    }
  }
}
/**
 * Read the persistent host token, minting one ONLY when the file is absent.
 *
 * Called on EVERY authenticated request, not once per process: reading it at
 * construction time meant a file that was empty, whitespace-only or
 * half-written at that moment bricked the whole run (the shim cached "", which
 * `secretMatches` refuses forever, while the panel re-read the file and
 * reported the opposite). Reading per request also makes a rotation - and a
 * file that only finished being written after the process started - take effect
 * on the next request instead of the next run.
 *
 * An existing file whose content trims to '' is NOT re-minted here: rewriting it
 * would silently replace a credential the operator may have blanked on purpose,
 * and the value minted could never be the one the host already holds - so every
 * request would still be refused, only now behind a file that looks healthy.
 * This stays fail-closed instead; `hostTokenInfo` in main.js reports the file as
 * unusable with the action that fixes it (delete it, then turn the plugin off
 * and on: the next load mints a fresh one).
 *
 * Creation uses `wx`, so two processes racing at load converge on whichever file
 * won - the loser reads and uses the winner's value rather than overwriting it.
 * Any failure returns '' (no persistent token), which refuses callers.
 */
function ensureHostToken(file) {
  if (file === void 0 || file === "") return "";
  try {
    (0, import_node_fs.mkdirSync)((0, import_node_path.dirname)(file), { recursive: true });
    const existing = readHostTokenFile(file);
    if (existing !== "") return existing;
    // Present but unusable (empty, whitespace-only, a partial write, a
    // directory, or unreadable): report it, never repair it behind the
    // operator's back.
    if ((0, import_node_fs.existsSync)(file)) return "";
    const minted = (0, import_node_crypto.randomBytes)(32).toString("hex");
    if (minted === "") return "";
    try {
      (0, import_node_fs.writeFileSync)(file, minted, { mode: 384, flag: "wx" });
      return minted;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      return readHostTokenFile(file);
    }
  } catch {
    return "";
  }
}

function createWorkBuddyShim(options) {
  const { pool, client, catalog } = options;
  const region = options.region;
  const logger = options.logger;
  const maxAttempts = options.maxAttempts ?? 8;
  // There is exactly ONE accepted credential, and it is the token file. A
  // per-run secret used to be accepted too, but nothing could ever present it
  // (the host is told its key before this process exists), so it was removed -
  // and with no usable file, nothing authenticates at all.
  const currentHostToken = () => ensureHostToken(options.tokenPath);
  function secretMatches(presented, expected) {
    if (expected === "") return false;
    const wanted = Buffer.from(expected);
    if (presented.length !== wanted.length) return false;
    return (0, import_node_crypto.timingSafeEqual)(presented, wanted);
  }
  function bearerOk(req) {
    const header = req.headers.authorization;
    if (typeof header !== "string") return false;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match === null) return false;
    const expected = currentHostToken();
    if (expected === "") return false;
    return secretMatches(Buffer.from(match[1]), expected);
  }
  const server = (0, import_node_http.createServer)((req, res) => {
    void handle(req, res);
  });
  const ready = new Promise((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  server.listen(options.port ?? 0, "127.0.0.1");
  const port = () => {
    const address = server.address();
    return address === null || typeof address === "string" ? 0 : address.port;
  };
  const baseUrl = () => {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("workbuddy shim has no listening address");
    }
    return `http://127.0.0.1:${address.port}`;
  };
  async function handle(req, res) {
    try {
      if (!hostIsLoopback(req.headers.host)) {
        writeOpenAIError(res, 403, "host_not_allowed", "Host header must name the loopback interface");
        return;
      }
      if (!originIsLoopback(req.headers.origin)) {
        writeOpenAIError(res, 403, "origin_not_allowed", "Origin must be a loopback origin");
        return;
      }
      const url = req.url ?? "/";
      if (req.method === "GET" && (url === "/healthz" || url === "/healthz/")) {
        writeJson(res, 200, { ok: true });
        return;
      }
      if (!bearerOk(req)) {
        writeUnauthorized(res);
        return;
      }
      if (req.method === "GET" && (url === "/v1/models" || url === "/v1/models/")) {
        const selected = catalog.visible();
        const served = selected.length > 0 ? selected : catalog.current();
        writeJson(res, 200, {
          object: "list",
          data: served.map((model) => ({
            id: model.id,
            object: "model",
            created: 0,
            owned_by: "workbuddy"
          }))
        });
        return;
      }
      if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/v1/chat/completions/")) {
        await chatCompletions(req, res);
        return;
      }
      writeOpenAIError(res, 404, "not_found", `no such route: ${req.method} ${url}`);
    } catch (error) {
      if (!res.headersSent) writeOpenAIError(res, 500, "internal", String(error));
      else res.end();
    }
  }
  async function chatCompletions(req, res) {
    if (!isJsonContentType(req)) {
      writeOpenAIError(res, 415, "unsupported_media_type", "Content-Type must be application/json");
      return;
    }
    const raw = await readChatBody(req, res);
    if (raw === void 0) return;
    const prepared = client.prepareChatBody(raw);
    const controller = new AbortController();
    req.on("close", () => controller.abort());
    let modelId;
    try {
      const parsed = JSON.parse(raw);
      modelId = typeof parsed.model === "string" && parsed.model !== "" ? parsed.model : void 0;
    } catch {
      modelId = void 0;
    }
    const tried = [];
    let last;
    let exhaustedByRateLimit = false;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (controller.signal.aborted) return;
      const account = await pool.acquire(modelId, region);
      if (account === void 0) {
        if (exhaustedByRateLimit && last !== void 0) {
          const subject = modelId === void 0 ? "every WorkBuddy account is rate-limited" : `every account is rate-limited for model ${modelId}`;
          writeOpenAIError(
            res,
            KIND_STATUS[last.kind],
            last.kind,
            `${subject} (tried ${tried.length}: ${tried.join(", ")}); resets at the upstream window \u2014 ${last.message.slice(0, 200)}`
          );
          return;
        }
        writeOpenAIError(
          res,
          401,
          "not_signed_in",
          "no WorkBuddy credential found; sign in on the desktop app (or set WORKBUDDY_AUTH_FILE)"
        );
        return;
      }
      tried.push(account.label);
      const result = await client.chatStream(account.credential, prepared, controller.signal);
      if (result.ok) {
        logger?.info?.(`dsh-workbuddy-xdpool: served by ${account.label}`);
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no"
        });
        let sawDone = false;
        const body = import_node_stream.Readable.fromWeb(result.response.body);
        body.on("data", (chunk) => {
          if (chunk.includes("[DONE]")) sawDone = true;
        });
        body.on("error", (error) => {
          logger?.warn("dsh-workbuddy-xdpool: upstream stream failed mid-flight", error);
          if (!sawDone && res.writable) res.end("data: [DONE]\n\n");
        });
        body.pipe(res);
        return;
      }
      last = { kind: result.kind, status: result.status, message: result.message };
      if (result.kind === "session_dead") {
        logger?.warn(`dsh-workbuddy-xdpool: ${account.label} session dead; refreshing token and retrying`);
        await pool.refreshAccount(account.id);
        continue;
      }
      if (result.kind !== "soft_rate") break;
      exhaustedByRateLimit = true;
      pool.penalize(account.id, (0, import_upstream.parseRateLimitReset)(result.message), modelId);
      logger?.warn(
        `dsh-workbuddy-xdpool: ${account.label} rate-limited on ${modelId ?? "(no model)"} (attempt ${attempt + 1}/${maxAttempts}); rotating`
      );
    }
    if (last === void 0) {
      writeOpenAIError(res, 500, "internal", "chat request exhausted without a result");
      return;
    }
    if (isContextTooLong(last.message)) {
      const subject = modelId === void 0 ? "the conversation exceeds this model's context window" : `the conversation exceeds ${modelId}'s context window`;
      writeOpenAIError(
        res,
        400,
        "context_length_exceeded",
        `${subject}. Shorten the conversation, start a new chat, or pick a model with a larger window (e.g. hy4-preview).`
      );
      return;
    }
    writeOpenAIError(
      res,
      KIND_STATUS[last.kind],
      last.kind,
      `workbuddy upstream ${last.kind} (http ${last.status}) after ${tried.length} account(s) [${tried.join(" \u2192 ")}]: ${last.message.slice(0, 400)}`
    );
  }
  return {
    ready,
    baseUrl,
    port,
    hostToken: () => currentHostToken(),
    tokenPath: () => options.tokenPath ?? "",
    close: () => new Promise((resolve, reject) => {
      server.close(() => resolve());
      server.closeAllConnections();
      server.once("error", reject);
    })
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  createWorkBuddyShim,
  ensureHostToken
});
