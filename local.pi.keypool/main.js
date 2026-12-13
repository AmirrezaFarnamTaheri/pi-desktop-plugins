"use strict";

/**
 * Key Pool — rotate several API keys behind one PI-Desktop provider.
 *
 * How the host lets a plugin supply a credential
 * ----------------------------------------------
 * A plugin provider declared with `authKind: "oauth"` is asked for its
 * credential through `onProviderOAuth`, and the host calls that hook again
 * whenever the stored credential is about to expire. That second call is the
 * seam this plugin is built on: every credential it returns carries a one-second
 * lifetime, so the host asks the pool for a fresh decision before each request,
 * and the pool answers with the next healthy key.
 *
 * What this plugin cannot see
 * ---------------------------
 * The host performs the inference request. This plugin therefore never observes
 * the status code of a real completion, and cannot react to a 429 that happens
 * mid-conversation. Cooldowns and remaining-quota numbers come from this
 * plugin's own probe (`GET /models` per key) and from explicit operator reports.
 * That limitation is real, documented in the README, and deliberately not
 * papered over by inventing numbers.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const pool = require("./lib/pool");
const accounts = require("./lib/accounts");
const presets = require("./lib/presets");
const os = require("node:os");
const syncLib = require("./lib/sync");
const manifestBuilder = require("./tools/build-manifest");
const storage = require("./lib/storage");
const probeLib = require("./lib/probe");
const ratelimit = require("./lib/ratelimit");
const modelsLib = require("./lib/models");

/** Marker stored in `refreshToken`; the host requires the field to exist. */
const REFRESH_MARKER = "keypool.v1";

/**
 * One second. The host refreshes a plugin credential when it is within 30s of
 * expiry, so a credential that always looks one second from expiry is refreshed
 * before every single request. That is the whole rotation mechanism.
 */
const CREDENTIAL_TTL_MS = 1_000;

const AUTO_PROBE_INTERVAL_MS = 60_000;
const AUTO_PROBE_PER_TICK = 3;

let store = null;
let autoProbeTimer = null;
let autoProbeRunning = false;
let manifestPublicationPending = false;

function hostPi() {
  if (typeof pi !== "undefined" && pi) return pi;
  if (typeof globalThis !== "undefined" && globalThis.pi) return globalThis.pi;
  return null;
}

function log(level, message) {
  const api = hostPi();
  if (api && typeof api.log === "function") {
    try {
      api.log(level, message);
      return;
    } catch {
      /* fall through */
    }
  }
  // The host pipes plugin stderr into its own log; never include key material.
  try {
    process.stderr.write(`[keypool] ${level}: ${message}\n`);
  } catch {
    /* nothing left to do */
  }
}

/* --------------------------------------------------------------- persistence */

/**
 * The plugin's own data directory, as `getDataPath()` resolved it.
 *
 * `getDataPath()` is asynchronous, so the directory is cached here once; anything
 * that needs it later (`appProviderDbPath`) reads this instead of calling the hook
 * again and joining a promise.
 */
let pluginDataDir = null;

/** Where the pool files live when the host has not answered yet. */
function fallbackDataDir() {
  return path.join(__dirname, "data");
}

async function initStore() {
  if (store) return store;
  let dir = fallbackDataDir();
  const api = hostPi();
  if (api && api.plugin && typeof api.plugin.getDataPath === "function") {
    try {
      const resolved = await api.plugin.getDataPath();
      if (typeof resolved === "string" && resolved.trim()) dir = resolved.trim();
    } catch (error) {
      log("warn", `could not resolve the plugin data directory: ${error && error.message}`);
    }
  }
  pluginDataDir = dir;
  // One bad byte must not take the pool out of service: the reader quarantines a
  // file it cannot parse, falls back to `.bak`, and `reportStorageRepair` says
  // which path was taken.
  store = storage.createStore(dir, { onReport: reportStorageRepair });
  return store;
}

/**
 * Per-provider recovery notes, so the panel can say "recovered from backup; the
 * newest save is in <file>" instead of a log line nobody reads.
 */
const recoveryNotes = new Map();

/**
 * `lib/storage.js` repairs an unreadable pool file instead of throwing, so the
 * pool keeps rotating; the path it took is reported here, kept for the panel, and
 * (for a `.bak` recovery) says explicitly that the backup is one save behind: the
 * newest save survives only in the quarantined file.
 */
function reportStorageRepair(report) {
  const name = path.basename(report.file);
  const bad = report.quarantined ? path.basename(report.quarantined) : null;
  const providerId = name.replace(/\.json$/, "");
  if (report.source === "lock") {
    log("warn", `${name}: cleared an abandoned lock (${report.reason}); the next writer proceeds`);
    return;
  }
  recoveryNotes.set(providerId, {
    source: report.source === "backup" ? "backup" : "empty",
    reason: report.reason || null,
    quarantined: bad,
    // A backup is one save behind the file it replaced, so a recovery from it
    // loses the newest save. It is never silently gone: the bytes are in the
    // quarantined file, and this is the only place that says which.
    droppedSave: report.droppedSave ? path.basename(report.droppedSave) : null,
    at: Date.now(),
  });
  if (report.source === "backup") {
    log(
      "warn",
      `${name} could not be parsed (${report.reason}); recovered from ${path.basename(report.backup)}` +
        (bad ? `, the bad copy is ${bad}` : "") +
        (report.droppedSave
          ? `; the newest save is not in the recovered document and is kept in ${path.basename(report.droppedSave)}`
          : ""),
    );
    return;
  }
  log(
    "warn",
    `${name} could not be parsed (${report.reason}) and there is no usable backup; starting from an empty pool` +
      (bad ? `, the bad copy is ${bad}` : ""),
  );
}

/** How long a repair note stays on the card: long enough to be read, not forever. */
const RECOVERY_NOTE_TTL_MS = 10 * 60_000;

/** The repair note for one provider, or null when there is nothing to report. */
function recoveryNote(providerId, now) {
  const note = recoveryNotes.get(providerId);
  if (!note) return null;
  if (Number(now) - Number(note.at) > RECOVERY_NOTE_TTL_MS) {
    recoveryNotes.delete(providerId);
    return null;
  }
  return { ...note };
}

function requireStore() {
  if (!store) throw new Error("The key pool has not finished loading.");
  return store;
}

/** Read a pool, normalising whatever is on disk; a missing file is an empty pool. */
function readPool(providerId) {
  const raw = requireStore().read(providerId);
  return pool.normalizePool(raw, providerId);
}

function writePool(providerPool) {
  requireStore().write(providerPool.providerId, providerPool);
}

/**
 * Read → mutate → write for one provider. Synchronous on purpose: pool files are
 * a few kilobytes and the hook that reads them sits on the request path, where a
 * background write queue would only add moving parts.
 */
function mutatePool(providerId, mutator, shouldWrite = () => true) {
  return withProviderLocks(providerId, () => {
    assertLiveProvider(providerId);
    const providerPool = readPool(providerId);
    const result = mutator(providerPool);
    if (shouldWrite()) writePool(providerPool);
    return result;
  });
}

/* --------------------------------------------------------------- credentials */

function credentialFor(preset, key, providerPool) {
  const ready = providerPool.keys.filter((entry) => entry.enabled).length;
  return {
    accessToken: key.secret,
    // The host requires a refreshToken before it will refresh an expiring
    // credential; the value itself is never used by this plugin.
    refreshToken: REFRESH_MARKER,
    expiresAt: Date.now() + CREDENTIAL_TTL_MS,
    // Shown in Settings next to the provider, so keep it about the pool's
    // health — never about which key is in play.
    accountLabel: `${ready}/${providerPool.keys.length} keys ready`,
  };
}

/**
 * Pick the next key and remember that it was handed out. This is the single
 * place that decides what the host will use for the next request.
 */
/**
 * Pick the key that serves one request.
 *
 * Order of authority:
 *   1. hard eligibility gates (disabled / cooling down / out of quota never serve);
 *   2. a session that already has a key keeps it while that key stays eligible, and
 *      never rotates once a response has started;
 *   3. a committed call reuses the key it started on, or refuses;
 *   4. otherwise the pool's own strategy chooses, so every fresh request rotates.
 */
function withProviderLocks(providerId, fn) {
  return requireStore().withLocks([providerId, CUSTOM_PROVIDERS_LOCK], fn);
}

function assertLiveProvider(providerId) {
  const preset = presets.getPreset(providerId);
  if (!preset) throw new Error(`Unknown key pool provider: ${describeId(providerId)}`);
  const existing = readCustomProviders();
  const record = existing.records.find(entry => entry.id.toLowerCase() === providerId.toLowerCase());
  const fail = message => {
    const error = new Error(message);
    error.code = "PROVIDER_OWNER_CHANGED";
    throw error;
  };
  const owners = readSettingsOwners();
  const owner = owners.find(item => item.id.toLowerCase() === providerId.toLowerCase());
  if (preset.origin === "custom") {
    if (owner) fail("This pool ID conflicts with a durable Settings owner. Recover the configuration before using its keys.");
    if (!record || existing.dropped.length || record.baseUrl !== preset.baseUrl || record.apiStyle !== preset.apiStyle) {
      fail("The custom provider was removed, changed or needs recovery. Refresh the catalogue before using its keys.");
    }
  } else {
    if (record || existing.dropped.some(item => String(item.id).toLowerCase() === providerId.toLowerCase())) {
      fail("This credential pool belongs to a custom provider. Refresh the catalogue before using its keys.");
    }
    if (preset.origin === "app") {
      const identity = syncLib.settingsIdentity(preset);
      const assigned = owners.filter(item => item.identity === identity).at(-1);
      if (owner?.identity !== identity || assigned?.id !== providerId) {
        fail("Settings provider ownership is not established. Refresh the catalogue before using its keys.");
      }
    } else if ((existing.dropped.length && !owner) ||
        (owner && JSON.stringify(JSON.parse(owner.identity).slice(1)) !== syncLib.endpointIdentity(preset))) {
      fail("This credential pool needs ownership recovery. Refresh the catalogue before using its keys.");
    }
  }
  return preset;
}

function readAuthorizedPool(providerId) {
  return withProviderLocks(providerId, () => {
    assertLiveProvider(providerId);
    return readPool(providerId);
  });
}

function assignKey(providerId, options = {}) {
  return withProviderLocks(providerId, () => {
    assertLiveProvider(providerId);
    return assignKeyLocked(providerId, options);
  });
}

function assignKeyLocked(providerId, options) {
  const preset = presets.getPreset(providerId);
  if (!preset) throw new Error(`Unknown key pool provider: ${describeId(providerId)}`);

  const providerPool = readPool(providerId);
  if (providerPool.keys.length === 0) {
    throw new Error(
      `No keys for ${preset.name}. Open the Key Pool panel and add at least one key before connecting this provider.`,
    );
  }

  const now = Date.now();
  const sessionId = typeof options.sessionId === "string" && options.sessionId ? options.sessionId : null;
  const committed = Boolean(options.committed);

  const document = accounts.documentFromPool(providerPool);
  const eligible = new Set(
    document.accounts.filter((account) => accounts.isEligible(account, now)).map((account) => account.id),
  );
  const keyById = (id) => providerPool.keys.find((key) => key.id === id) || null;

  const route = accounts.routeSession(providerPool, { now, sessionId, committed });
  if (route.reason === "deny_no_midstream_rotate") {
    // Three different situations produce this refusal, and only one of them is a
    // session whose key went away. Saying "the key serving this session became
    // unavailable" for a committed call that named no session described a key that
    // never existed, and sent the operator looking for the wrong problem.
    const pinned = sessionId && providerPool.affinity ? Object.hasOwn(providerPool.affinity, sessionId) : false;
    throw new Error(
      !sessionId
        ? `${preset.name}: this committed response did not identify its session, so no key can be tied to it. Start a new request.`
        : !pinned
          ? `${preset.name}: this session has no key on record for a response that already started. Start a new request.`
          : `${preset.name}: the key serving this session became unavailable. Retry to continue on another key.`,
    );
  }

  let key = route.keyId && eligible.has(route.keyId) ? keyById(route.keyId) : null;

  // A provider-global last key is not proof of a session's credential.
  if (!key && committed) {
    throw new Error(`${preset.name}: cannot verify the credential for this committed response. Start a new request.`);
  }

  let selection;
  if (key) {
    selection = { key, degraded: false, reason: route.keyId ? "affinity" : "committed" };
  } else {
    selection = pool.selectKey(providerPool, now);
    if (!selection.key) {
      throw new Error(`Every key for ${preset.name} is disabled. Re-enable one in the Key Pool panel.`);
    }
  }

  // A degraded preview is not permission to issue a throttled credential.
  if (selection.degraded || !eligible.has(selection.key.id)) {
    // The message has to describe the *pool*, not the one key `selectKey` happened to
    // hand back. For a fully benched pool that key is the one with the shortest
    // cooldown, so quoting it claimed "every enabled key is out of request budget"
    // while another key still had budget and recovered in minutes — and the deadline
    // it printed was the wrong one. Counts and the next recovery come from every
    // enabled key, and the timestamp is validated before it is formatted (`1e20`
    // passes normalisation and used to throw a RangeError out of this hook).
    const outlook = pool.recoveryOutlook(providerPool, now);
    const nextAt = pool.formatTimestamp(outlook.nextAt);
    throw new Error(
      outlook.allExhausted
        ? `${preset.name}: every enabled key is out of request budget. ` +
          (nextAt
            ? `The next reset is at ${nextAt}. Wait for it, or add a key in the Key Pool panel.`
            : `No usable reset time was reported, so wait or add a key in the Key Pool panel.`)
        : `${preset.name}: all enabled keys are unavailable or in cooldown. ` +
          (nextAt ? `The next key recovers at ${nextAt}. ` : "") +
          `Wait for recovery or inspect the Key Pool panel.`,
    );
  }
  pool.noteAssign(providerPool, selection.key.id, now);
  if (sessionId) accounts.pinSession(providerPool, sessionId, selection.key.id);
  writePool(providerPool);

  return { preset, key: selection.key, selection, providerPool };
}

