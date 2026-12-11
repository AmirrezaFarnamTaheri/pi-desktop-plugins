/**
 * The Fast Browser run loop: observe -> Jev decision -> execute -> repeat.
 *
 * Port of jev_ultrafast/agent.py's tick/predict/act state machine, adapted to
 * run inside the plugin process against the work-panel browser. Runs are
 * tracked in a module-level Map and executed as fire-and-forget promises, so
 * the agent tools (jev_run/jev_wait/jev_cancel) never block the host's tool
 * timeouts — they poll or cancel by runId.
 *
 * Session binding (0.5.0): the host resolves the browser target from the tool
 * invocation that is in flight (`inFlightTool(pluginId)`) and routes an untagged
 * call to "whatever tab is active", or throws UNAVAILABLE when none is started.
 * The service poller that drains the queue has no invocation, so a run started
 * from it could never name its page. `prepare()` therefore navigates and takes
 * the first observation INSIDE the jev_run tool call, before the run is queued;
 * the loop reuses that snapshot and only ever observes the page it started.
 */

"use strict";

const policy = require("./policy.js");
const executor = require("./executor.js");
const cdp = require("./cdp.js");

/** Bounded history kept per run so model context stays small. */
const HISTORY_CAP = 100;
/** Finished runs are dropped after this many ms (keeps the Map bounded). */
const RUN_RETENTION_MS = 10 * 60 * 1000;
/**
 * Step-budget bounds. Below 1 a run reports "stopped at the -5-action budget"
 * before doing anything; above 500 it is indistinguishable from an unbounded
 * loop that only jev_cancel can end.
 */
const MIN_STEPS = 1;
const MAX_STEPS = 500;
const TERMINAL = ["done", "blocked", "error", "canceled"];

/**
 * The app's facade answers an unbound browser call with UNAVAILABLE
 * ("browser guest is not available") or drives `this.active` when a page exists
 * but is not started. Static read of the bundle — labelled UNCONFIRMED for the
 * exact wording, matching loosely so a message change degrades into the same
 * actionable refusal instead of a raw host error.
 */
const BROWSER_UNAVAILABLE = /UNAVAILABLE|browser guest is not available|no (?:active|started) (?:page|tab|browser)|not started|no page (?:is )?(?:active|open)/i;

function browserUnavailable(error) {
  return BROWSER_UNAVAILABLE.test(String((error && error.message) || error || ""));
}

/** The refusal a caller can act on, instead of a host UNAVAILABLE. */
function screenLostMessage(detail) {
  return (
    "The work-panel Browser is not available to this run" +
    (detail ? ` (${detail})` : "") +
    ". Open the work-panel Browser, load any page in it, keep that tab active, and call jev_run again."
  );
}

/**
 * Best-effort identity of the target this invocation is bound to.
 *
 * UNCONFIRMED: the plugin API documented for `pi.browser` is `navigate` +
 * `cdp`, so `getState()` may not exist. Nothing depends on it — it only feeds
 * the diagnostic string — and a missing or throwing getState() is `null`.
 */
async function browserIdentity() {
  try {
    const state = await pi.browser?.getState?.();
    if (!state || typeof state !== "object") return null;
    const id = state.sessionId ?? state.tabId ?? state.pageId ?? state.id ?? null;
    if (typeof id !== "string" || !id) return null;
    return { id, url: typeof state.url === "string" ? state.url : null };
  } catch {
    return null;
  }
}

function clampSteps(value, fallback) {
  const chosen = Number(value) || Number(fallback) || 60;
  return Math.min(Math.max(Math.trunc(chosen), MIN_STEPS), MAX_STEPS);
}

class RunManager {
  constructor() {
    /** @type {Map<string, object>} */
    this.runs = new Map();
    /** Pending runs, processed one at a time by the resident service worker. */
    this._queue = [];
    this._workerBusy = false;
    this._workerStarted = false;
    this._seq = 0;
    this._onEvent = null; // (eventName, payload) => void; wired to bus in main.js
    /** Snapshot taken inside jev_run's tool call, keyed by runId. */
    this._primed = null;
  }

  _nextId() {
    this._seq += 1;
    return `run-${Date.now()}-${this._seq}`;
  }

