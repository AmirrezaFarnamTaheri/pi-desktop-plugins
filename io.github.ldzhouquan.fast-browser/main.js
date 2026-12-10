/**
 * Jev Browser Use (io.github.ldzhouquan.fast-browser) — v0.5.0
 *
 * Jev-powered browser agent for PI-Desktop. One TypeSafe request per decision,
 * work-panel browser via the host's allowlisted CDP surface, session-model text
 * generation via agent.complete (no API keys leave the host).
 *
 * Tools:
 *   jev_observe  — snapshot + Jev element table
 *   jev_act      — execute one action (manual stepping / debugging)
 *   jev_run      — full autonomous loop (returns runId immediately)
 *   jev_wait     — poll a run to completion / timeout
 *   storage_export — cookies + localStorage/sessionStorage/IndexedDB, out
 *   storage_import — write a state back; keep:true re-applies after navigation,
 *                    clear:true takes two identical calls to confirm
 *   jev_cancel   — stop a run and release the browser
 *
 * Runs live in-process (RunManager) as fire-and-forget promises, so tool calls
 * never block on the host's tool/complete timeouts. Progress is broadcast on
 * the plugin bus for external observers.
 */

"use strict";

const policy = require("./lib/policy.js");
const executor = require("./lib/executor.js");
const cdp = require("./lib/cdp.js");
const storage = require("./lib/storage-state.js");
const readability = require("./lib/readability.js");
const { RunManager } = require("./lib/loop.js");
const confirm = require("./lib/confirm.cjs");


/**
 * The host surfaces storage-state.js needs, resolved per call.
 *
 * Identity comes from an allowlisted `Runtime.evaluate`, never from
 * `Target.getTargetInfo`: `Target.*` is not in the app's CDP allowlist, so that
 * call always threw PERMISSION_DENIED, `verifiedTarget()` swallowed it, and every
 * `clear:true` / `keep:true` request returned "This host cannot verify the
 * browser target" — the 0.5.0 gate could never fire. The page's own origin is
 * the identity a state is scoped to anyway (an armed state is only ever applied
 * on that origin, see syncFrom), so nothing weaker is being relied on.
 */
const storageDeps = () => ({
  evaluate: cdp.evaluate,
  cdp: (args) => pi.browser.cdp(args),
  /** Allowlisted identity of the attached page: its origin, or null. */
  pageIdentity: async () => {
    try {
      const origin = await cdp.evaluate("location.origin");
      return typeof origin === "string" && origin && origin !== "null" ? origin : null;
    } catch {
      return null;
    }
  },
  /** Armed state is looked up by the origin of the URL being observed. */
  syncKey: async (href) => {
    try {
      const origin = new URL(String(href || "")).origin;
      return origin && origin !== "null" ? origin : null;
    } catch {
      return null;
    }
  },
});
const manager = new RunManager();

// clear:true empties the page's storage before writing, so the previous contents
// are gone for good. No point inside a tool call can ask the model "are you
// sure", so that form is gated instead: the first request only arms the action,
// and the identical resubmission inside the window performs it.
const clearGate = confirm.createGate();

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function loadSettings() {
  try {
    const settings = await pi.plugin.getSettings();
    return {
      typesafeKey: String(settings?.typesafeKey ?? ""),
      typesafeModel: String(settings?.typesafeModel ?? "jev-latest"),
      maxSteps: Number(settings?.maxSteps) || 60,
    };
  } catch {
    return { typesafeKey: "", typesafeModel: "jev-latest", maxSteps: 60 };
  }
}

// ---------------------------------------------------------------------------
// Element table rendering (shared by jev_observe and jev_act)
// ---------------------------------------------------------------------------

