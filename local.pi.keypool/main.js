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

async function initStore() {
  if (store) return store;
  let dir = path.join(__dirname, "data");
  const api = hostPi();
  if (api && api.plugin && typeof api.plugin.getDataPath === "function") {
    try {
      const resolved = await api.plugin.getDataPath();
      if (typeof resolved === "string" && resolved.trim()) dir = resolved.trim();
    } catch (error) {
      log("warn", `could not resolve the plugin data directory: ${error && error.message}`);
    }
  }
  // One bad byte must not take the pool out of service: the reader quarantines a
  // file it cannot parse, falls back to `.bak`, and `reportStorageRepair` says
  // which path was taken.
  store = storage.createStore(dir, { onReport: reportStorageRepair });
  return store;
}

/**
 * `lib/storage.js` repairs an unreadable pool file instead of throwing, so the
 * pool keeps rotating; the path it took is reported here rather than in a UI,
 * because the operator's repair action is the same either way: look at the file
 * names this line prints.
 */
function reportStorageRepair(report) {
  const name = path.basename(report.file);
  const bad = report.quarantined ? path.basename(report.quarantined) : null;
  if (report.source === "backup") {
    log(
      "warn",
      `${name} could not be parsed (${report.reason}); recovered from ${path.basename(report.backup)}` +
        (bad ? `, the bad copy is ${bad}` : ""),
    );
    return;
  }
  log(
    "warn",
    `${name} could not be parsed (${report.reason}) and there is no usable backup; starting from an empty pool` +
      (bad ? `, the bad copy is ${bad}` : ""),
  );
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
function mutatePool(providerId, mutator) {
  return requireStore().withLock(providerId, () => {
    const providerPool = readPool(providerId);
    const result = mutator(providerPool);
    writePool(providerPool);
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
function assignKey(providerId, options = {}) {
  return requireStore().withLock(providerId, () => assignKeyLocked(providerId, options));
}

function assignKeyLocked(providerId, options) {
  const preset = presets.getPreset(providerId);
  if (!preset) throw new Error(`Unknown key pool provider: ${providerId}`);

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
    throw new Error(
      `${preset.name}: the key serving this session became unavailable. Retry to continue on another key.`,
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
    throw new Error(`${preset.name}: all enabled keys are unavailable or in cooldown. Wait for recovery or inspect the Key Pool panel.`);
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
const probeDiscards = { secret_changed: 0, key_removed: 0, outcome_changed: 0 };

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
  const preset = presets.getPreset(providerId);
  if (!preset) throw new Error(`Unknown key pool provider: ${providerId}`);
  const api = hostPi();
  const fetch = api && api.net && typeof api.net.fetch === "function" ? api.net.fetch.bind(api.net) : null;

  const providerPool = readPool(providerId);
  const targets = keyId ? [pool.findKey(providerPool, keyId)].filter(Boolean) : providerPool.keys.slice();
  if (targets.length === 0) return { ok: true, probed: 0, results: [] };

  const results = [];
  let latest = providerPool;
  for (const target of targets) {
    // Re-read between probes: an earlier probe in this run may have run for
    // seconds, and the operator may have added, replaced or removed a key.
    const key = pool.findKey(readPool(providerId), target.id);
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
      cooldownUntil: key.cooldownUntil,
      backoffLevel: key.backoffLevel,
      outcome: JSON.stringify(key.lastOutcome ?? null),
    };

    const result = await probeLib.probeKey({ preset, secret: key.secret, fetch });

    let applied = false;
    let discarded = null;
    let currentPenalty = null;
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
    });

    if (discarded) {
      probeDiscards[discarded] += 1;
      // Recorded, not silent: "the probe was discarded" and "the key is healthy"
      // look identical in the pool, and only one of them is a fact.
      const why =
        discarded === "key_removed"
          ? "the key was removed while the probe was in flight"
          : discarded === "secret_changed"
            ? "its secret was replaced while the probe was in flight"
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
      for (const key of stale.slice(0, budget)) {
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

function appProviderDbPath() {
  // Overridable so tests never read the real provider table.
  if (globalThis.pi?.app?.runtime === "workbench") {
    return path.join(globalThis.pi.plugin.getDataPath(), "pi.sqlite");
  }
  return process.env.PI_KEYPOOL_PROVIDER_DB || path.join(os.homedir(), ".pi-desktop", "pi.sqlite");
}

/**
 * Mirror the providers configured in PI-Desktop into the pool catalogue.
 *
 * This is what makes a hand-added custom provider poolable with no code change:
 * sync rebuilds the manifest's provider block, the host's dev watcher reloads
 * the plugin from it, and the new provider appears in Settings and in the dock.
 * The write is skipped when the block is unchanged, so this cannot loop.
 */
let lastSync = null;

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

function syncProviders() {
  // Tests and offline runs opt out: sync reads the real provider table.
  if (process.env.PI_KEYPOOL_DISABLE_SYNC === "1") {
    lastSync = {
      at: Date.now(),
      synced: 0,
      providers: presets.PRESETS.length,
      changed: false,
      adopted: 0,
      skipped: [],
      error: "sync disabled",
    };
    return lastSync;
  }
  const { rows, error } = syncLib.readAppProviders(appProviderDbPath());
  // Reuse the rows already in hand rather than reading the table twice.
  connectedPools = error ? null : syncLib.connectedPoolIds(rows);
  connectedPoolsAt = Date.now();
  const entries = rows.map(syncLib.entryFromRow).filter(Boolean);
  // Keep the curated starter set alongside the app's providers: the host does
  // not delete provider rows a plugin stops declaring, so trimming the manifest
  // would leave orphan "key pool" entries in Settings. The panel and dock show
  // your configured providers first and collapse the starters instead.
  presets.setSynced(entries);
  // A curated pool the app's own provider replaced is no longer served, so any keys
  // already under that id would be stranded. Rescue them before anything reads the
  // catalogue (the panel, the dock and the credential hook all come after this).
  const adopted = adoptReplacedPools();
  let written = { changed: false };
  try {
    written = manifestBuilder.writeManifestIfChanged(__dirname);
  } catch (cause) {
    log("warn", `could not rewrite the manifest: ${cause && cause.message}`);
  }
  lastSync = {
    at: Date.now(),
    synced: entries.length,
    providers: presets.PRESETS.length,
    changed: Boolean(written.changed),
    // Keys rescued from a curated pool that one of the app's providers replaced.
    adopted,
    // This plugin's own provider rows are not interesting to skip-report.
    skipped: syncLib.skippedRows(rows.filter((row) => !row || !row.owner_plugin_id)),
    error: error || null,
  };
  return lastSync;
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
  const curatedByUrl = new Map();
  for (const entry of presets.CURATED) {
    const key = syncLib.normalizeBaseUrl(entry.baseUrl);
    if (key && !curatedByUrl.has(key)) curatedByUrl.set(key, entry);
  }

  for (const preset of presets.PRESETS) {
    if (preset.origin !== "app") continue;

    // Every id this endpoint has been stored under: the one derived from the app's
    // provider row, then the curated one.
    const candidates = [];
    if (preset.appProviderId) {
      const derived = syncLib.poolIdForRow({ id: preset.appProviderId });
      if (derived) candidates.push(derived);
    }
    const curated = curatedByUrl.get(syncLib.normalizeBaseUrl(preset.baseUrl));
    if (curated) candidates.push(curated.id);

    for (const staleId of candidates) {
      if (staleId === preset.id) continue;
      // Still served in its own right (another card owns it): not ours to drain.
      if (presets.hasPreset(staleId)) continue;

      try {
        requireStore().withLocks([staleId, preset.id], () => {
          const orphan = readPool(staleId);
          const target = readPool(preset.id);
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
          } else if (transferred.size) {
            writePool(orphan);
          }
          if (moved > 0 || transferred.size > 0) {
            log("warn", `adopted ${moved} key(s) from the replaced ${staleId} pool into ${preset.id}` +
              (orphan.keys.length ? `, ${orphan.keys.length} left in place` : ""));
          }
        });
      } catch (cause) {
        log("warn", `could not migrate ${staleId} into ${preset.id}: ${cause && cause.message}`);
      }
    }
  }
  return adopted;
}

function overview() {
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
    sync: lastSync,
    limits: {
      maxKeysPerProvider: pool.MAX_KEYS_PER_PROVIDER,
      minSecretLength: pool.MIN_SECRET_LENGTH,
      maxWeight: pool.MAX_WEIGHT,
    },
  };
}

function validateProviderId(providerId) {
  if (typeof providerId !== "string" || !presets.hasPreset(providerId)) {
    throw new Error(`Unknown key pool provider: ${providerId}`);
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
 */
function addKeyBatch(providerId, text, options = {}) {
  const batch = pool.parseKeyBatch(text);
  const now = Date.now();
  const label = typeof options.label === "string" ? options.label.trim() : "";
  const added = [];
  const rejected = [];
  for (let index = 0; index < batch.secrets.length; index += 1) {
    const secret = batch.secrets[index];
    try {
      const key = mutatePool(providerId, (current) =>
        pool.addKey(
          current,
          {
            // A batch gets numbered labels; a single key keeps the typed one.
            label: batch.secrets.length > 1 ? `${label || "key"} ${index + 1}` : label,
            secret,
            weight: options.weight,
          },
          now,
        ),
      );
      added.push({ id: key.id, label: key.label });
    } catch (error) {
      rejected.push({
        masked: pool.maskSecret(secret),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    added,
    rejected,
    duplicates: batch.duplicates,
    truncated: batch.truncated,
    total: batch.secrets.length,
  };
}

async function onPanelInvoke(channel, payload = {}) {
  try {
    switch (channel) {
      case "keypool.overview":
        return { ok: true, data: overview() };

      case "keypool.sync": {
        // Also the escape hatch when a provider was added while the plugin was
        // already running: sync, then the dev watcher reloads the manifest.
        const result = syncProviders();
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
        const providerPool = readPool(providerId);
        const key = providerPool.keys.find((entry) => entry.id === String(payload.keyId));
        if (!key) throw new Error("Unknown key.");
        // The one place a secret leaves the pool: an explicit click. The audit line
        // records that it happened without ever containing the key.
        log("warn", `revealed ${providerId}/${key.id} at the operator's request`);
        return { ok: true, data: { secret: key.secret } };
      }

      case "keypool.exportKeys": {
        const providerId = validateProviderId(payload.providerId);
        const providerPool = readPool(providerId);
        const lines = providerPool.keys
          .filter((key) => key.enabled)
          .map((key) => `${key.label || key.id}\t${key.secret}`);
        log("warn", `exported ${lines.length} key(s) from ${providerId} at the operator's request`);
        return { ok: true, data: { text: lines.join("\n"), count: lines.length } };
      }

      case "keypool.revealAll": {
        const providerId = validateProviderId(payload.providerId);
        const providerPool = readPool(providerId);
        const secrets = {};
        for (const key of providerPool.keys) secrets[key.id] = key.secret;
        // One audited call per card beats an unlock per row. The log records the
        // request, never a value.
        log("warn", `revealed ${providerPool.keys.length} key(s) of ${providerId} at the operator's request`);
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
  // Learn which endpoints this install uses before anything else can ask for one.
  try {
    const synced = syncProviders();
    log("info", `catalogue: ${presets.PRESETS.length} pool(s), ${synced.synced} synced from the app${synced.changed ? ", manifest rewritten" : ""}`);
  } catch (error) {
    log("warn", `provider sync failed: ${error && error.message}`);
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
          "Report the state of the configured API key pools: how many keys each provider holds, which are ready, benched or disabled, whether PI-Desktop holds a credential for the pool (connected), the remaining rate-limit budget the last probe saw, and when the next key recovers. Pass providerId to report one pool only. Read-only; never returns key material.",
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
    adoptReplacedPools,
    // Read-only handle on the discard counters: "the probe ran" and "the probe
    // changed the pool" are different facts, and only the second is worth alerting on.
    probeDiscards,
    secretFingerprint,
  },
};