  /** Create a run record (not started). */
  createRun({ url, goal, settings, maxSteps }) {
    const runId = this._nextId();
    const run = {
      runId,
      url,
      goal,
      settings,
      // Clamped here rather than at the call site: the settings value is user
      // input too, and `-5` or `1e9` used to reach the loop unchanged.
      maxSteps: clampSteps(maxSteps, settings?.maxSteps),
      status: "starting", // starting | running | done | blocked | error | canceled
      history: [],
      stepCount: 0, // independent of history.length so capping never corrupts the budget
      decisions: [],
      text_calls: [],
      error: null,
      startedAt: null,
      finishedAt: null,
      elapsedMs: 0,
      latest: null, // latest snapshot (page info + element table view)
      session: null, // { id, url } from pi.browser.getState(), when the host has it
      primedPage: null, // first observation, taken in the jev_run tool call
      preparedInTool: false,
      _cancelled: false,
    };
    this.runs.set(runId, run);
    return run;
  }

  /**
   * Enqueue a run. Execution is owned by the service poller (startWorker).
   *
   * The loop needs no invocation tag any more: the page was started and
   * observed during jev_run, so the untagged context re-observes the page that
   * is already active instead of asking the host for a new target.
   */
  enqueue(run) {
    this._queue.push(run);
    return run;
  }

  /**
   * Start the page for this run and take its first observation, INSIDE the
   * jev_run tool call so the host binds the browser session to the invocation.
   *
   * Returns `{ page, error, session }`. `page` is null when the page never
   * reported ready (the loop re-observes later); an unavailable browser throws a
   * wrapped, actionable error with `browserUnavailable` set.
   */
  async prepare(run) {
    run.session = await browserIdentity();
    run.preparedInTool = true;
    try {
      await pi.browser.navigate({ url: run.url });
    } catch (error) {
      if (!browserUnavailable(error)) throw error;
      const wrapped = new Error(screenLostMessage(String((error && error.message) || error)));
      wrapped.browserUnavailable = true;
      throw wrapped;
    }
    const { page, error } = await this._awaitPage();
    if (!page && error) {
      if (browserUnavailable(error)) {
        const wrapped = new Error(screenLostMessage(String((error && error.message) || error)));
        wrapped.browserUnavailable = true;
        throw wrapped;
      }
      return { page: null, error: error?.message ?? String(error), session: run.session };
    }
    run.primedPage = page;
    run.latest = this._pageView(run, page);
    return { page, error: null, session: run.session };
  }

  /**
   * Mark a run that never made it past prepare() as failed, so it cannot hold
   * the "one run at a time" lock the next jev_run checks.
   */
  abandon(run, error) {
    run.status = "error";
    run.error = error;
    run.finishedAt = Date.now();
    run.primedPage = null;
    this._emit("error", { runId: run.runId, error, history: [] });
    return run;
  }

  /**
   * Start the resident poller. Call exactly once from the background service's
   * start().
   */
  startWorker() {
    if (this._workerStarted) return;
    this._workerStarted = true;
    this._poller = setInterval(() => this._drain(), 200);
    this._poller.unref?.();
    this._drain();
  }

  _drain() {
    if (this._workerBusy) return;
    if (this._queue.length === 0) return;
    this._workerBusy = true;
    const run = this._queue.shift();
    (async () => {
      try {
        if (run._cancelled || run.status === "canceled") {
          // Cancelled while queued: do not start it, and do not touch the page.
          run.status = "canceled";
          run.error = run.error || "Canceled before it started; the browser was not touched.";
          run.finishedAt = Date.now();
          run.elapsedMs = 0;
          this._emit("done", { runId: run.runId, status: run.status, error: run.error, stepCount: 0, elapsedMs: 0, history: [] });
          return;
        }
        run.startedAt = Date.now();
        run.status = "running";
        this._emit("progress", { runId: run.runId, status: "running", step: 0 });
        await this._runLoop(run);
      } catch (error) {
        run.status = "error";
        // A browser the run no longer owns is not a crash: say what to do about
        // it instead of surfacing "UNAVAILABLE: browser guest is not available".
        run.error = browserUnavailable(error)
          ? screenLostMessage(String((error && error.message) || error))
          : error?.message ?? String(error);
        run.finishedAt = Date.now();
        run.elapsedMs = Date.now() - (run.startedAt || Date.now());
        this._emit("error", { runId: run.runId, error: run.error, history: this._historyView(run) });
      } finally {
        run.primedPage = null;
        this._workerBusy = false;
        this._drain(); // process the next queued run
      }
    })();
  }

