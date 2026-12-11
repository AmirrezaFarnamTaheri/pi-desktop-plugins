/**
 * Usage Dashboard — a native PI-Desktop usage board built on the official
 * read-only usage contract (`pi.usage.listTurns`, host PR #503).
 *
 * The panel bridge is read-only, so — exactly like the data-channel pattern
 * this repo established — the plugin process is the only side that talks to
 * the host. It walks the full history in 365-day windows, aggregates the
 * turns into a cube and publishes the cube through plugin settings:
 *
 *   usageCube    the aggregated cube the panel filters and renders locally
 *   cubeStamp    the revision of that cube, so the panel can poll a few
 *                hundred bytes instead of re-reading the whole blob
 *   scanState    whether a walk is running / finished / failed / unsupported
 *
 * The panel reads the stamp through `onPanelInvoke` ("usage.stamp" /
 * "usage.cube"), the channel the rest of this repo's plugins use, and falls
 * back to `plugin.getSettings` only when the host does not route it.
 *
 * This plugin covers PI-Desktop's native usage only, through the formal
 * contract. It never reads message text, transcript files or any host
 * database directly, never touches the network, and writes nothing outside
 * its own plugin settings.
 */

const { createAccumulator, isCube, normalizeTurn } = require("./lib/aggregate");

const DAY_MS = 86_400_000;
/** One walk window, the widest the contract allows. */
const WINDOW_DAYS = 365;
/**
 * Consecutive empty windows that end the walk. One empty window is ordinary
 * history (a gap of more than a year between conversations) and must not
 * truncate everything older; two in a row is the end.
 */
const EMPTY_WINDOWS_TO_STOP = 2;
/** Bound on the walk; a lying host must not keep it going forever. */
const MAX_WINDOWS = 8;
/** Pages per window; a host that never drops its cursor must not spin forever. */
const MAX_PAGES_PER_WINDOW = 64;
/** Contract maximum page size — fewest round trips per window. */
const PAGE_LIMIT = 500;
/** The contributed view this plugin opens. */
const VIEW_ID = "usageDashboard";
/** Panel channels served by `onPanelInvoke`. */
const STAMP_CHANNEL = "usage.stamp";
const CUBE_CHANNEL = "usage.cube";

let walking = null;
/** Fallback revision counter for a host that cannot read its own settings. */
let revisionCounter = 0;

/* ---------------------------------------------------------------- scanning */

/** The host feature this plugin is built on; absent in older builds. */
function listTurnsApi() {
  const usage = globalThis.pi?.usage;
  return typeof usage?.listTurns === "function" ? usage.listTurns.bind(usage) : null;
}

/**
 * Validate one `listTurns` page and normalise its cursor. The documented
 * contract is `{turns, nextCursor}`; a bare array of turns is accepted too,
 * because that is what the repo's reference host answers (`pihost/host.cjs`
 * returns `options.turns || []`) and what the host simulator stubs return.
 * Everything else — null, a string, an object without a `turns` array — is an
 * unreadable page and is reported as `INVALID_RESPONSE` instead of being read
 * as an empty history, which would publish an empty board and look like
 * "no usage" when the truth is "could not read".
 */
function readPage(response) {
  if (Array.isArray(response)) return { turns: response, nextCursor: null };
  const page = response && typeof response === "object" ? response : null;
  if (!page || !Array.isArray(page.turns)) {
    const shape = response === null ? "null" : typeof response;
    const error = new Error(
      `usage.listTurns returned an unrecognised page (expected { turns: [...], nextCursor }); refusing to publish an empty board. Received ${shape}.`,
    );
    error.code = "INVALID_RESPONSE";
    throw error;
  }
  const nextCursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : null;
  return { turns: page.turns, nextCursor };
}

/**
 * One macrotask turn. Between windows the walk hands the event loop back, so a
 * rescan of a 60 000-turn history no longer blocks the plugin process for the
 * whole walk (it used to be one synchronous second on the load path).
 */
function yieldToLoop() {
  return new Promise((resolve) => {
    if (typeof setImmediate === "function") setImmediate(resolve);
    else setTimeout(resolve, 0);
  });
}