/* ------------------------------------------------------------------- probing */

/**
 * A stable, non-reversible identity for one credential.
 *
 * The point of a digest rather than the secret itself is that the snapshot can be
 * carried in a result, a log line or a test without holding a second copy of key
 * material in it.
 */
function secretFingerprint(secret) {
  return crypto.createHash("sha256").update(String(secret ?? ""), "utf8").digest("hex").slice(0, 16);
}

/** Probe results thrown away instead of landing on a key, counted by reason. */
const probeDiscards = { secret_changed: 0, key_removed: 0, outcome_changed: 0, provider_config_changed: 0 };

/**
 * Probe one key, or every key of a provider.
 *
 * A probe is a network round trip, and `updateKey` deliberately wipes a key's
 * cooldown, backoff and quota when an operator replaces its secret — "the old
 * penalty described the old credential". Those two facts collide unless the
 * result is tied to the credential it was measured against: a probe that started
 * against the old secret and lands after the swap would otherwise write the old
 * key's failure, cooldown and quota onto the new one, benching a credential that
 * has never been used. So everything that identifies the credential is
 * snapshotted *before* the request, and the result is committed only when the key
 * is still in the pool and its secret is the one that was probed.
 */
async function probeOne(providerId, keyId) {
  if (!presets.getPreset(providerId)) throw new Error(`Unknown key pool provider: ${describeId(providerId)}`);
  const api = hostPi();
  const fetch = api && api.net && typeof api.net.fetch === "function" ? api.net.fetch.bind(api.net) : null;

  const providerPool = readAuthorizedPool(providerId);
  // A named key that does not exist is an error, exactly as it is for enable,
  // disable, resetCooldown and remove. It used to answer `{ok: true, probed: 0}`,
  // which reads as "checked, nothing to report" for a key nobody has.
  if (keyId && !pool.findKey(providerPool, keyId)) throw new Error(`Unknown key: ${describeId(keyId)}`);
  const targets = keyId ? [pool.findKey(providerPool, keyId)] : providerPool.keys.slice();
  if (targets.length === 0) return { ok: true, probed: 0, results: [] };

  const results = [];
  let latest = providerPool;
  for (const target of targets) {
    const preset = presets.getPreset(providerId);
    if (!preset) break;
    // Re-read between probes: an earlier probe in this run may have run for
    // seconds, and the operator may have added, replaced or removed a key.
    const key = pool.findKey(readAuthorizedPool(providerId), target.id);
    if (!key) {
      probeDiscards.key_removed += 1;
      results.push({
        keyId: target.id,
        ok: false,
        status: 0,
        message: "This key was removed before it could be probed.",
        remainingRequests: null,
        resetAt: null,
        applied: false,
        discarded: "key_removed",
      });
      continue;
    }

    // What this result will be about: the key id, the credential, and the
    // penalty level it was measured against. Taken before any await.
    const snapshot = {
      keyId: key.id,
      secretPrint: secretFingerprint(key.secret),
      baseUrl: preset.baseUrl,
      apiStyle: preset.apiStyle,
      cooldownUntil: key.cooldownUntil,
      backoffLevel: key.backoffLevel,
      outcome: JSON.stringify(key.lastOutcome ?? null),
    };

    const result = await probeLib.probeKey({ preset, secret: key.secret, fetch });

    let applied = false;
    let discarded = null;
    let currentPenalty = null;
    if (!presets.getPreset(providerId)) {
      discarded = "provider_config_changed";
    } else try {
      latest = mutatePool(providerId, (current) => {
      const live = pool.findKey(current, snapshot.keyId);
      if (!live) {
        discarded = "key_removed";
        return current;
      }
      if (secretFingerprint(live.secret) !== snapshot.secretPrint) {
        // The credential this result describes is gone. Writing it here would
        // bench (or clear) a key the probe never touched.
        discarded = "secret_changed";
        currentPenalty = { cooldownUntil: live.cooldownUntil, backoffLevel: live.backoffLevel };
        return current;
      }
      const currentPreset = presets.getPreset(providerId);
      if (
        !currentPreset ||
        currentPreset.baseUrl !== snapshot.baseUrl ||
        currentPreset.apiStyle !== snapshot.apiStyle
      ) {
        discarded = "provider_config_changed";
        currentPenalty = { cooldownUntil: live.cooldownUntil, backoffLevel: live.backoffLevel };
        return current;
      }
      const conflict = live.cooldownUntil !== snapshot.cooldownUntil || live.backoffLevel !== snapshot.backoffLevel ||
          JSON.stringify(live.lastOutcome ?? null) !== snapshot.outcome;
      // An overlapping success is stale, but a failure is still evidence about
      // this same credential. Apply it conservatively without shortening a
      // previously observed deadline or active exhausted quota window.
      if (conflict && result.ok) {
        discarded = "outcome_changed";
        currentPenalty = { cooldownUntil: live.cooldownUntil, backoffLevel: live.backoffLevel };
        return current;
      }
      const priorCooldown = live.cooldownUntil;
      const priorQuota = { ...live.quota };
      pool.noteResult(
        current,
        live.id,
        {
          ok: result.ok,
          status: result.status,
          message: result.message,
          retryAfterMs: result.retryAfterMs,
          quota: result.quota,
        },
        Date.now(),
      );
      if (!result.ok) {
        live.cooldownUntil = Math.max(priorCooldown, live.cooldownUntil);
        if (priorQuota.remainingRequests === 0 && priorQuota.resetAt > Date.now() &&
            !(live.quota.remainingRequests === 0 && live.quota.resetAt >= priorQuota.resetAt)) {
          live.quota.remainingRequests = 0;
          live.quota.resetAt = priorQuota.resetAt;
        }
      }
      applied = true;
      return current;
      }, () => applied);
    } catch (error) {
      if (error.code !== "PROVIDER_OWNER_CHANGED") throw error;
      discarded = "provider_config_changed";
    }

    if (discarded) {
      probeDiscards[discarded] += 1;
      // Recorded, not silent: "the probe was discarded" and "the key is healthy"
      // look identical in the pool, and only one of them is a fact.
      const why =
        discarded === "key_removed"
          ? "the key was removed while the probe was in flight"
          : discarded === "secret_changed"
            ? "its secret was replaced while the probe was in flight"
            : discarded === "provider_config_changed"
              ? "the provider endpoint or API style changed while the probe was in flight"
              : "a newer outcome was recorded while the probe was in flight";
      const now = currentPenalty
        ? `cooldown ${currentPenalty.cooldownUntil}ms / backoff ${currentPenalty.backoffLevel}`
        : "key gone";
      log(
        "warn",
        `${providerId}/${snapshot.keyId}: probe result discarded — ${why}` +
          ` (probed at cooldown ${snapshot.cooldownUntil}ms / backoff ${snapshot.backoffLevel}, key now at ${now})`,
      );
    }

    results.push({
      keyId: snapshot.keyId,
      ok: result.ok,
      status: result.status,
      message: result.message,
      remainingRequests: result.quota ? result.quota.remainingRequests : null,
      resetAt: result.quota ? result.quota.resetAt : null,
      // `applied: false` means the pool was deliberately left untouched.
      applied,
      discarded,
    });
  }

  return { ok: true, probed: results.length, results, pool: pool.poolView(latest, Date.now()) };
}

/**
 * The one key a fully benched pool is worth probing, or an empty list.
 *
 * A key is benched by either gate — a cooldown, or a quota reset still in the
 * future — and it only becomes usable when the later of the two has passed, which
 * is `pool.recoveryDeadline`. At most one key comes back: this runs on a one-minute
 * timer and is a courtesy to a credential that may have been benched in error, not
 * a way to keep hammering a provider.
 */
function soonestRecovering(providerPool, now) {
  const enabled = providerPool.keys.filter((key) => key.enabled);
  if (enabled.length === 0) return [];
  if (enabled.some((key) => pool.isEligible(key, now))) return [];
  return [...enabled]
    .sort(
      (left, right) =>
        pool.recoveryDeadline(left, now) - pool.recoveryDeadline(right, now) ||
        left.id.localeCompare(right.id),
    )
    .slice(0, 1);
}
/** Probe the keys that have never been checked or have gone stale. */
async function autoProbeTick() {
  if (autoProbeRunning) return;
  autoProbeRunning = true;
  try {
    const api = hostPi();
    if (!api || !api.net || typeof api.net.fetch !== "function") return;
    const now = Date.now();
    let budget = AUTO_PROBE_PER_TICK;
    for (const id of presets.providerIds()) {
      if (budget <= 0) break;
      let providerPool;
      try {
        providerPool = readPool(id);
      } catch (error) {
        log("warn", `could not read the ${id} pool: ${error && error.message}`);
        continue;
      }
      const stale = providerPool.keys.filter((key) => {
        if (!key.enabled || pool.isCoolingDown(key, now)) return false;
        const at = key.lastOutcome && Number(key.lastOutcome.at);
        return !Number.isFinite(at) || now - at >= pool.PROBE_STALE_MS;
      });
      // Nothing stale, but every enabled key is benched: a partly wrong probe
      // result then stands forever, because the refusal in `assignKey` keeps
      // requests away from the pool and this tick used to skip cooling keys. One
      // probe of the key that recovers soonest is what lets a good credential
      // come back without the operator's "Clear bench".
      const targets = stale.length > 0 ? stale : soonestRecovering(providerPool, now);
      for (const key of targets.slice(0, budget)) {
        budget -= 1;
        try {
          await probeOne(id, key.id);
        } catch (error) {
          log("warn", `${id}/${key.id} probe failed: ${error && error.message}`);
        }
      }
    }
  } finally {
    autoProbeRunning = false;
  }
}

/* --------------------------------------------------------------- panel bridge */

/* -------------------------------------------------------------------- sync */

/**
 * Where the app's provider table is.
 *
 * Synchronous on purpose — every caller (`syncProviders`, `connectionState`) is
 * synchronous and runs inside a panel poll — which is why the data directory is the
 * one `initStore` already resolved rather than a second `getDataPath()` call. That
 * call returns a promise: `path.join(getDataPath(), "pi.sqlite")` threw a TypeError
 * and took the overview, `keypool.sync` and both agent tools down with it.
 */
function appProviderDbPath() {
  // Overridable so tests never read the real provider table.
  const override = process.env.PI_KEYPOOL_PROVIDER_DB;
  if (override && override.trim()) return override.trim();
  if (globalThis.pi?.app?.runtime === "workbench") {
    return path.join(pluginDataDir || fallbackDataDir(), "pi.sqlite");
  }
  return path.join(os.homedir(), ".pi-desktop", "pi.sqlite");
}

/**
 * Mirror the providers configured in PI-Desktop into the pool catalogue.
 *
 * This is what makes a hand-added custom provider poolable with no code change:
 * sync rebuilds the manifest's provider block from the app's own provider table
 * (custom endpoints and their model bindings included) and merges the app's
 * models into the curated card for the same endpoint.
 *
 * It runs more than once per session on purpose — a provider added in Settings
 * while the plugin is already running is otherwise invisible until a restart. It
 * is cheap because the table's fingerprint is compared first: when nothing moved,
 * no catalogue is rebuilt and nothing is written.
 */
let lastSync = null;
/** Fingerprint of the provider table the current catalogue was built from. */
let lastSyncFingerprint = null;
let lastConfigFingerprint = null;
let migrationPending = false;
let migrationRetryAt = 0;

/**
 * The provider list the currently running host knows about, as JSON.
 *
 * A packaged host reads a plugin manifest once, at load, and drains the runtime
 * provider queue once, during startup. Whatever it learned then is what its
 * Settings list shows; a later sync can only prepare the *next* load, so the
 * panel has to be able to say that (`needsReload`).
 */
let hostDeclarations = null;
/** The last declaration attempt: what the host was told, or why it was not. */
let lastRegistration = { available: false, registered: 0, errors: [] };

/**
 * Pool ids the host currently holds a credential for, or null when that cannot be
 * known (provider table unreadable, or sync switched off in a test).
 *
 * A pool full of keys is useless until the operator presses Connect on its provider
 * card, and nothing in the plugin API can do that for them — so the read model says
 * so out loud instead of showing "10/10 ready" next to a provider the model picker
 * will not use.
 */
let connectedPools = null;
let connectedPoolsAt = 0;
/** How long a connection snapshot is reused before the provider table is re-read. */
const CONNECTION_TTL_MS = 5_000;