function renderTable(elements, controls, maxElements = 60) {
  const lines = [];
  for (const el of elements.slice(0, maxElements)) {
    const value = el.value != null && el.value !== "" ? ` · ${String(el.value).slice(0, 60)}` : "";
    lines.push(`[${el.index}] ${el.role || "?"}  ${el.label}${value}  ops=${el.operations.join("|")}`);
    if (el.options?.length) {
      for (const opt of el.options.slice(0, 5)) lines.push(`      → [${opt.index}] ${opt.label}`);
    }
  }
  for (const [id, action] of Object.entries(controls)) {
    lines.push(`[${id}] ${action.kind}  ${action.label}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

async function doObserve(includeText = true, maxElements = 60) {
  const info = await executor.observe();
  // The armed storage state is re-applied here, after the page is known: this
  // plugin has no navigation event, so the next tool call is the earliest point
  // that can name the URL. Reading it before `observe()` returned was the bug —
  // the reference threw, the catch swallowed it, and the state was never applied.
  let storageSync = null;
  try {
    storageSync = await storage.syncFrom(info.url, storageDeps());
  } catch (error) {
    storageSync = { ok: false, error: String((error && error.message) || error) };
  }
  const { elements, targets, controls } = policy.actionSpace(info.actions || []);
  const result = {
    ok: true,
    url: info.url,
    title: info.title,
    // The freshness key for jev_act: it names THIS observation, so an index the
    // model saw can be rejected once the page moved on. Without it jev_act
    // re-observed and resolved the index against that same new observation, so
    // its "re-checks page freshness" claim could never fail.
    pageKey: executor.observationKey(info),
    viewport: { w: info.w, h: info.h },
    scroll: info.scroll ?? null,
    elementCount: elements.length,
    controls: Object.keys(controls),
    operations: Object.keys(targets),
    elementTable: renderTable(elements, controls, maxElements),
    pageChangedMarkers: { actions: (info.actions || []).length, omitted: info.omitted_actions ?? 0 },
  };
  if (storageSync) result.storageSync = storageSync;
  if (includeText) {
    const text = String(info.text || "");
    result.pageTextPreview =
      text.length > 1500 ? `${text.slice(0, 1500)}… (${text.length} chars total)` : text;
  }
  return result;
}

/**
 * Resolve a user-facing target ("3", "6:2", "scroll_down", "wait") to a
 * snapshot action. Indexes come from the observation the caller was shown, which
 * jev_act already validated against the pageKey from jev_observe.
 */
async function resolveTarget(target, info) {
  const { elements, targets, controls } = policy.actionSpace(info.actions || []);
  if (target === "wait") return { action: controls.WAIT, page: info };
  if (target === "scroll_down") return { action: controls.SCROLL_DOWN, page: info };
  if (target === "scroll_up") return { action: controls.SCROLL_UP, page: info };

  // element index, or select "index:option"
  const selectMatch = /^(\d+):(\d+)$/.exec(target);
  if (selectMatch) {
    const [, idx, optIdx] = selectMatch;
    const option = elements[Number(idx) - 1]?.options?.[Number(optIdx) - 1];
    if (!option) throw new Error(`Unknown select option target "${target}"`);
    const action = targets.SELECT?.[option.index];
    if (!action) throw new Error(`Select option "${target}" not actionable`);
    return { action, page: info };
  }
  const idxNum = Number(target);
  if (!Number.isInteger(idxNum) || idxNum < 1 || idxNum > elements.length) {
    throw new Error(`Unknown target "${target}"; use an element index, "N:M" for select, or scroll_down/scroll_up/wait`);
  }
  const element = elements[idxNum - 1];
  // Prefer the first offered operation; for editable elements, click is the
  // "Open" variant and fill is the typed variant. For a bare index we act on
  // the element's primary kind.
  const kind = element.operations.includes("TYPE_TEXT") ? "fill" : element.operations.includes("CLICK") ? "click" : "select";
  const candidates = targets[kind === "fill" ? "TYPE_TEXT" : kind === "click" ? "CLICK" : "SELECT"];
  // Target keys are element indexes ("3") or "index:option" for selects; the
  // actionSpace element itself does NOT carry the DOM node id, so resolve by
  // the index key directly (fall back to a node match for safety).
  let action = candidates?.[element.index] ?? Object.values(candidates || {}).find((a) => a.node === element.node);
  if (!action) throw new Error(`Element ${target} has no ${kind} action`);
  return { action, page: info };
}

async function onLoad() {
  // Settings are read fresh on every tool call (loadSettings) so a key filled
  // in after the plugin loaded takes effect immediately — no reload needed.

  // Broadcast run events to the bus for external observers (self-delivery is
  // skipped by the host, so this is purely for other plugins/panels).
  manager._onEvent = (event, payload) => {
    const topic =
      event === "done" ? "fast-browser.run.done" : event === "error" ? "fast-browser.run.error" : "fast-browser.run.progress";
    pi.bus.publish(topic, payload).catch(() => {});
  };

  // The runner service executes runs outside any tool invocation, so its pi.*
  // calls survive the jev_run tool returning immediately (lib/loop.js worker).
  await pi.services.register({
    id: "runner",
    start: () => {
      manager.startWorker();
      return Promise.resolve();
    },
    stop: () => {
      manager.stopWorker();
      return Promise.resolve();
    },
  });

  await pi.agent.registerTool({
    name: "jev_observe",
    description:
      "Inject the Jev DOM snapshot into the work-panel browser and return the numbered " +
      "element table (index, role, label, value, operations) plus page text preview and a " +
      "pageKey. Each call re-observes the current page; element indices are stable while the " +
      "page does not change. Pass the returned pageKey to jev_act — with it, the action is " +
      "refused when the page moved on since this observation.",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        includeText: { type: "boolean", description: "Include page text preview (default true)." },
        maxElements: { type: "number", description: "Cap element rows returned (default 60, max 250)." },
      },
    },
    execute: async (args) => {
      if (manager.hasActiveRun()) throw new Error("A jev_run is active; cancel it or wait before observing.");
      const includeText = args?.includeText !== false;
      const maxElements = Math.min(Math.max(Number(args?.maxElements) || 60, 1), 250);
      return doObserve(includeText, maxElements);
    },
  });

  await pi.agent.registerTool({
    name: "jev_act",
    description:
      "Execute one observed action on the work-panel browser. target is an element index " +
      "from jev_observe (\"3\"), a select option (\"6:2\"), or a control (\"scroll_down\", " +
      "\"scroll_up\", \"wait\"). pageKey must be the one jev_observe returned: the call is " +
      "refused when the page changed since that observation, instead of acting on an index " +
      "re-resolved from a newer page. For TYPE_TEXT fields pass text; the executor re-checks " +
      "target visibility/occlusion before input. Returns the executed action and the fresh " +
      "element table with a new pageKey.",
    risk: "high",
    schema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Element index, select 'N:M', or control id." },
        text: { type: "string", description: "Value to type for editable fields (TYPE_TEXT)." },
        pageKey: {
          type: "string",
          description: "The pageKey returned by the jev_observe whose indices this target comes from.",
        },
      },
      required: ["target", "pageKey"],
    },
    execute: async (args) => {
      if (manager.hasActiveRun()) throw new Error("A jev_run is active; cancel it or wait before acting.");
      const pageKey = String(args?.pageKey ?? "");
      if (!pageKey) {
        throw new Error(
          "pageKey is required: call jev_observe first and pass the pageKey it returned, so the " +
            "target index can be tied to the page you actually saw."
        );
      }
      // Observe once, verify the caller's key against THAT observation, then
      // resolve the index in the same snapshot. Re-observing inside the resolver
      // and then comparing to it was circular: the check could never fail.
      const info = await executor.observe();
      const currentKey = executor.observationKey(info);
      if (currentKey !== pageKey) {
        return {
          ok: false,
          stale: true,
          error:
            "The page changed since that observation, so the index may now point at another " +
            "element. Nothing was executed: call jev_observe again and use the new pageKey.",
          pageKey: currentKey,
        };
      }
      const { action, page } = await resolveTarget(String(args?.target ?? ""), info);
      if (action.kind === "fill" && args?.text == null) {
        // No explicit text: use the session model to generate it from context.
        const ctx = policy.fieldContext("", action, page, []);
        const gen = await policy.fieldText(ctx);
        action._generatedText = gen.value;
      }
      await executor.act(action, page, action._generatedText ?? (args?.text != null ? String(args.text) : null));
      const view = await doObserve(true, 60);
      return { ok: true, executed: action.id, kind: action.kind, text: args?.text ?? action._generatedText ?? null, ...view };
    },
  });

  await pi.agent.registerTool({
    name: "jev_run",
    description:
      "Run the full Jev browser-agent loop on the work-panel browser: navigate to url, then " +
      "observe -> Jev decision (TypeSafe) -> execute -> repeat until DONE, BLOCKED, the step " +
      "budget, or cancel. The navigate and the first observation happen inside this call, " +
      "because the host only binds a browser session to an in-flight tool invocation; the " +
      "work-panel Browser must therefore already have a started page. Returns with a runId " +
      "(poll with jev_wait) or an explicit instruction when no page is available. Requires " +
      "the typesafeKey plugin setting. The work-panel browser must be idle.",
    risk: "high",
    schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Page URL to open." },
        goal: { type: "string", description: "Natural-language goal (e.g. a flight search)." },
        maxSteps: { type: "number", description: "Step budget override (default from settings, 60)." },
      },
      required: ["url", "goal"],
    },
    execute: async (args) => {
      manager.prune();
      const settings = await loadSettings();
      const url = String(args?.url ?? "").trim();
      const goal = String(args?.goal ?? "").trim();
      if (!url || !goal) throw new Error("url and goal are required");
      if (!settings.typesafeKey) {
        throw new Error("TYPESAFE_API_KEY is not configured; set the plugin setting typesafeKey first.");
      }
      // One run at a time: the work-panel browser is a shared, visible resource.
      if (manager.hasActiveRun()) {
        throw new Error("A run is already active; cancel it first or wait for it to finish.");
      }
      const run = manager.createRun({ url, goal, settings, maxSteps: args?.maxSteps });
      // Start the page HERE, while this invocation is in flight. The host resolves
      // the browser target from the in-flight tool call and hands a context to
      // `pi.browser` only for its own tools, so an untagged navigate from the
      // service worker either threw UNAVAILABLE or drove whichever tab happened
      // to be active. The first observation is taken for the same reason and is
      // reused by the loop as its starting snapshot.
      let prepared;
      try {
        prepared = await manager.prepare(run);
      } catch (error) {
        manager.abandon(run, String((error && error.message) || error));
        // Nothing was queued and no run id is returned: there is no run to wait
        // for, and the caller has to open a page first.
        return {
          ok: false,
          browserUnavailable: true,
          error: String((error && error.message) || error),
          hint: "Open the work-panel Browser (or the Jev pop-out panel), load a page, and call jev_run again.",
        };
      }
      manager.enqueue(run);
      // Returns immediately — the runner service executes the loop in the
      // background; poll progress with jev_wait.
      return {
        ok: true,
        runId: run.runId,
        status: "running",
        url: run.url,
        maxSteps: run.maxSteps,
        session: prepared.session,
        firstObservation: run.latest,
        notes: prepared.error ? [`the page did not report ready before the run was queued: ${prepared.error}`] : [],
      };
    },
  });

  await pi.agent.registerTool({
    name: "jev_wait",
    description:
      "Wait for a jev_run run to reach a terminal state (done/blocked/error/canceled) or for " +
      "the timeout to elapse. Returns status, step history, and the latest element table. " +
      "Call repeatedly while status is 'running'.",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        runId: { type: "string", description: "Run id from jev_run." },
        timeoutMs: { type: "number", description: "Max wait in ms (default 20000, max 90000)." },
      },
      required: ["runId"],
    },
    execute: async (args) => {
      const runId = String(args?.runId ?? "");
      const timeoutMs = Math.min(Math.max(Number(args?.timeoutMs) || 20000, 0), 90000);
      const deadline = Date.now() + timeoutMs;
      let status = manager.status(runId);
      if (!status) throw new Error(`Unknown runId ${runId}`);
      while (["starting", "running"].includes(status.status) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        status = manager.status(runId);
        if (!status) throw new Error(`Unknown runId ${runId}`);
      }
      return { ok: true, ...status };
    },
  });

  await pi.agent.registerTool({
    name: "jev_cancel",
    description:
      "Cancel a running jev_run loop and release the work-panel browser. Returns canceled:false " +
      "for a run that already finished, and a queued run never touches the page.",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        runId: { type: "string", description: "Run id from jev_run." },
      },
      required: ["runId"],
    },
    execute: async (args) => {
      const runId = String(args?.runId ?? "");
      // The manager sets the status at cancel time and refuses to report a
      // terminal run as canceled; this used to answer canceled:true for a run
      // that had already finished and only flipped a flag for a live one.
      const result = manager.cancel(runId);
      return {
        ok: true,
        runId,
        canceled: result.canceled,
        status: result.status ?? manager.status(runId)?.status ?? null,
        reason: result.reason,
        message: result.canceled
          ? "The run is canceled and stops at its next checkpoint."
          : result.reason === "terminal"
            ? "The run already finished; nothing was canceled."
            : `Unknown runId ${runId}; nothing was canceled.`,
      };
    },
  });

  await pi.agent.registerTool({
    name: "storage_export",
    description:
      "Read cookies, localStorage, sessionStorage and IndexedDB from the work-panel page as one " +
      "storage state object. Values are redacted by default — cookie values and credential-shaped " +
      "keys — so pass includeValues only when the state is about to be re-imported, and treat the " +
      "result as live credentials when you do. HttpOnly cookies need Network.getAllCookies; when " +
      "that domain is not permitted the result says they were not captured.",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        includeValues: {
          type: "boolean",
          description: "Return real values instead of redactions (default false).",
        },
      },
    },
    execute: async (args) => {
      if (manager.hasActiveRun()) {
        throw new Error("A jev_run is active; cancel it or wait before exporting storage.");
      }
      return storage.exportState(storageDeps(), { includeValues: args?.includeValues === true });
    },
  });

  await pi.agent.registerTool({
    name: "storage_import",
    description:
      "Write a storage state into the work-panel page: cookies through Network.setCookie (falling " +
      "back to document.cookie, which cannot set HttpOnly ones), then localStorage, sessionStorage " +
      "and IndexedDB through one page script. keep:true re-applies the state on later navigations " +
      "of the same origin; clear:true is destructive and needs two identical calls: the first " +
      "returns pending and writes nothing.",
    risk: "high",
    schema: {
      type: "object",
      properties: {
        state: { type: "object", description: "A state object as returned by storage_export." },
        clear: { type: "boolean", description: "Clear localStorage/sessionStorage before writing." },
        keep: { type: "boolean", description: "Re-apply the state on navigations of the same origin." },
      },
      required: ["state"],
    },
    execute: async (args) => {
      if (manager.hasActiveRun()) {
        throw new Error("A jev_run is active; cancel it or wait before importing storage.");
      }
      const state = args?.state;
      const clear = args?.clear === true;
      // clear:true destroys what the page currently has stored, and a tool call has
      // no place to ask "are you sure", so the gate answers instead: the first
      // identical request arms the action, the second one performs it.
      const deps = storageDeps();
      // Identity is the attached page's origin, read through the allowlisted
      // Runtime.evaluate (`deps.pageIdentity`). `Target.getTargetInfo` is not in
      // the app's CDP allowlist, so the old identity was ALWAYS null here and
      // both clear:true and keep:true could only answer "cannot verify the
      // browser target" — the 0.5.0 gate was unreachable on the real host.
      const pageKey = await storage.verifiedTarget(deps);
      if ((clear || args?.keep === true) && !pageKey) {
        return {
          ok: false,
          error:
            "Cannot identify the attached page: open a http/https page in the work-panel Browser and retry. " +
            "clear:true and keep:true need that identity so a destructive or repeated write cannot land on an " +
            "unknown document.",
        };
      }
      const decision = clear ? clearGate.request({ clear: true, state, targetId: pageKey }) : null;
      if (decision && decision.state !== "confirmed") {
        return {
          ok: true,
          confirmed: false,
          pending: true,
          clear: true,
          expiresAt: decision.expiresAt,
          message:
            "clear:true destroys the page's current localStorage/sessionStorage before writing and cannot be undone. " +
            "Nothing was cleared and nothing was written. Resubmit the identical call (same state, same clear flag) " +
            "before expiresAt to proceed; any other request does not confirm this one.",
        };
      }
      const result = await storage.importState(state, deps, { clear, targetId: pageKey });
      const outcome = decision ? { ...result, confirmed: true } : result;
      // A plain import also disarms anything left over from an earlier one.
      if (args?.keep !== true) {
        if (pageKey) storage.disarm(pageKey);
        return outcome;
      }
      if (!result.ok || result.partial) {
        if (pageKey) storage.disarm(pageKey);
        return { ...outcome, reapply: { armed: false, notes: ["Import was incomplete; automatic reapplication was not armed."] } };
      }
      // The re-application key is the page origin, which is also what
      // storage.syncFrom() derives from the observed URL — a state captured on
      // another origin can therefore never be re-applied here.
      const stateOrigin = typeof state?.origin === "string" ? state.origin : null;
      if (stateOrigin && pageKey && stateOrigin !== pageKey) {
        return {
          ...outcome,
          reapply: {
            armed: false,
            notes: [`the state belongs to ${stateOrigin} but the page is ${pageKey}; automatic reapplication was not armed.`],
          },
        };
      }
      return { ...outcome, reapply: storage.arm(state, pageKey) };
    },
  });
  await pi.agent.registerTool({
    name: "page_markdown",
    description:
      "Extract the readable part of the work-panel page as markdown: headings, paragraphs, lists, " +
      "code fences, quotes, tables and image links, plus title and page meta. Navigation, footers, " +
      "cookie banners and other chrome are dropped. Content longer than maxChars is cut with an " +
      "ellipsis and the result says so.",
    risk: "medium",
    schema: {
      type: "object",
      properties: {
        maxChars: {
          type: "number",
          description: "Cap the returned markdown (default 20000, max 120000).",
        },
      },
    },
    execute: async (args) => {
      if (manager.hasActiveRun()) {
        throw new Error("A jev_run is active; cancel it or wait before extracting markdown.");
      }
      return readability.pageToMarkdown({ evaluate: cdp.evaluate }, { maxChars: args?.maxChars });
    },
  });
}

async function onUnload() {
  storage.disarm();
  clearGate.reset();
  // Cancel the in-flight run before unregistering: cancelAll() moves its status
  // and shutdown() waits (bounded) for the loop to notice, so it stops calling
  // pi.browser.* / pi.bus.publish against an unloaded plugin instead of
  // continuing to drive the visible browser.
  await manager.shutdown({ timeoutMs: 2000 });
  for (const tool of ["jev_observe", "jev_act", "jev_run", "jev_wait", "jev_cancel", "storage_export", "storage_import", "page_markdown"]) {
    try {
      await pi.agent.unregisterTool(tool);
    } catch {
      // best effort
    }
  }
}

module.exports = { onLoad, onUnload };