/** Oldest usable timestamp among the turns, or null for an empty history. */
function coverageStart(turns) {
  let oldest = null;
  for (const turn of turns) {
    if (!(turn.endedAt > 0)) continue;
    if (oldest === null || turn.endedAt < oldest) oldest = turn.endedAt;
  }
  return oldest;
}

/**
 * Walk the whole history backwards from `nowMs` in 365-day windows:
 * the next window ends one millisecond before the previous one began, each
 * window pages by cursor until the host reports `nextCursor: null`, and two
 * consecutive empty windows prove there is nothing older to find. A turnId
 * set dedupes across window boundaries, since an inclusive-endpoint window
 * can re-serve a turn whose `endedAt` sits exactly on the seam.
 *
 * Both loops are bounded. A bound that stops the walk early is reported as a
 * truncation, not thrown, because the turns read before it are real: the
 * caller publishes them and the panel says the board is partial. Two cases
 * still fail loudly: a host that lies (a cursor that does not advance, an
 * unreadable page, or a page cap reached on 64 cursors that never delivered a
 * single turn) and a host that keeps handing out cursors over an empty window.
 *
 * `onWindowDone` is awaited, which is what lets the caller aggregate one
 * window at a time instead of re-normalising the whole history at the end.
 */
async function collectTurns(listTurns, nowMs, onWindowDone) {
  const seen = new Set();
  const turns = [];
  let toMs = nowMs;
  let windowsWalked = 0;
  let emptyWindows = 0;
  let truncated = false;
  let truncation = null;
  let stalled = null;
  let ended = "windows";

  for (let window = 0; window < MAX_WINDOWS; window += 1) {
    const fromMs = toMs - (WINDOW_DAYS * DAY_MS - 1);
    let cursor = null;
    let pagesWalked = 0;
    let rowsInWindow = 0;
    let pageCapped = false;
    const windowTurns = [];

    for (;;) {
      if (pagesWalked >= MAX_PAGES_PER_WINDOW) {
        pageCapped = true;
        break;
      }
      // `cursor` is only sent once the host has handed one back: the contract
      // calls it opaque, and a present-but-undefined key is still a key.
      const query = { fromMs, toMs, limit: PAGE_LIMIT };
      if (cursor) query.cursor = cursor;
      const page = readPage(await listTurns(query));
      pagesWalked += 1;

      for (const raw of page.turns) {
        rowsInWindow += 1;
        const turn = normalizeTurn(raw);
        if (seen.has(turn.turnId)) continue;
        seen.add(turn.turnId);
        turns.push(turn);
        windowTurns.push(turn);
      }

      if (!page.nextCursor) break;
      if (page.nextCursor === cursor) {
        throw new Error(
          `usage.listTurns repeated the cursor "${cursor}" without advancing; stopping the walk instead of looping forever.`,
        );
      }
      cursor = page.nextCursor;
    }

    windowsWalked += 1;
    if (onWindowDone) {
      await onWindowDone({ windowsWalked, turnsFound: turns.length, turns: windowTurns });
    }

    if (pageCapped) {
      truncated = true;
      ended = "pages";
      truncation = `usage.listTurns still returned a cursor after ${MAX_PAGES_PER_WINDOW} pages in one window; this board covers only the turns read before that bound.`;
      if (rowsInWindow === 0) {
        // Nothing came out of the capped window at all: 64 cursors that never
        // delivered a turn is the same lie as a cursor that does not advance,
        // just slower. There is no partial board to defend here, so the walk
        // fails loudly and names the page bound it stopped at.
        stalled = `usage.listTurns handed back ${MAX_PAGES_PER_WINDOW} pages of empty rows in one window while still returning a cursor; the page bound (${MAX_PAGES_PER_WINDOW} per window) stopped this walk because the cursor never delivered a turn.`;
      }
      break;
    }

    if (rowsInWindow === 0) {
      emptyWindows += 1;
      if (emptyWindows >= EMPTY_WINDOWS_TO_STOP) {
        ended = "history";
        break;
      }
    } else {
      emptyWindows = 0;
    }

    toMs = fromMs - 1;
    await yieldToLoop();
  }

  const complete = ended === "history";
  if (!complete && !truncated) {
    truncated = true;
    truncation = `usage history is older than the ${MAX_WINDOWS} windows (${MAX_WINDOWS * WINDOW_DAYS} days) this walk covers; this board is partial.`;
  }

  return {
    turns,
    windowsWalked,
    complete,
    truncated,
    truncation,
    stalled,
    coverageFrom: coverageStart(turns),
  };
}