function connectionState() {
  if (process.env.PI_KEYPOOL_DISABLE_SYNC === "1") return connectedPools;
  if (connectedPools !== null && Date.now() - connectedPoolsAt < CONNECTION_TTL_MS) return connectedPools;
  const { rows, error } = syncLib.readAppProviders(appProviderDbPath());
  connectedPools = error ? null : syncLib.connectedPoolIds(rows);
  connectedPoolsAt = Date.now();
  return connectedPools;
}

/**
 * Where the manifest lives.
 *
 * `PI_KEYPOOL_MANIFEST_DIR` overrides it, and a test run gets a private copy: a suite
 * that exercises the sync path must never rewrite the manifest this installation ships.
 * It used to, and the consequence was a real one — "the committed manifest declares the
 * curated catalogue only" passed in the repository and failed in an installed tree,
 * because a sibling suite had regenerated the file from that machine's provider table
 * before the assertion read it.
 */
let testManifestDir = null;
function manifestDir() {
  const override = process.env.PI_KEYPOOL_MANIFEST_DIR;
  if (override && override.trim()) return override.trim();
  if (process.env.NODE_TEST_CONTEXT) {
    if (!testManifestDir) {
      testManifestDir = fs.mkdtempSync(path.join(os.tmpdir(), "keypool-manifest-"));
      try {
        fs.copyFileSync(path.join(__dirname, "manifest.json"), path.join(testManifestDir, "manifest.json"));
      } catch {
        /* a missing shipped manifest is written from scratch by the builder */
      }
    }
    return testManifestDir;
  }
  return __dirname;
}

/** A declaration list as text, for "is this the list the host holds?" comparisons. */
function declarationText(declarations) {
  try {
    return JSON.stringify(Array.isArray(declarations) ? declarations : []);
  } catch {
    return "";
  }
}

/**
 * The registration counters as they stand *now*.
 *
 * `lastRegistration` is the live record: `declareToHost` hands promise-answering
 * hosts callbacks that increment it later, so a copy taken when the declaration was
 * made goes stale and `overview().sync` reports the load-time snapshot forever. Read
 * through this everywhere the panel looks.
 */
function registrationCounters() {
  return {
    registered: lastRegistration.registered,
    registerPending: lastRegistration.pending || 0,
    registerErrors: lastRegistration.errors.slice(),
  };
}

/**
 * Tell the running host which pools this plugin provides.
 *
 * The host API is positional — `pi.provider.register(name, config, extensionPath?)`
 * — and it queues the declaration for the startup path, which drains the queue
 * once and clears it. That is why this belongs in `onLoad`: called later it is
 * accepted and ignored, so anything that changes mid-session still needs a reload.
 * A build without the API gets no call at all, and `available: false` says so.
 *
 * @returns {{available: boolean, registered: number, errors: Array<{id: string, error: string}>}}
 */
function declareToHost(declarations) {
  const api = hostPi();
  const provider = api && api.provider;
  if (!provider || typeof provider.register !== "function") {
    return { available: false, registered: 0, pending: 0, errors: [] };
  }
  // `registered` means "the host took this declaration", not "a call was made".
  // Counting before the answer arrived reported 11 registered pools while all 11
  // were being refused, which is the opposite of what the field is for.
  const result = { available: true, registered: 0, pending: 0, errors: [] };
  for (const declaration of Array.isArray(declarations) ? declarations : []) {
    try {
      // Positional: the provider name first, then the object the manifest declares.
      const answer = provider.register(declaration.id, declaration);
      if (answer && typeof answer.then === "function") {
        // A promise cannot be awaited from here, so the declaration stays pending
        // and is settled into `registered` or `errors` when the host answers.
        result.pending += 1;
        Promise.resolve(answer).then(
          () => {
            result.pending = Math.max(0, result.pending - 1);
            result.registered += 1;
          },
          (cause) => {
            result.pending = Math.max(0, result.pending - 1);
            result.errors.push({
              id: declaration.id,
              error: cause instanceof Error ? cause.message : String(cause),
            });
            log("warn", `could not declare ${declaration.id}: ${cause && cause.message}`);
          },
        );
        continue;
      }
      result.registered += 1;
    } catch (error) {
      result.errors.push({
        id: declaration.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

/**
 * Declare the merged catalogue once per load, then record what the host holds.
 *
 * `needsReload` answers exactly one question: is the list the running host has the
 * list this catalogue describes? Declaring it here makes that true; every later
 * change makes it false again until the host reloads and reads the manifest.
 */
function declareAtLoad() {
  const declarations = presets.manifestProviders();
  const text = declarationText(declarations);
  const result = declareToHost(declarations);
  lastRegistration = result;
  if (result.available && result.errors.length === 0) hostDeclarations = text;
  if (lastSync) {
    // A host that answers with promises has not decided when this returns, and its
    // answers land in `result` (the live record) afterwards. Copying the numbers here
    // froze `pending` at N in the stored result while the callbacks updated a
    // different object, so `overview().sync` reported "pending" forever — hence
    // `registrationCounters()` below, read live wherever the panel looks.
    Object.assign(lastSync, registrationCounters());
    lastSync.needsReload = !lastSync.publicationPending && text !== hostDeclarations;
  }
  if (!result.available) {
    log("info", "no provider registration API in this build: the pool list is what manifest.json declares at load");
  } else if (result.errors.length > 0) {
    log(
      "warn",
      `declared ${result.registered}/${declarations.length} pools, ${result.errors[0].id} was refused: ${result.errors[0].error}`,
    );
  } else if (result.pending > 0) {
    log("info", `asked the host to take ${result.pending} pool declaration(s); it answers asynchronously`);
  }
  return result;
}
/**
 * Rebuild the catalogue from the app's provider table.
 *
 * `options.force` skips the fingerprint check (the manual Sync action). Without it,
 * an unchanged table returns the previous result with `changed: false` and does no
 * work at all — no catalogue rebuild, no manifest read, no write — which is what
 * makes it safe to call from every panel poll and from a timer.
 */
// The providers lock also guards this ownership history. Old assignments are
// retained, so an abandoned or suffixed ID cannot become another row's pool.
function settingsOwnersFile() {
  return path.join(pluginDataDir || fallbackDataDir(), "settings-pool-owners.json");
}

function validSettingsOwners(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.entries)) return false;
  const ids = new Set();
  for (const owner of document.entries) {
    if (!owner || typeof owner.id !== "string" || storage.safeId(owner.id) !== owner.id ||
        RESERVED_PROVIDER_IDS.has(owner.id.toLowerCase()) || ids.has(owner.id.toLowerCase()) ||
        typeof owner.identity !== "string") return false;
    try {
      const identity = JSON.parse(owner.identity);
      if (!Array.isArray(identity) || identity.length !== 3 ||
          identity.some(value => typeof value !== "string" || !value) ||
          syncLib.baseUrlProblem(identity[1])) return false;
    } catch { return false; }
    ids.add(owner.id.toLowerCase());
  }
  return true;
}

function readSettingsOwners() {
  if (!store) return [];
  const file = settingsOwnersFile();
  // Do not automatically restore an older ownership ledger: it might omit a
  // newer allocation, allowing that credential file to be reassigned.
  try {
    if (storage.hasQuarantine(file)) throw new Error("quarantined ownership data remains");
    if (fs.statSync(file).size > storage.MAX_FILE_BYTES) throw new Error("ownership history is too large");
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file)));
    if (!validSettingsOwners(value)) throw new Error("invalid ownership history");
    // Older ledgers stored the hostname with its original casing. Canonicalize
    // without changing the row ID, path, API style or allocated credential ID.
    return value.entries.map(owner => {
      const [appProviderId, baseUrl, apiStyle] = JSON.parse(owner.identity);
      return { ...owner, identity: syncLib.settingsIdentity({ appProviderId, baseUrl, apiStyle }) };
    });
  } catch (error) {
    if (error.code === "ENOENT" && !fs.existsSync(storage.backupPathFor(file)) && !storage.hasQuarantine(file)) return [];
    throw new Error("Settings pool ownership needs recovery; credentials were not reassigned. " + error.message);
  }
}

function setProviderCatalogue(entries, customs, history) {
  const declarations = manifestBuilder.readManifestProviders(manifestDir()) || [];
  const owners = history.slice();
  const owned = new Set(owners.map(owner => owner.id.toLowerCase()));
  const assigned = new Set(owners.map(owner => owner.identity));
  const customIds = new Set(customs.records.map(record => record.id.toLowerCase()));
  const reserved = new Set((store ? store.listReservedIds() : []).map(id => id.toLowerCase()));
  const counts = new Map();
  for (const entry of entries) counts.set(entry.id.toLowerCase(), (counts.get(entry.id.toLowerCase()) || 0) + 1);

  // Upgrade a legacy published binding only if the configuration is intact,
  // its declaration is unique, and both the row-derived ID and destination
  // match. Mere filenames never prove ownership.
  if (!customs.dropped.length) {
    for (const entry of entries) {
      const identity = syncLib.settingsIdentity(entry);
      if (assigned.has(identity)) continue;
      const matches = declarations.filter(declaration => {
        const id = String(declaration.id).toLowerCase();
        const curated = presets.CURATED.find(item => item.id.toLowerCase() === id);
        const plausible = syncLib.legacyAppIdMatches(entry, declaration.id) &&
          (id !== entry.id.toLowerCase() || counts.get(id) === 1);
        return !owned.has(id) && !customIds.has(id) &&
          syncLib.endpointIdentity(declaration) === syncLib.endpointIdentity(entry) &&
          (plausible || (curated && syncLib.endpointIdentity(curated) === syncLib.endpointIdentity(entry))) &&
          declarations.filter(other => String(other.id).toLowerCase() === id).length === 1;
      });
      if (matches.length !== 1) continue;
      owners.push({ id: matches[0].id, identity });
      owned.add(matches[0].id.toLowerCase());
      assigned.add(identity);
    }
  }

  // Known curated starters and durable owners can use their own IDs. With
  // incomplete custom records, even a curated-looking orphan is untrusted.
  if (!customs.dropped.length) {
    for (const entry of presets.CURATED) {
      if (!customIds.has(entry.id.toLowerCase())) reserved.delete(entry.id.toLowerCase());
    }
  }
  for (const id of owned) reserved.delete(id);
  for (const dropped of customs.dropped) {
    if (typeof dropped.id === "string" && storage.safeId(dropped.id)) reserved.add(dropped.id.toLowerCase());
  }
  const options = { customs: customs.entries, owners, reservedIds: [...reserved] };
  const planned = syncLib.mergeCatalogue(presets.CURATED, entries, options);
  for (const entry of planned) {
    if (entry.origin !== "app" || owned.has(entry.id.toLowerCase())) continue;
    owners.push({ id: entry.id, identity: syncLib.settingsIdentity(entry) });
    owned.add(entry.id.toLowerCase());
  }
  if (store && JSON.stringify(owners) !== JSON.stringify(history)) {
    storage.writeJsonAtomic(settingsOwnersFile(), { version: 1, entries: owners }, { validate: validSettingsOwners });
  }
  // Publish the runtime catalogue only after its new bindings are durable.
  presets.setSynced(entries, { ...options, owners });
  const served = new Set(presets.PRESETS.map(entry => entry.id.toLowerCase()));
  const unassigned = [...reserved].filter(id => !served.has(id) && !customIds.has(id));
  if (unassigned.length) log("warn", "Credential pools retained for ownership recovery: " + unassigned.join(", "));
  return { owners, unassigned };
}

function withConfigLocks(fn) {
  return store ? store.withLocks([CUSTOM_PROVIDERS_LOCK, MODEL_OVERRIDES_LOCK], fn) : fn();
}

function syncProviders(options = {}) {
  const result = withConfigLocks(() => syncProvidersLocked(options));
  // Migration takes its own pool locks. Do not acquire those while holding the
  // configuration locks (removal uses the same global lock order).
  result.adopted = 0;
  if (store && !result.error && !result.publicationPending && !result.customsDropped.length &&
      (result.rebuilt || (migrationPending && Date.now() >= migrationRetryAt))) {
    migrationRetryAt = Date.now() + SYNC_INTERVAL_PANEL_MS;
    result.adopted = adoptReplacedPools();
  }
  return result;
}