  /**
   * Stop a run. A terminal run is not "canceled" again: reporting otherwise
   * told the caller a finished run had been interrupted.
   */
  cancel(runId) {
    const run = this.runs.get(runId);
    if (!run) return { canceled: false, reason: "unknown", status: null };
    if (TERMINAL.includes(run.status)) return { canceled: false, reason: "terminal", status: run.status };
    run._cancelled = true;
    const previous = run.status;
    run.status = "canceled";
    run.error = run.error || (previous === "starting"
      ? "Canceled before it started; the browser was not touched."
      : "Canceled at the caller's request.");
    if (run.startedAt) run.elapsedMs = Date.now() - run.startedAt;
    return { canceled: true, reason: previous === "starting" ? "queued" : "running", status: "canceled" };
  }

  /** Cancel every run that is still starting or running (unload path). */
  cancelAll() {
    let canceled = 0;
    for (const run of this.runs.values()) {
      if (TERMINAL.includes(run.status)) continue;
      if (this.cancel(run.runId).canceled) canceled += 1;
    }
    this._queue = this._queue.filter((run) => !run._cancelled);
    return canceled;
  }

  /**
   * Stop the plugin-side worker and let the in-flight run notice (bounded).
   *
   * Without this, onUnload left a live loop calling pi.browser.* / pi.bus.publish
   * against an unloaded plugin while still driving the visible browser.
   */
  async shutdown({ timeoutMs = 3000 } = {}) {
    this.cancelAll();
    this.stopWorker();
    const deadline = Date.now() + timeoutMs;
    while (this._workerBusy && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return { settled: !this._workerBusy, canceled: true };
  }

  /** Stop the resident poller (call from the service's stop). */
  stopWorker() {
    if (this._poller) {
      clearInterval(this._poller);
      this._poller = null;
    }
    this._workerStarted = false;
  }

  /** Drop terminal runs older than the retention window (call from jev_run). */
  prune() {
    const now = Date.now();
    for (const [id, run] of this.runs) {
      if (TERMINAL.includes(run.status) && run.finishedAt && now - run.finishedAt > RUN_RETENTION_MS) {
        this.runs.delete(id);
      }
    }
  }

  /** True if any run is active (shares the work-panel browser). */
  hasActiveRun() {
    for (const run of this.runs.values()) {
      if (run.status === "running" || run.status === "starting") return true;
    }
    return false;
  }

  /** Current status summary for jev_wait / jev_observe-style consumers. */
  status(runId) {
    const run = this.runs.get(runId);
    if (!run) return null;
    return {
      runId: run.runId,
      status: run.status,
      error: run.error,
      elapsedMs: run.elapsedMs,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      stepCount: run.stepCount,
      maxSteps: run.maxSteps,
      url: run.url,
      session: run.session,
      history: this._historyView(run),
      textCalls: (run.text_calls || []).slice(-8),
      latestElementTable: run.latest?.elementTable ?? null,
      latestUrl: run.latest?.url ?? null,
      latestTitle: run.latest?.title ?? null,
      latestPageKey: run.latest?.pageKey ?? null,
    };
  }

  _historyView(run) {
    return run.history.slice(-20).map((h) => ({
      step: h.step,
      action: h.action,
      kind: h.kind,
      choice: h.choice,
      operation: h.operation,
      target: h.target,
      text: h.text,
      page_changed: h.page_changed,
      elapsed_ms: h.elapsed_ms,
    }));
  }

  _emit(event, payload) {
    if (this._onEvent) {
      try {
        this._onEvent(event, payload);
      } catch {
        // never let a bus failure kill the loop
      }
    }
  }

  /**
   * Observe until the page answers, or the deadline passes.
   * Returns `{ page, error }` — the last error is kept so the caller can tell
   * "still navigating" from "the browser is not there".
   */
  async _awaitPage(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    do {
      try {
        return { page: await executor.observe(), error: null };
      } catch (error) {
        last = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    return { page: null, error: last };
  }

  async _navigate(url) {
    await pi.browser.navigate({ url });
    // Best effort: if the page never reports complete, proceed — observe will
    // throw StalePage on next use if the document really is navigating.
    await this._awaitPage(15000);
  }

  /**
   * Charge one step for a model call that ran but produced no action.
   *
   * The re-observe branches (`continue`) used to loop without touching
   * stepCount, so a page whose text changes on every read (clock, ticker,
   * rotating ad) spent unbounded TypeSafe calls with the budget frozen at 0.
   * Returns false when the budget is spent and the caller must stop.
   */
  _chargeIdle(run, reason) {
    run.stepCount += 1;
    run.elapsedMs = Date.now() - (run.startedAt || Date.now());
    this._emit("progress", { runId: run.runId, status: "running", step: run.stepCount, note: reason });
    if (run.stepCount >= run.maxSteps) {
      run.status = "blocked";
      run.error = `Stopped at the ${run.maxSteps}-action step budget (${reason}).`;
      return false;
    }
    return true;
  }

  async _runLoop(run) {
    if (run._cancelled || run.status === "canceled") {
      run.status = "canceled";
      run.error = run.error || "Canceled before it started; the browser was not touched.";
      run.finishedAt = Date.now();
      run.elapsedMs = 0;
      return;
    }

    // Prefer the snapshot taken inside the jev_run tool call: that observation is
    // bound to the invocation the host resolved the page from.
    let page = run.primedPage;
    run.primedPage = null;
    if (!page) {
      await this._navigate(run.url);
      page = await executor.observe();
    }
    run.latest = this._pageView(run, page);

    let pendingText = null; // { context, value } — reuse after a stale re-observe

    // The loop itself. Each iteration = predict + act (tick).
    while (run.status === "running" && !run._cancelled) {
      if (run.stepCount >= run.maxSteps) {
        run.status = "blocked";
        run.error = `Stopped at the ${run.maxSteps}-action step budget`;
        break;
      }

      // --- predict ---
      let decision;
      try {
        decision = await policy.choose(page, run.goal, run.history, run.settings);
      } catch (error) {
        // A failed decision must not kill the run if it's a transient model error;
        // but repeated failures should stop. Treat as error for now (no action
        // was executed, nothing lost).
        run.status = "error";
        run.error = error?.message ?? String(error);
        break;
      }
      run.decisions.push({ ...decision, fingerprint: page.fingerprint });
      const selected = decision.choice;

      // DONE / BLOCKED
      if (selected === "DONE" || selected === "BLOCKED") {
        const stillFresh = await executor.fresh(page);
        if (!stillFresh) {
          // Page changed; re-observe and continue (do not terminate on stale DONE).
          // Costs a step: a page that never stops changing must not spin free.
          if (!this._chargeIdle(run, "page changed before the decision could be confirmed")) break;
          page = await executor.observe();
          run.latest = this._pageView(run, page);
          continue;
        }
        run.status = selected === "DONE" ? "done" : "blocked";
        if (selected === "BLOCKED") run.error = "No supported operation can make progress.";
        break;
      }

      // Find the action by choice id.
      const action = (page.actions || []).find((a) => a.id === selected);
      if (!action) {
        run.status = "error";
        run.error = `Decision referenced unknown action "${selected}"; nothing executed.`;
        break;
      }

      // --- text generation for TYPE_TEXT ---
      let text = null;
      let helper = null;
      let skipFill = false;
      if (action.kind === "fill") {
        const stillFresh = await executor.fresh(page);
        if (!stillFresh) {
          if (!this._chargeIdle(run, "page changed before the field value could be confirmed")) break;
          page = await executor.observe();
          run.latest = this._pageView(run, page);
          continue; // re-decide on the fresh page
        }
        const ctx = policy.fieldContext(run.goal, action, page, run.history);
        if (pendingText && JSON.stringify(pendingText.context) === JSON.stringify(ctx)) {
          text = pendingText.value;
          helper = pendingText.helper;
        } else {
          try {
            const gen = await policy.fieldText(ctx);
            text = gen.value;
            helper = gen.helper;
            pendingText = { context: ctx, value: text, helper };
            run.text_calls.push({ ...helper, field: action.label, value: text });
          } catch (error) {
            // Missing value or model failure: do NOT act — typing an empty
            // string would wipe the field. Record and move on (counts a step).
            run.text_calls.push({ error: error?.message ?? String(error), field: action.label });
            skipFill = true;
          }
        }
      }

      // --- act (executor re-checks freshness immediately before input) ---
      if (skipFill) {
        // Nothing was typed and nothing should be; the loop would otherwise
        // spin here forever, so count it as a step and re-decide.
        if (!this._chargeIdle(run, "no value could be generated for the field")) break;
        run.latest = this._pageView(run, page);
        continue;
      }
      try {
        await executor.act(action, page, text);
      } catch (error) {
        if (error instanceof executor.StalePageError) {
          if (!this._chargeIdle(run, "page changed before the action could be executed")) break;
          page = await executor.observe();
          run.latest = this._pageView(run, page);
          continue; // loop back to predict on fresh state (pendingText survives
          // only if context is unchanged — handled at the fill branch)
        }
        // select/interrupt errors: stop, nothing more to do safely.
        run.status = "error";
        run.error = error?.message ?? String(error);
        break;
      }

      // Record execution BEFORE observing (a stale post-action observation must
      // not erase the executed action).
      run.stepCount += 1;
      run.history.push({
        step: run.stepCount,
        action: action.label,
        kind: action.kind,
        choice: selected,
        probability: decision.probabilities?.[selected] ?? null,
        confidence: decision.confidence,
        latency_ms: decision.latency_ms,
        text,
        text_helper: helper?.model ?? null,
        text_latency_ms: helper?.latency_ms ?? 0,
        operation: decision.operation,
        target: decision.target,
        page_changed: null,
        url: page.url,
        usage: decision.usage ?? {},
        executed_ms: Date.now() - run.startedAt,
        elapsed_ms: Date.now() - run.startedAt,
      });
      if (run.history.length > HISTORY_CAP) run.history.splice(0, run.history.length - HISTORY_CAP);
      pendingText = null; // consumed on success

      // Post-action settle wait (autocomplete suggestions, animation frames).
      await cdp.waitAfterInput(action);

      // Observe next state. A post-action navigation (e.g. clicking a search
      // suggestion) is expected: wait for it to settle (bounded) instead of
      // treating it as a fatal error.
      let next = null;
      for (let attempt = 0; attempt < 40 && !next; attempt += 1) {
        try {
          next = await executor.observe();
        } catch (error) {
          if (!(error instanceof executor.StalePageError)) throw error;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      if (!next) {
        run.status = "error";
        run.error = "Page did not settle after the action.";
        break;
      }
      {
        const changed = next.fingerprint !== page.fingerprint;
        const last = run.history[run.history.length - 1];
        last.page_changed = changed;
        last.url = next.url;
        last.elapsed_ms = Date.now() - run.startedAt;
        page = next;
        run.latest = this._pageView(run, page);
        run.elapsedMs = Date.now() - run.startedAt;
        this._emit("progress", {
          runId: run.runId,
          status: "running",
          step: run.stepCount,
          lastAction: last.action,
        });

        // Repetition detection: 3 consecutive no-change, non-wait steps -> blocked.
        // Treat a null page_changed (stale post-action observe) as no-change so a
        // genuinely stuck run still gets detected.
        const recent = run.history.slice(-3);
        if (
          recent.length === 3 &&
          recent.every((h) => h.page_changed !== true && h.kind !== "wait")
        ) {
          run.status = "blocked";
          run.error = "No page change after repeated actions; blocked.";
          break;
        }
      }
    }

    if (run._cancelled) {
      run.status = "canceled";
    }
    run.finishedAt = Date.now();
    run.elapsedMs = Date.now() - run.startedAt;
    this._emit("done", {
      runId: run.runId,
      status: run.status,
      error: run.error,
      stepCount: run.stepCount,
      elapsedMs: run.elapsedMs,
      history: this._historyView(run),
    });
  }

  /** Compact view of a page snapshot for status polling. */
  _pageView(run, page) {
    const { elements, controls } = policy.actionSpace(page.actions || []);
    return {
      url: page.url,
      title: page.title,
      pageKey: executor.observationKey(page),
      viewport: { w: page.w, h: page.h },
      scroll: page.scroll ?? null,
      elementCount: elements.length,
      elementTable: elements
        .slice(0, 60)
        .map((el) => {
          const value = el.value != null && el.value !== "" ? ` · ${String(el.value).slice(0, 60)}` : "";
          return `[${el.index}] ${el.role || "?"}  ${el.label}${value}  ops=${el.operations.join("|")}`;
        })
        .concat(
          Object.entries(controls).map(([id, action]) => `[${id}] ${action.kind}  ${action.label}`)
        )
        .join("\n"),
    };
  }
}

module.exports = {
  RunManager,
  browserUnavailable,
  screenLostMessage,
  browserIdentity,
  clampSteps,
  MIN_STEPS,
  MAX_STEPS,
};