/** The next value for `cubeStamp.revision`; monotonic across restarts. */
async function nextRevision() {
  let previous = 0;
  if (typeof pi.plugin?.getSettings === "function") {
    try {
      previous = Number((await pi.plugin.getSettings())?.cubeStamp?.revision) || 0;
    } catch {
      previous = 0;
    }
  }
  revisionCounter = Math.max(previous, revisionCounter) + 1;
  return revisionCounter;
}

/**
 * Rescan and publish. Concurrent callers share one walk: the load hook and
 * the open command both want the same fresh cube, not two of them.
 */
function refreshCube(reason = "manual") {
  if (walking) return walking;
  walking = (async () => {
    const startedAt = Date.now();
    try {
      const listTurns = listTurnsApi();
      if (!listTurns) {
        // Older host without the contract: say so instead of showing an empty
        // board that reads as "no usage", which would be a lie.
        await pi.plugin.setSettings({
          scanState: {
            status: "unsupported",
            startedAt,
            finishedAt: Date.now(),
            reason,
            message:
              "This PI-Desktop build does not expose pi.usage.listTurns yet. Update the app, then run Usage Dashboard: Open again.",
          },
        });
        return null;
      }

      await pi.plugin.setSettings({
        scanState: { status: "scanning", startedAt, reason, windowsWalked: 0, turnsFound: 0 },
      });

      // One normalisation per turn: `collectTurns` hands back each window's
      // turns already normalised and the accumulator adds them untouched, so
      // the old second pass over the whole history is gone.
      const accumulator = createAccumulator(startedAt);
      const walk = await collectTurns(listTurns, startedAt, async (progress) => {
        for (const turn of progress.turns) accumulator.add(turn);
        await pi.plugin
          .setSettings({
            scanState: {
              status: "scanning",
              startedAt,
              reason,
              windowsWalked: progress.windowsWalked,
              turnsFound: progress.turnsFound,
            },
          })
          .catch(() => undefined);
      });

      const cube = accumulator.finish();
      cube.scan = {
        reason,
        windowsWalked: walk.windowsWalked,
        turnsScanned: walk.turns.length,
        durationMs: Date.now() - startedAt,
        complete: walk.complete,
        truncated: walk.truncated,
        truncation: walk.truncation,
        coverageFrom: walk.coverageFrom,
      };

      // A stalled walk (cursors that never deliver a turn) is reported loudly,
      // but never at the price of an empty board: with nothing read there is
      // nothing to publish, and an empty cube would replace a good previous
      // one with "Nothing counted yet".
      if (walk.stalled && walk.turns.length === 0) throw new Error(walk.stalled);

      const revision = await nextRevision();
      await pi.plugin.setSettings({
        usageCube: cube,
        cubeStamp: {
          revision,
          generatedAt: cube.generatedAt,
          turns: cube.cards.turnCount,
          complete: walk.complete,
          truncated: walk.truncated,
          coverageFrom: walk.coverageFrom,
        },
        scanState: {
          status: "ready",
          startedAt,
          finishedAt: Date.now(),
          reason,
          windowsWalked: walk.windowsWalked,
          turnsFound: walk.turns.length,
          complete: walk.complete,
          truncated: walk.truncated,
          coverageFrom: walk.coverageFrom,
          ...(walk.truncated ? { message: walk.truncation } : {}),
        },
      });
      if (walk.stalled) {
        // The partial board is published first — the turns read before the
        // bound are real — and only then does the walk report the cursor that
        // never delivered a turn, so nothing already read is thrown away.
        throw new Error(walk.stalled);
      }
      return cube;
    } catch (error) {
      await pi.plugin
        .setSettings({
          scanState: {
            status: "failed",
            startedAt,
            finishedAt: Date.now(),
            reason,
            message: String(error?.message || error),
          },
        })
        .catch(() => undefined);
      throw error;
    } finally {
      walking = null;
    }
  })();
  return walking;
}