// The same two locks protect writes, the input snapshot, and manifest publication.
// Settings itself has a separate owner; on read failure retain the last rows.
function syncProvidersLocked(options = {}) {
  const disabled = process.env.PI_KEYPOOL_DISABLE_SYNC === "1";
  const { rows, error } = disabled
    ? { rows: [], error: "sync disabled" }
    : syncLib.readAppProviders(appProviderDbPath());
  const fingerprint = error ? lastSyncFingerprint : syncLib.providerFingerprint(rows, error);
  const customs = readCustomProviders();
  const selections = readModelOverrides();
  const owners = readSettingsOwners();
  const configFingerprint = JSON.stringify([customs.records, customs.dropped, [...selections], owners]);
  const force = Boolean(options.force);
  if (!force && !manifestPublicationPending && lastSync &&
      fingerprint === lastSyncFingerprint && configFingerprint === lastConfigFingerprint) {
    lastSync = { ...lastSync, changed: false, rebuilt: false, error: error || null, at: Date.now() };
    return lastSync;
  }

  if (hostDeclarations === null) {
    hostDeclarations = declarationText(manifestBuilder.readManifestProviders(manifestDir()) || []);
  }
  if (!error) {
    connectedPools = syncLib.connectedPoolIds(rows);
    connectedPoolsAt = Date.now();
  }
  const entries = error ? presets.syncedEntries() : rows.map(syncLib.entryFromRow).filter(Boolean);
  presets.setOverrides(selections);
  const catalogue = setProviderCatalogue(entries, customs, owners);

  // An edit cannot succeed if the freshly read Settings catalogue hides it.
  if (options.expectedCustom) {
    const expected = options.expectedCustom;
    const actual = presets.getPreset(expected.id);
    if (!actual || actual.origin !== "custom" ||
        actual.baseUrl !== expected.baseUrl || actual.apiStyle !== expected.apiStyle) {
      const conflict = new Error("The current Settings catalogue already represents that endpoint; the provider edit was rejected.");
      conflict.code = "CATALOGUE_CONFLICT";
      throw conflict;
    }
  }

  for (const custom of customs.entries) {
    if (!presets.hasPreset(custom.id)) {
      log("warn", `${custom.id}: ${custom.baseUrl} is now configured in PI-Desktop; its separate custom pool is not represented in the catalogue.`);
    }
  }

  let written = { changed: false, providers: null };
  let publicationError = null;
  try {
    written = manifestBuilder.writeManifestIfChanged(manifestDir());
    manifestPublicationPending = false;
  } catch (cause) {
    manifestPublicationPending = true;
    publicationError = cause instanceof Error ? cause.message : String(cause);
    log("warn", `could not rewrite the manifest: ${publicationError}`);
  }
  lastSyncFingerprint = fingerprint;
  lastConfigFingerprint = JSON.stringify([customs.records, customs.dropped, [...selections], store ? catalogue.owners : owners]);
  const declarations = written.providers || presets.manifestProviders();
  lastSync = {
    at: Date.now(),
    synced: entries.length,
    providers: presets.PRESETS.length,
    changed: Boolean(written.changed),
    rebuilt: true,
    adopted: 0,
    skipped: error ? (lastSync?.skipped || []) : syncLib.skippedRows(rows.filter(row => !row || !row.owner_plugin_id)),
    error: error || null,
    fingerprint,
    modelsMerged: syncLib.countAppOnlyModels(presets.CURATED, entries),
    ...registrationCounters(),
    needsReload: !manifestPublicationPending && declarationText(declarations) !== hostDeclarations,
    customs: customs.entries.length,
    customsDropped: customs.dropped,
    unassignedPoolIds: catalogue.unassigned,
    publicationPending: manifestPublicationPending,
    publicationError,
  };
  return lastSync;
}

/* --------------------------------------------------------------- sync cadence */

/**
 * Re-sync on a timer, in the same shape as the probe timer.
 *
 * The panel's own poll also syncs, and that is the cheap path: the fingerprint
 * short-circuits it. This tick covers the time when no panel is open, so a
 * provider added in Settings still reaches the manifest before the next restart.
 */
const SYNC_TICK_MS = 5_000;
const SYNC_INTERVAL_PANEL_MS = 15_000;
const SYNC_INTERVAL_IDLE_MS = 60_000;
/** How recently a panel call must have arrived for the fast cadence to apply. */
const PANEL_OPEN_WINDOW_MS = 30_000;

let syncTimer = null;
let syncCheckedAt = 0;
let panelSeenAt = 0;

/** The panel (or the dock) has called in recently, so it is on screen. */
function panelIsOpen() {
  return panelSeenAt > 0 && Date.now() - panelSeenAt <= PANEL_OPEN_WINDOW_MS;
}

function syncTick() {
  const interval = panelIsOpen() ? SYNC_INTERVAL_PANEL_MS : SYNC_INTERVAL_IDLE_MS;
  const now = Date.now();
  if (now - syncCheckedAt < interval) return;
  syncCheckedAt = now;
  try {
    syncProviders();
  } catch (error) {
    log("warn", `provider sync failed: ${error && error.message}`);
  }
}

function startSyncTimer() {
  if (syncTimer || typeof setInterval !== "function") return;
  syncTimer = setInterval(syncTick, SYNC_TICK_MS);
  if (syncTimer && typeof syncTimer.unref === "function") syncTimer.unref();
}

function stopSyncTimer() {
  if (!syncTimer) return;
  clearInterval(syncTimer);
  syncTimer = null;
}

/**
 * Move the keys of a pool into the id that endpoint uses now.
 *
 * The card for a known endpoint keeps the curated id (see `mergeCatalogue`), so the
 * id is stable — but a pool file may still be named after an id this endpoint used
 * before: `p_<appProviderId>` from a build that derived ids from the app row, or the
 * curated id from when the provider lived on the other side. Anything in a file that
 * is no longer served is unreachable — no card, no credential hook — which is how
 * ten working OpenRouter keys can sit in a file while the pool the operator sees
 * reports zero. Adopt them into the id that is served.
 *
 * Idempotent: it acts only while an unserved file still exists. That file is
 * removed only once every key is present under the surviving id, so an interrupted
 * run leaves the originals recoverable.
 *
 * @returns {number} how many keys were adopted
 */
function adoptReplacedPools() {
  let adopted = 0;
  // Leave a retry scheduled if even the ownership-history read fails.
  migrationPending = true;
  // Never infer a source owner from its filename. Migrate only historical
  // IDs durably assigned to the same original Settings row and destination.
  const history = requireStore().withLock(CUSTOM_PROVIDERS_LOCK, readSettingsOwners);
  migrationPending = false;
  for (const preset of presets.PRESETS) {
    if (preset.origin !== "app") continue;
    const identity = syncLib.settingsIdentity(preset);
    for (const { id: staleId } of history.filter(owner => owner.identity === identity)) {
      if (staleId === preset.id || presets.PRESETS.some(entry => entry.id.toLowerCase() === staleId.toLowerCase())) continue;

      try {
        requireStore().withLocks([staleId, preset.id, CUSTOM_PROVIDERS_LOCK], () => {
          const customs = readCustomProviders();
          if (customs.dropped.length || customs.records.some(record => record.id.toLowerCase() === staleId.toLowerCase())) return;
          const live = readSettingsOwners();
          if (!live.some(owner => owner.id === staleId && owner.identity === identity)) return;
          assertLiveProvider(preset.id);
          if (storage.hasQuarantine(requireStore().file(staleId))) { migrationPending = true; return; }
          const orphan = readPool(staleId);
          if (storage.hasQuarantine(requireStore().file(staleId))) { migrationPending = true; return; }
          const target = readPool(preset.id);
          if (storage.hasQuarantine(requireStore().file(preset.id))) { migrationPending = true; return; }
          let moved = 0;
          let changed = false;
          const transferred = new Set();
          const receipts = target.migrationReceipts || [];
          const known = new Set(receipts.filter(r => r.source === staleId).map(r => r.fingerprint));
          for (const key of orphan.keys) {
            // An opaque identity of the source credential generation, not its
            // mutable health. Persist the receipt in the same destination write.
            const fingerprint = crypto.createHash("sha256").update(JSON.stringify([staleId, key.id, key.createdAt, key.secret])).digest("hex");
            if (known.has(fingerprint)) {
              transferred.add(key.id);
              continue;
            }
            if (receipts.length >= 1024) {
              log("warn", "Migration receipt capacity reached; source keys retained.");
              break;
            }
            try {
              const result = pool.adoptKey(target, key, Date.now());
              receipts.push({ source: staleId, fingerprint });
              known.add(fingerprint);
              transferred.add(key.id);
              if (result.added) moved += 1;
              changed = true;
            } catch (cause) {
              log("warn", `could not adopt ${staleId}/${key.id}: ${cause && cause.message}`);
            }
          }
          if (changed) {
            target.migrationReceipts = receipts;
            writePool(target);
          }
          adopted += moved;
          // Only drain source keys after the destination (including the receipt)
          // is committed. A failed drain or recovered source backup is replay-safe.
          for (const id of transferred) pool.removeKey(orphan, id);
          if (orphan.keys.length === 0) {
            requireStore().remove(staleId);
            // Both the source primary and backup are gone. Release its receipts
            // to avoid exhausting the bounded ledger on future migrations.
            const remaining = receipts.filter(r => r.source !== staleId);
            if (remaining.length !== receipts.length) {
              if (remaining.length) target.migrationReceipts = remaining;
              else delete target.migrationReceipts;
              writePool(target);
            }
          } else {
            migrationPending = true;
            if (transferred.size) writePool(orphan);
          }
          if (moved > 0 || transferred.size > 0) {
            log("warn", `adopted ${moved} key(s) from the replaced ${staleId} pool into ${preset.id}` +
              (orphan.keys.length ? `, ${orphan.keys.length} left in place` : ""));
          }
        });
      } catch (cause) {
        migrationPending = true;
        log("warn", `could not migrate ${staleId} into ${preset.id}: ${cause && cause.message}`);
      }
    }
  }
  return adopted;
}

/* -------------------------------------------------------- custom providers */

/**
 * Providers added from the Key Pool panel.
 *
 * `sync.js` can only see what the app's provider table holds. A provider that
 * exists nowhere but here therefore has to be a third input to the catalogue
 * merge: `overview()` re-syncs on every poll and `presets.setSynced` replaces the
 * whole list, so anything that is not part of the merge is dropped again two
 * seconds after the panel showed it — the card disappears, the keys under that id
 * become unreachable, and nothing is declared to the host.
 *
 * `<dataDir>/providers.json` holds exactly what the form asked for:
 *
 *   [{ id, name, baseUrl, apiStyle, models: [modelId, ...] }]
 *
 * A record that cannot back a pool (unusable id, endpoint or style) is dropped on
 * read and reported in `sync.customsDropped`; one hand-edited line must never
 * throw out of a panel poll. The write goes through the plugin's own store, so it
 * is atomic and serialised against a second panel window.
 */
const CUSTOM_PROVIDERS_FILE = "providers.json";
/** The lock id: `<dir>/providers.json` is locked exactly like a pool file. */
const CUSTOM_PROVIDERS_LOCK = "providers";
/** The four styles the add-provider form offers, and the only ones accepted. */
const CUSTOM_API_STYLES = ["chat_completions", "responses", "anthropic_messages", "google_generative_ai"];
/**
 * The host's provider id rule (`^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`), narrowed to
 * lower case so two ids cannot differ by case alone.
 */
const CUSTOM_PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const RESERVED_PROVIDER_IDS = new Set(["providers", "model-overrides", "settings-pool-owners"]);
/** `MAX_PLUGIN_PROVIDER_MODELS` in the host's manifest validator. */
const MAX_CUSTOM_MODELS = 64;
/** The host's own limit for one model id. */
const MAX_CUSTOM_MODEL_ID = 256;
/** A name is shown in the host's model picker, so it is bounded like one. */
const MAX_CUSTOM_NAME = 60;
/** A ceiling on the file itself: it holds ids and endpoints, nothing else. */
const MAX_CUSTOM_PROVIDERS = 64;

/** Where the operator's own providers are stored. */
function customProvidersFile() {
  return path.join(pluginDataDir || fallbackDataDir(), CUSTOM_PROVIDERS_FILE);
}

/** Model ids as the host accepts them: strings, trimmed, deduped, bounded. */
function customModelIds(values) {
  const ids = [];
  const seen = new Set();
  let dropped = 0;
  for (const value of Array.isArray(values) ? values : []) {
    const id = typeof value === "string"
      ? value.trim()
      : value && typeof value === "object" && !Array.isArray(value) && typeof value.id === "string"
        ? value.id.trim()
        : "";
    if (!id) {
      if (value !== null && value !== undefined && value !== "") dropped += 1;
      continue;
    }
    if (seen.has(id)) continue;
    if (id.length > MAX_CUSTOM_MODEL_ID || ids.length >= MAX_CUSTOM_MODELS) {
      dropped += 1;
      continue;
    }
    seen.add(id);
    ids.push(id);
  }
  return { ids, dropped };
}

/**
 * One stored record → the catalogue entry/**
 * One stored record → the catalogue entry and the record to write back, or the
 * reason it cannot back a pool. The same function validates a request and a file
 * that a person edited, so the rules cannot drift apart.
 */
