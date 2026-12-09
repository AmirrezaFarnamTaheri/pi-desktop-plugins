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
 *   scanState    whether a walk is running / finished / failed / unsupported
 *
 * This plugin covers PI-Desktop's native usage only, through the formal
 * contract. It never reads message text, transcript files or any host
 * database directly, never touches the network, and writes nothing outside
 * its own plugin settings.
 */

const { aggregateCube, isCube, normalizeTurn } = require("./lib/aggregate");

const DAY_MS = 86_400_000;
/** One walk window, the widest the contract allows. */
const WINDOW_DAYS = 365;
/** A window with zero turns ends the walk; this cap bounds a lying host. */
const MAX_WINDOWS = 8;
/** Pages per window; a host that never drops its cursor must not spin forever. */
const MAX_PAGES_PER_WINDOW = 64;
/** Contract maximum page size — fewest round trips per window. */
const PAGE_LIMIT = 500;

let walking = null;

/* ---------------------------------------------------------------- scanning */

/** The host feature this plugin is built on; absent in older builds. */
function listTurnsApi() {
  const usage = globalThis.pi?.usage;
  return typeof usage?.listTurns === "function" ? usage.listTurns.bind(usage) : null;
}

/**
 * Validate one `listTurns` page and normalise its cursor. The contract is
 * `{turns, nextCursor}`; anything else is reported instead of being read as
 * an empty history, which would publish an empty board and look like "no usage".
 */
function readPage(response) {
  const page = response && typeof response === "object" && !Array.isArray(response) ? response : null;
  if (!page || !Array.isArray(page.turns)) {
    const shape = Array.isArray(response) ? "a bare array" : response === null ? "null" : typeof response;
    throw new Error(
      `usage.listTurns returned an unrecognised page (expected { turns: [...], nextCursor }); refusing to publish an empty board. Received ${shape}.`,
    );
  }
  const nextCursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : null;
  return { turns: page.turns, nextCursor };
}

/**
 * Walk the whole history backwards from `nowMs` in 365-day windows:
 * the next window ends one millisecond before the previous one began, each
 * window pages by cursor until the host reports `nextCursor: null`, and the
 * first fully empty window proves there is nothing older to find. A turnId
 * set dedupes across window boundaries, since an inclusive-endpoint window
 * can re-serve a turn whose `endedAt` sits exactly on the seam.
 *
 * Both loops are bounded: at most MAX_WINDOWS windows of at most
 * MAX_PAGES_PER_WINDOW pages, and a cursor that does not advance ends the
 * walk with a stated reason instead of looping forever.
 */
async function collectTurns(listTurns, nowMs, onWindowDone) {
  const seen = new Set();
  const turns = [];
  let toMs = nowMs;
  let windowsWalked = 0;

  for (let window = 0; window < MAX_WINDOWS; window += 1) {
    const fromMs = toMs - (WINDOW_DAYS * DAY_MS - 1);
    let cursor = null;
    let pagesWalked = 0;
    let rowsInWindow = 0;

    for (;;) {
      if (pagesWalked >= MAX_PAGES_PER_WINDOW) {
        throw new Error(
          `usage.listTurns still returned a cursor after ${MAX_PAGES_PER_WINDOW} pages in one window; stopping the walk instead of looping forever.`,
        );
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
    if (onWindowDone) onWindowDone({ windowsWalked, turnsFound: turns.length });
    if (rowsInWindow === 0) break;
    toMs = fromMs - 1;
  }

  return { turns, windowsWalked };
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

      const { turns, windowsWalked } = await collectTurns(listTurns, startedAt, (progress) => {
        void pi.plugin.setSettings({ scanState: { status: "scanning", startedAt, reason, ...progress } }).catch(
          () => undefined,
        );
      });

      const cube = aggregateCube(turns, Date.now());
      cube.scan = { reason, windowsWalked, turnsScanned: turns.length, durationMs: Date.now() - startedAt };
      await pi.plugin.setSettings({
        usageCube: cube,
        scanState: {
          status: "ready",
          startedAt,
          finishedAt: Date.now(),
          reason,
          windowsWalked,
          turnsFound: turns.length,
        },
      });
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

/* --------------------------------------------------------------- lifecycle */

async function onLoad() {
  await pi.commands.register({
    id: "usageDashboard.open",
    title: "Usage Dashboard: Open",
    keywords: ["usage", "tokens", "stats", "dashboard"],
    category: "Productivity",
    run: async () => {
      // Open now, walk behind it: the panel renders the previous cube and
      // switches to the fresh one as soon as it lands in settings.
      await pi.ui.openPanel();
      void refreshCube("command").catch((error) => notifyWalkFailure(error));
    },
  });

  void refreshCube("load").catch(() => undefined);
}

/* ------------------------------------------------------------- notification */

/**
 * Best-effort failure toast. `scanState` already carries the message, so a
 * host that refuses `notify` (or the whole ui surface) must not turn this into
 * an unhandled rejection.
 */
function notifyWalkFailure(error) {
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
  __test: {
    aggregateCube,
    collectTurns,
    isCube,
    normalizeTurn,
    refreshCube,
    DAY_MS,
    MAX_PAGES_PER_WINDOW,
    MAX_WINDOWS,
    PAGE_LIMIT,
    WINDOW_DAYS,
  },
};