/* ----------------------------------------------------------- panel channels */

/** The plugin's own settings, or an empty object on a host that refuses. */
async function settingsSnapshot() {
  if (typeof pi.plugin?.getSettings !== "function") return {};
  try {
    return (await pi.plugin.getSettings()) || {};
  } catch {
    return {};
  }
}

/** The stamp the panel polls: revision + scan state, never the cube. */
async function stampPayload(withCube) {
  const settings = await settingsSnapshot();
  const stamp = settings.cubeStamp && typeof settings.cubeStamp === "object" ? settings.cubeStamp : null;
  const payload = {
    ok: true,
    revision: stamp && Number.isFinite(Number(stamp.revision)) ? Number(stamp.revision) : null,
    scanState: settings.scanState || null,
    complete: stamp ? stamp.complete !== false : null,
    coverageFrom: stamp && Number.isFinite(Number(stamp.coverageFrom)) ? Number(stamp.coverageFrom) : null,
  };
  if (withCube) payload.cube = isCube(settings.usageCube) ? settings.usageCube : null;
  return payload;
}

/**
 * The panel's data channel. The panel bridge is read-only, so this is the only
 * way it can ask for data at all — and splitting it in two is what keeps a
 * 1.5 s poll from re-reading a 39 KB cube:
 *
 *   usage.stamp   revision + scan state (~200 bytes)
 *   usage.cube    the same stamp plus the published cube
 *
 * Failures come back as `{ ok: false, message }` instead of a rejection, the
 * way the rest of this repo's panel channels behave.
 */
async function onPanelInvoke(channel, payload) {
  try {
    if (channel === STAMP_CHANNEL) return await stampPayload(false);
    if (channel === CUBE_CHANNEL) return await stampPayload(true);
    return { ok: false, code: "UNSUPPORTED", message: `unknown channel: ${String(channel)}` };
  } catch (error) {
    return { ok: false, code: "ERROR", message: String(error?.message || error) };
  }
}

/* --------------------------------------------------------------- lifecycle */

/** Open the panel on this plugin's contributed view and walk behind it. */
async function openView() {
  // Open now, walk behind it: the panel renders the previous cube and
  // switches to the fresh one as soon as it lands in settings.
  await pi.ui.openPanel({ viewId: VIEW_ID, title: "Usage Dashboard" });
  void refreshCube("command").catch((error) => notifyWalkFailure(error));
}

async function onLoad() {
  await pi.commands.register({
    id: "usageDashboard.open",
    title: "Usage Dashboard: Open",
    keywords: ["usage", "tokens", "stats", "dashboard"],
    category: "Productivity",
    run: openView,
  });

  void refreshCube("load").catch(() => undefined);
}

/* ------------------------------------------------------------- notification */

/**
 * Best-effort failure toast, gated on the manifest's own permission list: a
 * host that does not grant `notify` is never asked. `scanState` carries the
 * same message for the panel either way, so nothing is lost when it is silent.
 */
function notifyWalkFailure(error) {
  let declared = null;
  try {
    const manifest = pi.plugin?.getManifest?.();
    if (manifest && Array.isArray(manifest.permissions)) declared = manifest.permissions;
  } catch {
    declared = null;
  }
  if (declared && !declared.includes("notify")) return;

  try {
    const message = `Usage Dashboard walk failed: ${error?.message || error}`;
    const shown = pi.ui?.showToast?.(message, "warn");
    if (shown && typeof shown.then === "function") shown.then(undefined, () => undefined);
  } catch {
    // Silent by design: the failure is already published through scanState.
  }
}

async function onUnload() {
  await pi.commands.unregister("usageDashboard.open");
}

module.exports = {
  onLoad,
  onUnload,
  onPanelInvoke,
  __test: {
    collectTurns,
    isCube,
    normalizeTurn,
    openView,
    readPage,
    refreshCube,
    DAY_MS,
    EMPTY_WINDOWS_TO_STOP,
    MAX_PAGES_PER_WINDOW,
    MAX_WINDOWS,
    PAGE_LIMIT,
    VIEW_ID,
    WINDOW_DAYS,
  },
};