function normalizeCustomProvider(source) {
  const raw = source && typeof source === "object" && !Array.isArray(source) ? source : {};
  const rawId = raw.id !== undefined ? raw.id : raw.providerId;
  const id = typeof rawId === "string" ? rawId.trim() : "";
  if (!CUSTOM_PROVIDER_ID_PATTERN.test(id)) {
    return {
      id: describeId(id) || "(no id)",
      problem: "the id must start with a lower-case letter and contain only lower-case letters, digits, dashes or underscores (64 characters at most)",
    };
  }
  if (RESERVED_PROVIDER_IDS.has(id)) {
    return { id, problem: "this id is reserved for a Key Pool configuration file" };
  }
  if (raw.baseUrl !== undefined && typeof raw.baseUrl !== "string") {
    return { id, problem: "the base URL must be a string" };
  }
  const baseUrl = (raw.baseUrl || "").trim();
  if (!/^https?:\/\//i.test(baseUrl)) {
    return { id, problem: `the base URL must start with http:// or https:// (got "${describeId(baseUrl)}")` };
  }
  const urlProblem = syncLib.baseUrlProblem(baseUrl);
  if (urlProblem) return { id, problem: `${urlProblem}: the request builder appends /models to this endpoint` };

  if (raw.apiStyle !== undefined && typeof raw.apiStyle !== "string") {
    return { id, problem: "the API style must be a string" };
  }
  const apiStyle = (raw.apiStyle || "").trim();
  if (!CUSTOM_API_STYLES.includes(apiStyle)) {
    return { id, problem: `the API style must be one of ${CUSTOM_API_STYLES.join(", ")}` };
  }
  if (raw.name !== undefined && typeof raw.name !== "string") {
    return { id, problem: "the provider name must be a string" };
  }
  const models = customModelIds(raw.models);
  const name = (raw.name || "").trim().slice(0, MAX_CUSTOM_NAME) || id;
  return {
    id,
    problem: null,
    modelsDropped: models.dropped,
    record: { id, name, baseUrl, apiStyle, models: models.ids },
    entry: {
      id,
      name,
      vendorKey: "custom",
      baseUrl,
      apiStyle,
      category: "Key Pool",
      probePath: "/models",
      models: models.ids.map((modelId) => ({ id: modelId })),
      origin: "custom",
    },
  };
}

/**
 * Read the stored list.
 *
 * Any failure ends in an empty list with a reason, never in a throw: `overview()`
 * runs this on a poll, and a providers file a person edited must not take the
 * panel down. Duplicates are dropped too — the merge keeps one card per endpoint.
 */
function readCustomProviders() {
  const file = customProvidersFile();
  let report;
  try {
    report = storage.readJsonReported(file, undefined, { requireRecoveryAcknowledgement: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log("warn", `${CUSTOM_PROVIDERS_FILE} could not be read: ${reason}`);
    return { entries: [], records: [], dropped: [{ id: CUSTOM_PROVIDERS_FILE, reason }] };
  }
  if (report.source === "backup" || report.source === "empty") {
    log("warn", `${CUSTOM_PROVIDERS_FILE}: ${report.reason || report.source}; using the last recoverable copy`);
  }

  const parsed = report.value;
  const dropped = [];
  if (storage.hasPendingRecovery(file)) {
    dropped.push({
      id: CUSTOM_PROVIDERS_FILE,
      reason: "provider configuration was restored from backup; verify every active destination, then archive providers.json.recovery-pending before using custom keys",
    });
  }
  if (storage.hasQuarantine(file) || report.source === "empty" || report.droppedSave || report.quarantineError || report.restoreError) {
    dropped.push({
      id: CUSTOM_PROVIDERS_FILE,
      reason: "the provider file is corrupt or only partially recovered; repair it before changing provider records",
    });
  }
  if (parsed !== null && parsed !== undefined && !Array.isArray(parsed)) {
    dropped.push({ id: CUSTOM_PROVIDERS_FILE, reason: "the file does not hold a list of providers" });
  }

  const entries = [];
  const records = [];
  const seenIds = new Set();
  const seenUrls = new Set();
  for (const item of Array.isArray(parsed) ? parsed : []) {
    const normalized = normalizeCustomProvider(item);
    if (normalized.problem) {
      dropped.push({ id: normalized.id, reason: normalized.problem });
      continue;
    }
    const endpoint = syncLib.normalizeBaseUrl(normalized.record.baseUrl);
    if (seenIds.has(normalized.record.id) || seenUrls.has(endpoint)) {
      dropped.push({
        id: normalized.id,
        reason: `a second entry for ${normalized.record.id}${seenUrls.has(endpoint) ? ` or ${endpoint}` : ""}`,
      });
      continue;
    }
    seenIds.add(normalized.record.id);
    seenUrls.add(endpoint);
    entries.push(normalized.entry);
    records.push(normalized.record);
  }

  if (dropped.length > 0) {
    log(
      "warn",
      `${CUSTOM_PROVIDERS_FILE}: dropped ${dropped.length} unusable entr${dropped.length === 1 ? "y" : "ies"} ` +
        `(${dropped[0].id}: ${dropped[0].reason})`,
    );
  }
  return { entries, records, dropped };
}

/** Save the list, atomically and under the same lock a pool file uses. */
function customProvidersValid(value) {
  return Array.isArray(value) &&
    value.length <= MAX_CUSTOM_PROVIDERS &&
    value.every((item) =>
      item && typeof item === "object" && !Array.isArray(item) &&
      typeof item.id === "string" &&
      typeof item.name === "string" &&
      typeof item.baseUrl === "string" &&
      typeof item.apiStyle === "string" &&
      Array.isArray(item.models)
    );
}

function writeCustomProvidersUnlocked(records, { skipBackup = false } = {}) {
  return storage.writeJsonAtomic(customProvidersFile(), records, { validate: customProvidersValid, skipBackup });
}

/**
 * The `keypool.addProvider` channel./**
 * The `keypool.addProvider` channel.
 *
 * Persist first, then rebuild the catalogue and the manifest, so the reply is only
 * `ok` when the provider really is pooled and really is declared. `needsReload` is
 * always true: a packaged host drains its provider queue at startup, so nothing
 * added mid-session can reach its Settings list until it reloads.
 */
function addCustomProvider(payload) {
  const normalized = normalizeCustomProvider(payload);
  if (normalized.problem) throw new Error(`That provider cannot be added: ${normalized.problem}.`);
  const { entry, record } = normalized;
  // Existing custom IDs are retained for recovery, but new custom pools may
  // not claim the namespace used for Settings-derived credential files.
  if (entry.id.startsWith("p_")) {
    throw new Error('Provider IDs starting with "p_" are reserved for Settings providers. Choose a different ID.');
  }

  const clash = presets.PRESETS.find(candidate => candidate.id.toLowerCase() === entry.id);
  if (clash) throw new Error(`The id "${entry.id}" already belongs to ${clash.name}. Pick another id.`);
  const endpoint = syncLib.normalizeBaseUrl(entry.baseUrl);
  const sameEndpoint = presets.PRESETS.find((candidate) => syncLib.normalizeBaseUrl(candidate.baseUrl) === endpoint);
  if (sameEndpoint) {
    throw new Error(
      `${sameEndpoint.name} already covers ${entry.baseUrl}, and two declarations on one endpoint show up as ` +
        "two identical providers in Settings. Add the keys to that card instead.",
    );
  }

  requireStore().withLock(CUSTOM_PROVIDERS_LOCK, () => {
    const existing = readCustomProviders();
    if (existing.dropped.length > 0) {
      throw new Error(`Cannot add a provider while ${CUSTOM_PROVIDERS_FILE} contains unreadable or invalid records. Repair that file first; no records were changed.`);
    }
    if (presets.CURATED.some(candidate => candidate.id.toLowerCase() === entry.id) ||
        readSettingsOwners().some(owner => owner.id.toLowerCase() === entry.id) ||
        requireStore().listReservedIds().some(id => id.toLowerCase() === entry.id)) {
      throw new Error(`The id "${entry.id}" is reserved by an existing credential pool. Choose another ID or recover that pool first.`);
    }
    if (existing.records.some((candidate) => candidate.id === entry.id)) {
      throw new Error(`The pool already has a provider with the id "${entry.id}". Pick another id.`);
    }
    if (existing.entries.some((candidate) => syncLib.normalizeBaseUrl(candidate.baseUrl) === endpoint)) {
      throw new Error(`A custom provider already covers ${entry.baseUrl}. Add keys to that provider instead.`);
    }
    writeCustomProvidersUnlocked([...existing.records, record]);
  });

  let publicationError = null;
  try {
    commitCatalogueChange();
  } catch (error) {
    publicationError = error;
  }

  const pooled = presets.getPreset(entry.id);
  if (!pooled || pooled.origin !== "custom" || syncLib.normalizeBaseUrl(pooled.baseUrl) !== endpoint) {
    try {
      requireStore().withLock(CUSTOM_PROVIDERS_LOCK, () => {
        const current = readCustomProviders();
        if (current.dropped.length > 0) {
          throw new Error(`Cannot safely roll back ${entry.id}: ${CUSTOM_PROVIDERS_FILE} is now partially recovered.`);
        }
        const pending = current.records.find(candidate => candidate.id === entry.id);
        if (pending && JSON.stringify(pending) !== JSON.stringify(record)) {
          throw new Error("The provider was changed in another window; the newer record was retained.");
        }
        writeCustomProvidersUnlocked(current.records.filter((candidate) => candidate.id !== entry.id), { skipBackup: true });
      });
    } catch (rollbackError) {
      throw new Error(
        `The provider was not accepted by the catalogue, and its stored record could not be rolled back: ${rollbackError.message || rollbackError}. Repair ${CUSTOM_PROVIDERS_FILE} before retrying.`,
      );
    }
    try {
      commitCatalogueChange();
    } catch (error) {
      throw new Error(`The provider was rolled back, but manifest cleanup is pending: ${error.message || error}`);
    }
    throw new Error("The provider was not added: the current catalogue already represents this endpoint. No hidden record was kept.");
  }
  if (publicationError) throw publicationError;

  log("info", `added custom provider ${pooled.id} (${pooled.baseUrl}, ${pooled.apiStyle})`);
  return {
    providerId: pooled.id,
    name: pooled.name,
    baseUrl: pooled.baseUrl,
    apiStyle: pooled.apiStyle,
    models: pooled.models.map((model) => ({ id: model.id })),
    needsReload: true,
    modelsDropped: normalized.modelsDropped,
  };
}

/* --------------------------------------------------- provider configuration */

/**
 * The operator's model selections, per provider id.
 *
 * `providers.json` can only hold providers this plugin *added*; the model list of
 * a curated or app-provided pool has nowhere to live, and PI-Desktop shows a
 * plugin-declared provider as an account it will not let anyone edit. So a
 * selection gets a file of its own, keyed by provider id, applied after the
 * catalogue merge (`lib/presets.js`) and read again on every rebuild. That is what
 * makes it survive the 2 s `overview()` poll — and what puts it into the rebuilt
 * `manifest.json`, which is what a restart reads.
 *
 * It applies to any origin. Configuring the model list of a provider whose
 * endpoint belongs to the app is the whole point of the file: the app owns the
 * endpoint, the plugin owns which of its models the host may offer.
 */
const MODEL_OVERRIDES_FILE = "model-overrides.json";
/** The lock id: `<dir>/model-overrides.json` is locked exactly like a pool file. */
const MODEL_OVERRIDES_LOCK = "model-overrides";

function modelOverridesFile() {
  return path.join(pluginDataDir || fallbackDataDir(), MODEL_OVERRIDES_FILE);
}

/**
 * Every stored selection, as `providerId → model ids`.
 *
 * A file a person edited must not take the panel down, so an unusable entry is
 * dropped with a log line and the rest is kept — the same rule `providers.json`
 * follows.
 */
function readModelOverrides() {
  const selections = new Map();
  let report;
  try {
    report = storage.readJsonReported(modelOverridesFile());
  } catch (error) {
    log("warn", `${MODEL_OVERRIDES_FILE} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return selections;
  }
  if (report.source === "backup" || report.source === "empty") {
    log("warn", `${MODEL_OVERRIDES_FILE}: ${report.reason || report.source}; starting from no selections`);
  }
  const document = report.value;
  const providers = document && typeof document === "object" && !Array.isArray(document) ? document.providers : null;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return selections;
  for (const [providerId, models] of Object.entries(providers)) {
    const selection = modelsLib.parseSelection(models);
    if (selection.problem) {
      log("warn", `${MODEL_OVERRIDES_FILE}: dropped the selection for ${providerId} (${selection.problem})`);
      continue;
    }
    selections.set(providerId, selection.ids);
  }
  return selections;
}

function readModelOverridesForWrite() {
  const file = modelOverridesFile();
  const report = storage.readJsonReported(file);
  if (storage.hasQuarantine(file) || report.source === "empty" || report.droppedSave || report.quarantineError || report.restoreError) {
    throw new Error(`Cannot safely change provider settings: ${MODEL_OVERRIDES_FILE} is corrupt or only partially recovered. Preserve and repair it before retrying.`);
  }
  if (report.source === "absent" || report.value === null) return new Map();
  const document = report.value;
  if (!document || typeof document !== "object" || Array.isArray(document) ||
      !document.providers || typeof document.providers !== "object" || Array.isArray(document.providers)) {
    throw new Error(`Cannot safely change provider settings: ${MODEL_OVERRIDES_FILE} has an invalid structure.`);
  }
  const selections = new Map();
  for (const [providerId, values] of Object.entries(document.providers)) {
    const parsed = modelsLib.parseSelection(values);
    if (parsed.problem) throw new Error(`Cannot safely change provider settings: the selection for ${providerId} is invalid (${parsed.problem}).`);
    selections.set(providerId, parsed.ids);
  }
  return selections;
}

/** Save them: atomically, under a lock of their own, and never half a file. */
function modelOverridesDocument(selections) {
  const providers = {};
  for (const [providerId, ids] of selections) providers[providerId] = ids.slice();
  return { version: 1, providers };
}

function modelOverridesValid(value) {
  return Boolean(
    value && typeof value === "object" && !Array.isArray(value) &&
    value.version === 1 && value.providers &&
    typeof value.providers === "object" && !Array.isArray(value.providers) &&
    Object.entries(value.providers).every(([id, ids]) =>
      typeof id === "string" && id.length > 0 &&
      Array.isArray(ids) && ids.length > 0 &&
      ids.length <= modelsLib.MAX_SELECTION_MODELS &&
      ids.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= modelsLib.MAX_MODEL_ID_LENGTH)
    )
  );
}

function writeModelOverridesUnlocked(selections, { skipBackup = false } = {}) {
  return storage.writeJsonAtomic(modelOverridesFile(), modelOverridesDocument(selections), { validate: modelOverridesValid, skipBackup });
}

function writeModelOverrides(selections) {
  return requireStore().withLock(MODEL_OVERRIDES_LOCK, () => writeModelOverridesUnlocked(selections));
}

function writeProviderConfigTransactionUnlocked(records, selections, previousRecords, previousSelections, options = {}) {
  try {
    writeCustomProvidersUnlocked(records, options);
    writeModelOverridesUnlocked(selections, options);
  } catch (cause) {
    const rollbackErrors = [];
    try { writeCustomProvidersUnlocked(previousRecords, { skipBackup: true }); }
    catch (error) { rollbackErrors.push(`provider record: ${error.message || error}`); }
    try { writeModelOverridesUnlocked(previousSelections, { skipBackup: true }); }
    catch (error) { rollbackErrors.push(`model selection: ${error.message || error}`); }
    const original = cause instanceof Error ? cause.message : String(cause);
    if (rollbackErrors.length) {
      throw new Error(`Combined provider/model edit failed (${original}); rollback was incomplete: ${rollbackErrors.join("; ")}. Inspect both configuration files before retrying.`);
    }
    throw new Error(`Combined provider/model edit failed (${original}); the previous provider and model settings were restored.`);
  }
}

/**
 * Persist → rebuild → declare, for every channel that changes the catalogue.
 *
 * A write is only half a change: `manifest.json` is what a restart reads, and
 * `sync` is what the panel reports. Both happen here, in this order, so a reply
 * that says `ok` cannot describe a card or a declaration that did not change.
 */
function requirePublished(result) {
  if (result.publicationPending) {
    throw new Error(
      `The provider configuration was saved, but manifest publication failed: ${result.publicationError}. The saved change will be retried automatically on the next sync; do not reload until publication succeeds.`,
    );
  }
  return result;
}

function markPublicationPending(error) {
  manifestPublicationPending = true;
  const message = error instanceof Error ? error.message : String(error);
  lastSync = {
    ...lastSync, needsReload: false, publicationPending: true,
    publicationError: message, at: Date.now(),
  };
  return lastSync;
}

function commitCatalogueChange() {
  let result;
  try {
    result = syncProviders({ force: true });
  } catch (error) {
    result = markPublicationPending(error);
  }
  return requirePublished(result);
}

/**
 * The `keypool.listModels` channel.
 *
 * The host performs inference and this plugin has no API to enumerate a vendor's
 * models, but it does have keys — so it asks the provider itself, with one
 * *enabled* key, on the same authenticated `GET` the health probe uses
 * (`lib/probe.js`, so the credential rules are identical).
 *
 * A failed read is not a failed channel: the answer is then the models this
 * provider already declares, plus a `message` naming what happened. An empty list
 * with no explanation is what an operator cannot act on — and it is
 * indistinguishable from a working provider that offers nothing.
 *
 * No key is ever echoed: not the secret, not its digest, not the header it went
 * out in.
 */
async function listModelsReply(payload) {
  const requested = payload && payload.providerId;
  const preset = presets.getPreset(requested);
  if (!preset) {
    return {
      ok: false,
      error: { code: "unknown_provider", message: `Unknown key pool provider: ${describeId(requested)}` },
    };
  }
  const declared = modelsLib.declaredModelIds(preset);

  let selected = null;
  try {
    // `selectKey` prefers an eligible key and falls back to the soonest-recovering
    // one; either way it only ever returns a key that is enabled.
    selected = pool.selectKey(readAuthorizedPool(preset.id), Date.now()).key;
  } catch (error) {
    log("warn", `could not read the ${preset.id} pool: ${error && error.message}`);
    const recovery = error?.code === "PROVIDER_OWNER_CHANGED";
    return { ok: false, error: {
      code: recovery ? "provider_recovery" : "pool_read_failed",
      message: recovery
        ? "Provider ownership or configuration needs recovery. Refresh the catalogue and verify the destination before using its keys."
        : "The credential pool could not be read. Check its storage and recovery status before retrying.",
    } };
  }
  if (!selected) {
    return {
      ok: false,
      error: {
        code: "no_key",
        message: `${preset.name} has no enabled key, so there is nothing to ask its endpoint with. Add a key on this card first.`,
      },
    };
  }

  const api = hostPi();
  const fetch = api && api.net && typeof api.net.fetch === "function" ? api.net.fetch : null;
  const result = await modelsLib.fetchModels({ preset, secret: selected.secret, fetch });

  if (result.ok) {
    log("info", `${preset.id}: read ${result.models.length} model(s) from the provider`);
    return {
      ok: true,
      data: { providerId: preset.id, models: result.models.map((id) => ({ id })), source: "upstream" },
    };
  }
  if (result.code === "no_base_url" || result.code === "no_key") {
    // Nothing was asked, so there is nothing to fall back *from*: say why.
    return { ok: false, error: { code: result.code, message: result.message } };
  }
  log("info", `${preset.id}: the provider's list could not be read (${result.code}); answering with the declared models`);
  return {
    ok: true,
    data: {
      providerId: preset.id,
      models: declared.map((id) => ({ id })),
      source: "declared",
      message: result.message,
    },
  };
}

/**
 * The `keypool.setModels` channel.
 *
 * The selection applies to *any* origin — `catalogue`, `app` or `custom`. That is
 * the point of the file it is written to: this plugin can configure a model list
 * the app will not let anyone configure.
 *
 * Validation is strict and happens before anything is written: 1..64 ids, each a
 * non-empty trimmed string of at most 256 characters, deduplicated. A refused
 * selection leaves the stored one exactly as it was.
 */
function setProviderModels(payload) {
  const providerId = validateProviderId(payload && payload.providerId);
  const preset = presets.getPreset(providerId);
  const selection = modelsLib.parseSelection(payload && payload.models);
  if (selection.problem) {
    throw new Error(
      `${preset.name}: ${selection.problem}. ${modelsLib.MAX_SELECTION_MODELS} models at most, each a non-empty id of ` +
        `${modelsLib.MAX_MODEL_ID_LENGTH} characters or less; nothing was written.`,
    );
  }

  requireStore().withLock(MODEL_OVERRIDES_LOCK, () => {
    const selections = readModelOverridesForWrite();
    selections.set(providerId, selection.ids);
    writeModelOverridesUnlocked(selections);
  });
  commitCatalogueChange();

  log("info", `${providerId}: ${selection.ids.length} model(s) declared from the panel`);
  return { providerId, models: selection.ids.map((id) => ({ id })), needsReload: true };
}

/** The refusal for a provider this plugin did not add, in each origin's terms. */
function notOursToEdit(preset, action) {
  if (preset.origin === "app") {
    return (
      `${preset.name} is configured in PI-Desktop: its endpoint belongs to the app's Settings, so ` +
      `only the model list can be changed here${action === "remove" ? " — remove the provider in Settings → AI providers" : ""}.`
    );
  }
  return (
    `${preset.name} comes from this plugin's curated catalogue (its endpoint ships in lib/catalogue.json), ` +
    `so the endpoint belongs to the app's Settings and only the model list can be changed here` +
    `${action === "remove" ? " — a curated starter cannot be removed" : " — configure its endpoint in Settings → AI providers"}.`
  );
}

/**
 * The `keypool.updateProvider` channel.
 *
 * Only a provider this plugin added. An `app` row is the app's: two writers on one
 * row is how an endpoint gets reverted under the operator's hands, and the model
 * list — the part that has nowhere else to live — is already handled by
 * `setModels`. A curated entry is worse: its endpoint lives in a shipped JSON file
 * that an update replaces.
 */
function updateCustomProvider(payload) {
  const providerId = validateProviderId(payload && payload.providerId);
  const preset = presets.getPreset(providerId);
  if (preset.origin !== "custom") throw new Error(notOursToEdit(preset, "update"));

  const asked = payload || {};
  const has = key => asked[key] !== undefined;
  if (!["name", "baseUrl", "apiStyle", "models"].some(has)) {
    throw new Error("Nothing to change: send a name, a base URL, an API style or a model list.");
  }

  return withConfigLocks(() => {
    const existing = readCustomProviders();
    if (existing.dropped.length) throw new Error("Cannot edit a provider while its configuration needs repair.");
    const record = existing.records.find(entry => entry.id === providerId);
    if (!record) throw new Error("This provider was removed in another window. Refresh the catalogue.");

    const patch = { ...record };
    for (const key of ["name", "baseUrl", "apiStyle"]) {
      if (has(key)) patch[key] = asked[key];
    }
    if (has("models")) {
      const selection = modelsLib.parseSelection(asked.models);
      if (selection.problem) throw new Error(`That model list cannot be saved: ${selection.problem}.`);
      patch.models = selection.ids;
    }
    const normalized = normalizeCustomProvider(patch);
    if (normalized.problem) throw new Error(`That provider cannot be saved: ${normalized.problem}.`);

    if (has("baseUrl") || has("apiStyle")) {
      const expected = asked.expectedDestination;
      if (!expected || expected.baseUrl !== record.baseUrl || expected.apiStyle !== record.apiStyle) {
        throw new Error("The provider destination must be confirmed against its current settings. Refresh and reopen the edit dialog.");
      }
    }

    const endpoint = syncLib.normalizeBaseUrl(normalized.record.baseUrl);
    const clash = [...presets.PRESETS, ...existing.entries].find(
      candidate => candidate.id !== providerId && syncLib.normalizeBaseUrl(candidate.baseUrl) === endpoint,
    );
    if (clash) throw new Error(`${clash.name} already covers ${normalized.record.baseUrl}.`);

    const nextRecords = existing.records.map(entry => entry.id === providerId ? normalized.record : entry);
    const previousSelections = readModelOverridesForWrite();
    const selections = new Map(previousSelections);
    if (has("models")) {
      selections.set(providerId, normalized.record.models);
      writeProviderConfigTransactionUnlocked(nextRecords, selections, existing.records, previousSelections);
    } else {
      writeCustomProvidersUnlocked(nextRecords);
    }

    let result;
    try {
      result = syncProvidersLocked({ force: true, expectedCustom: normalized.record });
    } catch (error) {
      if (error.code !== "CATALOGUE_CONFLICT") return requirePublished(markPublicationPending(error));
      // The same locks are still held, so no newer writer can be overwritten.
      // Never rotate a rejected endpoint into the recovery backup.
      if (has("models")) {
        writeProviderConfigTransactionUnlocked(existing.records, previousSelections, nextRecords, selections, { skipBackup: true });
      } else {
        writeCustomProvidersUnlocked(existing.records, { skipBackup: true });
      }
      try {
        const restored = syncProvidersLocked({ force: true });
        if (restored.publicationPending) {
          throw new Error(restored.publicationError);
        }
      } catch (cause) {
        markPublicationPending(cause);
        throw new Error(`${error.message} Previous settings were restored; manifest publication remains pending: ${cause.message || cause}.`);
      }
      throw error;
    }
    requirePublished(result);
    log("info", `updated custom provider ${providerId} (${normalized.record.baseUrl}, ${normalized.record.apiStyle})`);
    return { providerId, needsReload: true };
  });
}

/**
 * The `keypool.removeProvider` channel.
 *
 * Only a provider this plugin added — anything else is the app's or the shipped
 * catalogue's.
 *
 * **The pool file is deleted, and only once it holds no keys.** The alternative
 * (delete it with the keys) destroys credentials the operator may still need, and
 * dropping just the record leaves the keys on disk under an id no card can reach
 * — which is exactly the failure this plugin already spends a migration
 * (`adoptReplacedPools`) cleaning up after. So the channel refuses while keys
 * remain and says so, and an empty pool file is removed with its provider.
 */
function removeCustomProvider(payload) {
  const providerId = validateProviderId(payload && payload.providerId);
  const preset = presets.getPreset(providerId);
  if (preset.origin !== "custom") throw new Error(notOursToEdit(preset, "remove"));

  const existing = readCustomProviders();
  if (existing.dropped.length > 0) {
    throw new Error(`Cannot safely remove this provider while ${CUSTOM_PROVIDERS_FILE} contains invalid or unreadable records. Repair that file first; nothing was deleted.`);
  }
  if (!existing.records.some((entry) => entry.id === providerId)) {
    throw new Error(`${describeId(providerId)} is not in ${CUSTOM_PROVIDERS_FILE}, so there is nothing to remove.`);
  }
  const previousSelections = readModelOverridesForWrite();
  const selections = new Map(previousSelections);
  selections.delete(providerId);
  const nextRecords = existing.records.filter((entry) => entry.id !== providerId);

  requireStore().withLocks([providerId, CUSTOM_PROVIDERS_LOCK, MODEL_OVERRIDES_LOCK], () => {
    const currentRecords = readCustomProviders();
    const currentSelections = readModelOverridesForWrite();
    if (currentRecords.dropped.length > 0 ||
        JSON.stringify(currentRecords.records) !== JSON.stringify(existing.records) ||
        JSON.stringify([...currentSelections]) !== JSON.stringify([...previousSelections])) {
      throw new Error("Provider settings changed in another window. Refresh the panel and retry removal; nothing was deleted.");
    }

    requireStore().removeEmpty(providerId);
    writeProviderConfigTransactionUnlocked(nextRecords, selections, currentRecords.records, currentSelections);
  });

  commitCatalogueChange();
  log("info", `removed custom provider ${providerId} and its verified-empty pool`);
  return { providerId, removed: true };
}

/** Enabled keys in one pool; 0 when the pool cannot be read. */
function readyKeyCount(providerId) {
  try {
    return readPool(providerId).keys.filter((key) => key.enabled).length;
  } catch (error) {
    log("warn", `could not read the ${providerId} pool: ${error && error.message}`);
    return 0;
  }
}

/**
 * The `keypool.authStart` channel.
 *
 * A plugin cannot start the host's sign-in: `onProviderOAuth({operation:"login"})`
 * is invoked *by* the host when the operator connects the provider, and this
 * manifest grants no `shell.openExternal` — so there is no flow to drive and no URL
 * to hand back. It also matters that the step is real: the host offers a provider's
 * models only once it holds a credential for it (`isChatProviderReady` needs
 * `hasSecret`), and a pool declares `authKind: "oauth"`, so the one useful, truthful
 * answer is which step is missing and exactly where it happens.
 */
function authStart(providerId) {
  const id = validateProviderId(providerId);
  const preset = presets.getPreset(id);
  const label = preset.name;
  const connections = connectionState();

  if (connections && connections.has(id)) {
    return {
      state: "connected",
      message: `PI-Desktop already holds a credential for ${label}: every request draws the next healthy key from the pool. Nothing left to sign in to.`,
    };
  }

  const route = `Settings → AI providers and press “Connect key pool” on ${label}`;
  if (connections === null) {
    return {
      state: "unsupported",
      message:
        `PI-Desktop's provider table could not be read, so whether it holds a credential for ${label} is unknown. ` +
        `Open ${route} if the model picker does not offer this provider.`,
    };
  }

  const ready = readyKeyCount(id);
  if (ready === 0) {
    return {
      state: "unsupported",
      message:
        `${label} has no enabled key, so there is nothing to connect yet. Paste a key on this card, ` +
        `then open ${route}.`,
    };
  }

  return {
    state: "unsupported",
    message:
      `This plugin cannot start the sign-in itself. Open ${route}: PI-Desktop asks the plugin for the credential, ` +
      `stores it and only then offers this provider's models. ${ready} key${ready === 1 ? "" : "s"} ready in the pool.`,
  };
}

function overview() {
  // A panel poll re-syncs first: the fingerprint makes that one read-only SELECT
  // when nothing changed, and it is the only way a provider added in Settings
  // reaches the catalogue of a plugin that is already running.
  try {
    syncProviders();
  } catch (error) {
    log("warn", `provider sync failed: ${error && error.message}`);
  }
  const now = Date.now();
  // `null` when the provider table cannot be read: unknown, not "not connected".
  const connections = connectionState();
  const rows = presets.PRESETS.map((preset) => {
    let providerPool = null;
    let error = null;
    try {
      providerPool = readPool(preset.id);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    const view = providerPool ? pool.poolView(providerPool, now) : null;
    return {
      providerId: preset.id,
      origin: preset.origin || "catalogue",
      appHasKey: Boolean(preset.appHasKey),
      connected: connections ? connections.has(preset.id) : null,
      name: preset.name,
      vendorKey: preset.vendorKey,
      baseUrl: preset.baseUrl,
      apiStyle: preset.apiStyle,
      models: preset.models.map((model) => model.id),
      strategies: pool.STRATEGIES,
      error,
      // What the reader had to repair to produce this card, or null. `droppedSave`
      // is the file holding a save the `.bak` recovery could not carry over.
      recovery: recoveryNote(preset.id, now),
      pinnedSessions: providerPool ? Object.keys(providerPool.affinity || {}).length : 0,
      pool: view,
    };
  });
  return {
    providers: rows,
    probeSupported: Boolean(
      hostPi() && hostPi().net && typeof hostPi().net.fetch === "function",
    ),
    dataDir: store ? store.dir : null,
    // The stored result is a snapshot; the registration counters are read from the
    // live record, so a host that answers asynchronously settles here instead of
    // leaving "pending" on the panel forever.
    sync: lastSync ? { ...lastSync, ...registrationCounters() } : lastSync,
    limits: {
      maxKeysPerProvider: pool.MAX_KEYS_PER_PROVIDER,
      minSecretLength: pool.MIN_SECRET_LENGTH,
      maxWeight: pool.MAX_WEIGHT,
    },
  };
}

/**
 * A caller-supplied id, bounded for a message.
 *
 * The tools accept an arbitrary string: echoing it whole turned one 100 000-character
 * argument into a 100 000-character tool error, which is a way to spend an agent's
 * context on the input twice.
 */
function describeId(value) {
  const text = String(value ?? "");
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}

function validateProviderId(providerId) {
  if (typeof providerId !== "string" || !presets.hasPreset(providerId)) {
    throw new Error(`Unknown key pool provider: ${describeId(providerId)}`);
  }
  return providerId;
}

/**
 * Add every key in one paste, reporting what was accepted and what was refused.
 *
 * Both add channels funnel through here, so how a batch is split is a property of
 * the plugin rather than of whichever window happens to be open — a panel left
 * open across an update cannot fall back to treating a comma list as one key.
 * A refusal is reported by mask, never by value.
 *
 * One paste is one transaction: the pool is read once, every key is added to it,
 * and it is written once. A read-modify-write per key meant 50 keys cost 50 locks,
 * 50 fsyncs and 50 backups — 1207 ms measured — and a crash mid-paste left half a
 * batch on disk.
 */
function addKeyBatch(providerId, text, options = {}) {
  const batch = pool.parseKeyBatch(text);
  const now = Date.now();
  const label = typeof options.label === "string" ? options.label.trim() : "";
  const added = [];
  const rejected = [];
  if (batch.secrets.length > 0) {
    withProviderLocks(providerId, () => {
      assertLiveProvider(providerId);
      const providerPool = readPool(providerId);
      for (let index = 0; index < batch.secrets.length; index += 1) {
        const secret = batch.secrets[index];
        try {
          const key = pool.addKey(
            providerPool,
            {
              // A batch gets numbered labels; a single key keeps the typed one.
              label: batch.secrets.length > 1 ? `${label || "key"} ${index + 1}` : label,
              secret,
              weight: options.weight,
            },
            now,
          );
          added.push({ id: key.id, label: key.label });
        } catch (error) {
          rejected.push({
            masked: pool.maskSecret(secret),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      // Nothing accepted — a full pool, or every key refused: do not rewrite a file
      // that did not change.
      if (added.length > 0) writePool(providerPool);
    });
  }
  return {
    added,
    rejected,
    duplicates: batch.duplicates,
    truncated: batch.truncated,
    total: batch.secrets.length,
  };
}

/**
 * The audit line for a reveal.
 *
 * A reveal hands key material to the caller, so it is always recorded — but "at
 * the operator's request" is a claim about a person, and the caller has to make
 * it. It used to be written unconditionally, so the panel's old habit of asking
 * for every key on every render put that sentence in the log twice a minute with
 * nobody at the keyboard: the trail described a timer as an operator, which is
 * exactly the line an incident report would quote. `operator: true` is sent by
 * the panel and the dock from the click handler that started the call.
 */
function auditReveal(what, providerId, operator) {
  log(
    "warn",
    operator
      ? `revealed ${what} of ${providerId} at the operator's request`
      : `revealed ${what} of ${providerId} unattended: the caller did not confirm an operator action`,
  );
}

async function onPanelInvoke(channel, payload = {}) {
  // Any panel or dock call counts as "on screen": it also sets the sync cadence.
  panelSeenAt = Date.now();
  try {
    switch (channel) {
      case "keypool.overview":
        return { ok: true, data: overview() };

      case "keypool.sync": {
        // The manual escape hatch. It forces the work even when the fingerprint
        // says nothing moved, so pressing Sync is never a no-op.
        const result = syncProviders({ force: true });
        return {
          ok: true,
          data: {
            ...result,
            providers: presets.PRESETS.map((preset) => ({
              id: preset.id,
              name: preset.name,
              origin: preset.origin || "catalogue",
            })),
          },
        };
      }

      case "keypool.openPanel": {
        // The dock lives in the sidebar and cannot open a panel window itself:
        // `ui.openPanel` is a plugin-process API, so it is proxied through here.
        const api = hostPi();
        if (!api || !api.ui || typeof api.ui.openPanel !== "function") {
          throw new Error("This build cannot open a panel.");
        }
        await api.ui.openPanel();
        return { ok: true };
      }

      case "keypool.addKey": {
        // The single-key channel, still used by a panel window that was opened
        // before the batch channel existed. It splits the value too: such a window
        // sends a comma-joined paste as one "secret", and storing that as a single
        // key is exactly how a whole batch silently became one key.
        const providerId = validateProviderId(payload.providerId);
        const result = addKeyBatch(providerId, payload.secret, {
          label: payload.label,
          weight: payload.weight,
        });
        if (result.total === 0) {
          throw new Error(`A key must be at least ${pool.MIN_SECRET_LENGTH} characters.`);
        }
        if (result.added.length === 0) throw new Error(result.rejected[0].error);
        const extra = result.added.length > 1 ? ` plus ${result.added.length - 1} more from the same paste` : "";
        log("info", `added a key to ${providerId} (${result.added[0].id})${extra}`);
        return {
          ok: true,
          keyId: result.added[0].id,
          added: result.added,
          rejected: result.rejected,
          data: pool.poolView(readPool(providerId), Date.now()),
        };
      }

      case "keypool.addKeys": {
        // One paste, many keys. Both the panel and the dock send the raw text, so
        // this is the only place that decides what separates one key from the next.
        const providerId = validateProviderId(payload.providerId);
        const result = addKeyBatch(providerId, payload.text, {
          label: payload.label,
          weight: payload.weight,
        });
        if (result.total === 0) throw new Error("Paste at least one key.");
        log("info", `added ${result.added.length} of ${result.total} pasted key(s) to ${providerId}`);
        return {
          ok: true,
          data: {
            added: result.added,
            rejected: result.rejected,
            // Reported, not hidden: a repeated or over-long paste is why the count
            // can be lower than what the operator thought they pasted.
            duplicates: result.duplicates,
            truncated: result.truncated,
            pool: pool.poolView(readPool(providerId), Date.now()),
          },
        };
      }

      case "keypool.updateKey": {
        const providerId = validateProviderId(payload.providerId);
        const updated = mutatePool(providerId, (current) =>
          pool.updateKey(current, payload.keyId, payload.patch || {}, Date.now()),
        );
        return {
          ok: true,
          keyId: updated.id,
          data: pool.poolView(readPool(providerId), Date.now()),
        };
      }

      case "keypool.removeKey": {
        const providerId = validateProviderId(payload.providerId);
        mutatePool(providerId, (current) => pool.removeKey(current, payload.keyId));
        log("info", `removed a key from ${providerId}`);
        return { ok: true, data: pool.poolView(readPool(providerId), Date.now()) };
      }

      case "keypool.revealKey": {
        const providerId = validateProviderId(payload.providerId);
        const providerPool = readAuthorizedPool(providerId);
        const key = providerPool.keys.find((entry) => entry.id === String(payload.keyId));
        if (!key) throw new Error("Unknown key.");
        // A secret leaves the pool here. The audit line records that it happened,
        // never the key — and only calls the reveal an operator's request when the
        // caller says a person made it.
        auditReveal(`key ${key.id}`, providerId, payload.operator === true);
        return { ok: true, data: { secret: key.secret } };
      }

      case "keypool.exportKeys": {
        const providerId = validateProviderId(payload.providerId);
        const providerPool = readAuthorizedPool(providerId);
        const lines = providerPool.keys
          .filter((key) => key.enabled)
          .map((key) => `${key.label || key.id}\t${key.secret}`);
        log("warn", `exported ${lines.length} key(s) from ${providerId} at the operator's request`);
        return { ok: true, data: { text: lines.join("\n"), count: lines.length } };
      }

      case "keypool.revealAll": {
        const providerId = validateProviderId(payload.providerId);
        const providerPool = readAuthorizedPool(providerId);
        const secrets = {};
        for (const key of providerPool.keys) secrets[key.id] = key.secret;
        // One audited call per card beats an unlock per row. The log records the
        // request, never a value, and only names an operator when the caller did.
        auditReveal(`${providerPool.keys.length} key(s)`, providerId, payload.operator === true);
        return { ok: true, data: { secrets } };
      }

      case "keypool.setStrategy": {
        const providerId = validateProviderId(payload.providerId);
        if (!pool.isStrategy(payload.strategy)) throw new Error(`Unknown strategy: ${payload.strategy}`);
        mutatePool(providerId, (current) => {
          current.strategy = payload.strategy;
          return current;
        });
        return { ok: true, data: pool.poolView(readPool(providerId), Date.now()) };
      }

      case "keypool.probe": {
        const providerId = validateProviderId(payload.providerId);
        const result = await probeOne(providerId, payload.keyId);
        return { ok: true, data: result };
      }

      case "keypool.reportFailure": {
        // An operator can record a failure the plugin's own probe cannot see,
        // e.g. a 429 that showed up in a conversation.
        const providerId = validateProviderId(payload.providerId);
        mutatePool(providerId, (current) =>
          pool.noteResult(
            current,
            payload.keyId,
            { ok: false, status: payload.status, message: "Reported from the panel" },
            Date.now(),
          ),
        );
        return { ok: true, data: pool.poolView(readPool(providerId), Date.now()) };
      }

      case "keypool.quotaHints": {
        // The header vocabulary this build understands, shown in the panel's help.
        return {
          ok: true,
          data: {
            requestHeaders: [
              "x-ratelimit-limit-requests",
              "x-ratelimit-remaining-requests",
              "x-ratelimit-reset-requests",
              "anthropic-ratelimit-requests-limit",
              "anthropic-ratelimit-requests-remaining",
              "anthropic-ratelimit-requests-reset",
            ],
            tokenHeaders: [
              "x-ratelimit-limit-tokens",
              "x-ratelimit-remaining-tokens",
              "anthropic-ratelimit-tokens-limit",
              "anthropic-ratelimit-tokens-remaining",
            ],
            retryHeaders: ["retry-after", "x-ratelimit-reset"],
            exhausted: ratelimit.looksExhausted,
            selectKey: pool.selectKey,
          },
        };
      }

      // The panel's two calls that used to have no backend: add a provider the app
      // has never heard of, and ask to connect one. Both live above the agent tools
      // section, next to the catalogue they change.
      case "keypool.addProvider":
        return { ok: true, data: addCustomProvider(payload || {}) };

      case "keypool.authStart":
        return { ok: true, data: authStart(payload && payload.providerId) };

      // Provider configuration, the part PI-Desktop's own Settings cannot offer
      // for a provider a plugin declares: its model list, its endpoint when it
      // exists only here, and removing it. `listModels` answers its refusals as
      // `{ error: { code, message } }` — the panel shows the message and uses the
      // code to decide whether there is a declared list to fall back to.
      case "keypool.listModels":
        return listModelsReply(payload || {});

      case "keypool.setModels":
        return { ok: true, data: setProviderModels(payload || {}) };

      case "keypool.updateProvider":
        return { ok: true, data: updateCustomProvider(payload || {}) };

      case "keypool.removeProvider":
        return { ok: true, data: removeCustomProvider(payload || {}) };

      default:
        return { ok: false, error: `unknown channel ${channel}` };
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/* -------------------------------------------------------------- agent tools */

/**
 * The read model behind `keypool_status`.
 *
 * `providerId` narrows the report to one pool — the tool's schema advertises the
 * argument, so it has to mean something. Each pool is read inside its own try:
 * one truncated or hand-edited pool file used to throw out of here and take the
 * whole tool with it, which is the worst possible failure for the tool anyone
 * runs first when the pools misbehave.
 */
function toolStatus(args = {}) {
  const now = Date.now();
  const requested = typeof args.providerId === "string" && args.providerId ? args.providerId : null;
  if (requested) validateProviderId(requested);
  const catalogue = requested ? presets.PRESETS.filter((preset) => preset.id === requested) : presets.PRESETS;
  // Whether the host holds a credential for the pool: keys alone cannot serve.
  const connections = connectionState();

  const providers = catalogue.map((preset) => {
    try {
      const providerPool = readPool(preset.id);
      const view = pool.poolView(providerPool, now);
      return {
        providerId: preset.id,
        connected: connections ? connections.has(preset.id) : null,
        strategy: view.strategy,
        keys: view.total,
        ready: view.ready,
        benched: view.benched,
        nextRecoveryInMs: view.nextRecoveryAt ? Math.max(0, view.nextRecoveryAt - now) : null,
        rows: view.keys.map((row) => ({
          id: row.id,
          label: row.label,
          masked: row.masked,
          state: row.state,
          cooldownInMs: row.cooldownMs || null,
          assigned: row.assignedCount,
          remainingRequests: row.quota.remainingRequests,
          limitRequests: row.quota.limitRequests,
          lastStatus: row.lastOutcome ? row.lastOutcome.status : null,
        })),
        error: null,
      };
    } catch (cause) {
      return {
        providerId: preset.id,
        strategy: null,
        keys: 0,
        ready: 0,
        benched: 0,
        nextRecoveryInMs: null,
        rows: [],
        error: cause instanceof Error ? cause.message : String(cause),
      };
    }
  });
  return { providers };
}

function toolManage(args) {
  const providerId = validateProviderId(args.providerId);
  const action = String(args.action || "");
  switch (action) {
    case "status":
      return toolStatus(args);
    case "enable":
      mutatePool(providerId, (current) =>
        pool.updateKey(current, args.keyId, { enabled: true }, Date.now()),
      );
      return { ok: true, pool: pool.poolView(readPool(providerId), Date.now()) };
    case "disable":
      mutatePool(providerId, (current) =>
        pool.updateKey(current, args.keyId, { enabled: false }, Date.now()),
      );
      return { ok: true, pool: pool.poolView(readPool(providerId), Date.now()) };
    case "resetCooldown":
      mutatePool(providerId, (current) =>
        pool.updateKey(current, args.keyId, { resetCooldown: true }, Date.now()),
      );
      return { ok: true, pool: pool.poolView(readPool(providerId), Date.now()) };
    case "setStrategy":
      if (!pool.isStrategy(args.strategy)) throw new Error(`Unknown strategy: ${args.strategy}`);
      mutatePool(providerId, (current) => {
        current.strategy = args.strategy;
        return current;
      });
      return { ok: true, pool: pool.poolView(readPool(providerId), Date.now()) };
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

/* ------------------------------------------------------------------ lifecycle */

async function onLoad(ctx) {
  await initStore();
  // Each startup, the running host's provider list is the manifest it read before
  // this plugin loaded, and its pending provider queue is drained during startup.
  // So this pass is the only one that can both see the old list and declare the new
  // one: reset what we think the host knows, then declare it below.
  hostDeclarations = null;
  lastRegistration = { available: false, registered: 0, errors: [] };
  // Learn which endpoints this install uses before anything else can ask for one.
  let synced = null;
  try {
    synced = syncProviders({ force: true });
  } catch (error) {
    log("warn", `provider sync failed: ${error && error.message}`);
  }
  // Applying the merged catalogue without a restart, where the host allows it. A
  // failed or missing API is not fatal: the manifest write above is the fallback,
  // and `needsReload` says whether the running host is still on the old list.
  try {
    declareAtLoad();
  } catch (error) {
    log("warn", `could not declare the pool providers: ${error && error.message}`);
  }
  if (synced) {
    log("info", `catalogue: ${presets.PRESETS.length} pool(s), ${synced.synced} synced from the app${synced.changed ? ", manifest rewritten" : ""}`);
  }
  const api = hostPi() || (ctx && ctx.commands ? ctx : null);

  if (api && api.commands && typeof api.commands.register === "function") {
    try {
      await api.commands.register({
        id: "keypool.open",
        title: "Key Pool: Manage API keys",
        keywords: ["key", "keys", "pool", "rotate", "rotation", "quota", "rate limit"],
        category: "Key Pool",
        run: async () => {
          if (api.ui && typeof api.ui.openPanel === "function") {
            await api.ui.openPanel("renderer/index.html");
          }
        },
      });
    } catch (error) {
      log("warn", `could not register the command: ${error && error.message}`);
    }
  }

  if (api && api.agent && typeof api.agent.registerTool === "function") {
    const statusSchema = {
      type: "object",
      additionalProperties: false,
      properties: {
        providerId: { type: "string", description: "Pool provider id, e.g. openai or anthropic." },
      },
    };
    try {
      await api.agent.registerTool({
        name: "keypool_status",
        description:
          "Report the state of the configured API key pools: how many keys each provider holds, which are ready, benched or disabled, whether PI-Desktop holds a credential for the pool (connected), the remaining rate-limit budget the last probe saw, and when the next key recovers. Pass providerId to report one pool only. Read-only; each key appears as a short sha256 digest, so no prefix, suffix or length of any key is ever returned.",
        risk: "low",
        schema: statusSchema,
        execute: async (args) => toolStatus(args || {}),
      });
    } catch (error) {
      log("warn", `could not register keypool_status: ${error && error.message}`);
    }

    try {
      await api.agent.registerTool({
        name: "keypool_manage",
        description:
          "Change key pool state: enable or disable a key, clear a key's cooldown, or switch a provider's rotation strategy (round_robin, least_recently_used, least_used, weighted). Adding or revealing a key is deliberately not possible from a tool — the user enters keys in the Key Pool panel.",
        risk: "medium",
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["providerId", "action"],
          properties: {
            providerId: { type: "string", description: "Pool provider id, e.g. openai." },
            action: {
              type: "string",
              enum: ["status", "enable", "disable", "resetCooldown", "setStrategy"],
            },
            keyId: { type: "string", description: "Key id such as k1; required for key actions." },
            strategy: {
              type: "string",
              enum: pool.STRATEGIES,
              description: "Required for setStrategy.",
            },
          },
        },
        execute: async (args) => toolManage(args || {}),
      });
    } catch (error) {
      log("warn", `could not register keypool_manage: ${error && error.message}`);
    }
  }

  startSyncTimer();
  if (!autoProbeTimer && typeof setInterval === "function") {
    autoProbeTimer = setInterval(() => {
      void autoProbeTick();
    }, AUTO_PROBE_INTERVAL_MS);
    if (autoProbeTimer && typeof autoProbeTimer.unref === "function") autoProbeTimer.unref();
  }

  log("info", `loaded with ${presets.PRESETS.length} pool providers`);
  return { ok: true };
}

async function onUnload() {
  stopSyncTimer();
  if (autoProbeTimer) {
    clearInterval(autoProbeTimer);
    autoProbeTimer = null;
  }
  const api = hostPi();
  if (api && api.commands && typeof api.commands.unregister === "function") {
    try {
      await api.commands.unregister("keypool.open");
    } catch {
      /* unloading anyway */
    }
  }
  if (api && api.agent && typeof api.agent.unregisterTool === "function") {
    for (const name of ["keypool_status", "keypool_manage"]) {
      try {
        await api.agent.unregisterTool(name);
      } catch {
        /* unloading anyway */
      }
    }
  }
}

/**
 * Host hook: return the credential the next request should use.
 *
 * `login` runs when the user connects the provider in Settings; `refresh` runs
 * before each request because every credential is minted one second from expiry.
 */
async function onProviderOAuth(request) {
  await initStore();
  const operation = String((request && request.operation) || "");
  const providerId = String((request && request.providerId) || "");

  if (operation !== "login" && operation !== "refresh") {
    throw new Error(`Unsupported provider operation: ${operation}`);
  }

  // The host may identify the session and say whether the response already
  // started; when it does not, stickiness still keeps a conversation on one key.
  const sessionId = String(
    (request && (request.sessionId || request.sessionKey || request.conversationId)) || "",
  );
  const committed = Boolean(request && request.committed);
  const { preset, key, selection, providerPool } = assignKey(providerId, { sessionId, committed });
  if (operation === "login") {
    log("info", `${preset.id}: connected with ${providerPool.keys.length} key(s) on ${providerPool.strategy}`);
  }
  log(
    "info",
    `${preset.id}: ${operation} → ${key.id}${selection.degraded ? " (degraded: all keys benched)" : ""}`,
  );
  return credentialFor(preset, key, providerPool);
}

module.exports = {
  onLoad,
  onUnload,
  onProviderOAuth,
  onPanelInvoke,
  activate: onLoad,
  deactivate: onUnload,
  // Kept for the verification harness: pure enough to drive from a test.
  __internals: {
    assignKey,
    overview,
    initStore,
    probeOne,
    autoProbeTick,
    addKeyBatch,
    syncProviders,
    declareAtLoad,
    adoptReplacedPools,
    // Read-only handle on the discard counters: "the probe ran" and "the probe
    // changed the pool" are different facts, and only the second is worth alerting on.
    probeDiscards,
    secretFingerprint,
    // The provider-table path and the declaration call, so a test can assert what
    // the tools and the panel actually use instead of guessing at it.
    appProviderDbPath,
    declareToHost,
    // The provider-configuration channels, so the plugin side can be driven
    // without a panel: the model list, the selection, and the two edits that only
    // a provider this plugin added may receive.
    listModels: listModelsReply,
    setModels: setProviderModels,
    updateProvider: updateCustomProvider,
    removeProvider: removeCustomProvider,
    readModelOverrides,
  },
};
