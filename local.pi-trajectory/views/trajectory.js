
"use strict";


// ------------------------------------------------------------------ i18n core
// zh-CN / en only — no third locale, no language packs. The panel draws itself,
// so it must translate itself; the tables live in views/messages.js.
const MESSAGES =
  typeof globalThis.TrajectoryMessages === "object" && globalThis.TrajectoryMessages !== null
    ? globalThis.TrajectoryMessages
    : { en: {} };
let LOCALE = "en";
document.documentElement.lang = LOCALE;

/** Anything starting with `zh` is zh-CN; everything else is en. */
function pickLocale(appearance) {
  const raw = String(appearance?.locale ?? navigator.language ?? "").toLowerCase();
  return raw.startsWith("zh") ? "zh-CN" : "en";
}

function t(key, vars) {
  const table = MESSAGES[LOCALE] ?? MESSAGES["zh-CN"] ?? {};
  const fallback = MESSAGES["zh-CN"] ?? {};
  let text = table[key];
  if (text === undefined) text = fallback[key];
  if (text === undefined) return key;
  if (vars === undefined) return text;
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
}

/** Plural-aware variant: en defines `<key>_one` / `<key>_other`, zh-CN does not. */
function tn(key, n, vars) {
  const table = MESSAGES[LOCALE] ?? {};
  const suffix = n === 1 ? "_one" : "_other";
  const picked = table[key + suffix] === undefined ? key : key + suffix;
  return t(picked, { ...(vars ?? {}), n: fmtNumber(n) });
}
// --- diagnostics: any silent failure must become visible in the panel ------
(function () {
  const show = (label, detail) => {
    const host = document.getElementById("main-status");
    if (!host) return;
    host.hidden = false;
    host.className = "empty status-error";
    host.textContent = label + ": " + detail;
  };
  window.addEventListener("error", (event) =>
    show(t("diag.scriptError"), (event.message || "unknown") + " @" + (event.filename || "?") + ":" + (event.lineno || 0)),
  );
  window.addEventListener("unhandledrejection", (event) =>
    show(t("diag.rejection"), String((event.reason && event.reason.message) || event.reason)),
  );
  const host = document.getElementById("main-status");
  if (host) {
    host.hidden = false;
    host.className = "empty";
    host.textContent = t("diag.loading");
  }
  if (!window.pluginBridge) show(t("diag.noBridge"), t("diag.noBridgeDetail"));
  else if (typeof window.pluginBridge.invoke !== "function") show(t("diag.noBridge"), t("diag.noInvokeDetail"));
})();

      const DEFAULT_PAGE_SIZE = 250;
      const ROW_HEIGHT = 30;
      const OVERSCAN = 8;

      const bridge = window.pluginBridge;
      const INVOKE_TIMEOUT_MS = 8000;
      const invoke = (channel, payload) => {
        if (!window.pluginBridge || typeof window.pluginBridge.invoke !== "function") {
          return Promise.reject(new Error(t("diag.invokeUnavailable")));
        }
        const call = Promise.resolve().then(() => window.pluginBridge.invoke(channel, payload));
        const timeout = new Promise((_, reject) =>
          setTimeout(() => reject(new Error(t("diag.channelTimeout", { channel, ms: INVOKE_TIMEOUT_MS }))), INVOKE_TIMEOUT_MS),
        );
        return Promise.race([call, timeout]);
      };

      const el = (id) => document.getElementById(id);
      const app = el("app");
      const rowsHost = el("rows");
      const rowsSpacer = el("rows-spacer");
      const timelineHost = el("timeline");
      const mainStatus = el("main-status");
      const inspector = el("inspector");
      const filterInput = el("filter");

      // One conversation per view. `activeSessionId` is the only session this
      const sessionIdentity = el("session-identity");
      // page will ever project; there is no cross-session list.
      const state = {
        activeSessionId: null,
        snapshot: null,
        filter: "",
        matched: [],
        filtered: [],
        page: 0,
        pageCount: 1,
        pageRange: [0, 0],
        groups: [],
        expandedGroup: null,
        selectedRecordId: null,
        // The selected record's body, fetched on demand from `traj.record`: the
        // list rows only ever carry a summary.
        recordDetail: null,
        detailFor: null,
        detailError: null,
        renderedRange: [-1, -1],
        notes: [],
        status: null,
        stamp: null,
      };

      // ---------------------------------------------------------------- theme
      const applyAppearance = (appearance) => {
        const base = appearance?.base;
        document.documentElement.dataset.base =
          base === "light" || base === "dark"
            ? base
            : window.matchMedia("(prefers-color-scheme: light)").matches
              ? "light"
              : "dark";
        const next = pickLocale(appearance);
        document.documentElement.lang = next;
        if (next === LOCALE) return;
        LOCALE = next;
        renderAll();
      };
      bridge?.on?.("appearance:changed", applyAppearance);
      bridge?.invoke?.("app.getAppearance").then(applyAppearance).catch(() => applyAppearance(null));

      // ----------------------------------------------------------- responsive
      const applyWidth = () => {
        app.classList.toggle("narrow", app.clientWidth < 900);
        renderRows(true);
      };
      new ResizeObserver(applyWidth).observe(app);

      // -------------------------------------------------------- view subject
      // A docked view receives the session the user is looking at as `location`
      // through the entry URL (?piViewOpen=) and live `view:open` pushes. Every
      // other entry point simply starts on the session list.
      function readLocation() {
        // The shell writes the subject as a PLAIN string: viewEntryUrl() does
        // url.searchParams.set("piViewOpen", location) with no JSON encoding.
        try {
          const raw = new URLSearchParams(window.location.search).get("piViewOpen");
          if (raw === null) return undefined;
          const value = raw.trim();
          if (value === "") return undefined;
          // Tolerate a JSON-encoded subject from any other entry point.
          if (value.startsWith("{") || value.startsWith('"')) {
            try {
              const parsed = JSON.parse(value);
              if (typeof parsed === "string") return parsed.trim() || undefined;
              if (typeof parsed?.sessionId === "string") return parsed.sessionId.trim() || undefined;
              if (typeof parsed?.location === "string") return parsed.location.trim() || undefined;
            } catch {
              // fall through and use the raw string
            }
          }
          return value;
        } catch {
          return undefined;
        }
      }

      // ------------------------------------------------------------- helpers
      function fmtTime(value) {
        if (!value) return "";
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return "";
        return date.toLocaleTimeString(localeTag(), { hour12: false });
      }
      function fmtDateTime(value) {
        if (!value) return "";
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return "";
        return date.toLocaleString(localeTag(), { hour12: false });
      }
      function fmtDuration(ms) {
        if (!Number.isFinite(ms) || ms <= 0) return "—";
        if (ms < 1000) return `${Math.round(ms)}ms`;
        if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
        const minutes = Math.floor(ms / 60000);
        const seconds = Math.round((ms % 60000) / 1000);
        return `${minutes}m${String(seconds).padStart(2, "0")}s`;
      }
      function fmtNumber(value) {
        return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString(localeTag()) : "—";
      }
      function node(tag, props = {}, children = []) {
        const element = document.createElement(tag);
        for (const [key, value] of Object.entries(props)) {
          if (key === "class") element.className = value;
          else if (key === "text") element.textContent = value;
          else if (key.startsWith("on")) element.addEventListener(key.slice(2).toLowerCase(), value);
          else if (value !== undefined && value !== null) element.setAttribute(key, value);
        }
        for (const child of [].concat(children)) {
          if (child !== undefined && child !== null) element.append(child);
        }
        return element;
      }

      // The panel draws itself, so it localizes itself: the host only localizes
      // manifest strings (name / description / safetyNotes, view titles) and the
      // settings UI it renders. Every string below comes from views/messages.js.
      function localeTag() {
        return LOCALE === "zh-CN" ? "zh-CN" : "en-US";
      }
      function kindLabel(kind) {
        const key = "kind." + kind;
        const label = t(key);
        return label === key ? kind : label;
      }
      function setStatus(key, vars, kind) {
        state.status = { key, vars, kind: kind === undefined ? "empty" : kind };
        renderStatus();
      }
      function clearStatus() {
        state.status = null;
        mainStatus.hidden = true;
        mainStatus.replaceChildren();
      }
      function renderStatus() {
        if (state.status === null) return;
        mainStatus.hidden = false;
        mainStatus.className = state.status.kind;
        mainStatus.textContent = t(state.status.key, state.status.vars);
      }
      /** Static chrome: the parts that never depend on the open session. */
      function applyStaticTexts() {
        document.title = t("app.title");
        filterInput.placeholder = t("filter.placeholder");
        filterInput.setAttribute("aria-label", t("filter.label"));
        inspector.setAttribute("aria-label", t("inspector.label"));
        if (state.snapshot === null) el("title").textContent = t("app.heading");
      }
      /** Notes arrive as { code, params } so this view owns the wording. */
      function renderNotes() {
        const list = Array.isArray(state.notes) ? state.notes : [];
        el("notes").replaceChildren(
          ...list.map((note) => {
            if (typeof note === "string") return node("div", { class: "note", text: note });
            const params = { ...(note.params ?? {}) };
            for (const key of ["max", "maxPages", "maxMessages", "kept", "turns", "n"]) {
              if (typeof params[key] === "number") params[key] = fmtNumber(params[key]);
            }
            return node("div", { class: "note", text: t("note." + note.code, params) });
          }),
        );
      }
      /** Re-render every translated string after a locale change. */
      function renderAll() {
        applyStaticTexts();
        renderStatus();
        // The inspector draws its own empty state when nothing is projected yet,
        // so it has to be re-rendered even before the first snapshot arrives.
        renderInspector();
        if (state.snapshot === null) return;
        applySnapshotMeta(state.snapshot);
        renderIdentity();
        recompute();
      }

      // --------------------------------------------------------- current session
      // There is deliberately no session picker: this view projects exactly one
      // conversation — the one the user is looking at.
      // The header line IS the identity: one title, one subtitle. No second copy.
      function renderIdentity() {
        const snapshot = state.snapshot;
        if (snapshot === null) return;
        const where = snapshot.header.projectPath;
        el("title").textContent = snapshot.header.title || snapshot.header.sessionId || t("status.unnamed");
        sessionIdentity.textContent = `${tn("identity.messages", snapshot.header.messageCount)} · ${
          snapshot.header.originKind || "—"
        }${typeof where === "string" && where !== "" ? ` · ${where}` : ""}`;
      }

      // ------------------------------------------------------------- snapshot
      // Every projection carries a sequence number. Two can be in flight when
      // the user switches quickly (or a refresh overtakes an open), and the
      // answers may arrive in either order: only the newest one may paint.
      let projectionSeq = 0;

      async function openSession(sessionId, options) {
        const quiet = options?.quiet === true;
        // Early-return only for an explicit user re-open. A refresh (quiet) must
        // always re-project, otherwise turnEnded and the stamp poll do nothing.
        if (!quiet && state.activeSessionId === sessionId && state.snapshot) return;
        const switching = state.activeSessionId !== sessionId;
        if (switching) {
          state.activeSessionId = sessionId;
          state.selectedRecordId = null;
          state.recordDetail = null;
          state.detailFor = null;
          state.detailError = null;
          state.filter = "";
          state.page = 0;
          state.expandedGroup = null;
          filterInput.value = "";
        }
        if (!quiet) {
          el("session-identity").replaceChildren();
          setStatus("status.projecting");
          rowsSpacer.replaceChildren();
          timelineHost.replaceChildren();
          el("count").textContent = "";
          el("title").textContent = t("status.loading");
          el("facts").textContent = "";
          el("notes").replaceChildren();
          renderInspector();
        }
        const seq = (projectionSeq += 1);
        try {
          const snapshot = await invoke("traj.snapshot", { sessionId });
          // A stale answer must not repaint the panel: a newer projection (or
          // another session) already owns the screen.
          if (seq !== projectionSeq || state.activeSessionId !== sessionId) return;
          state.snapshot = snapshot;
          state.stamp = snapshot.stamp ?? null;
          applySnapshotMeta(snapshot);
          renderIdentity();
          recompute();
        } catch (error) {
          if (seq !== projectionSeq || state.activeSessionId !== sessionId) return;
          if (quiet) return;
          state.snapshot = null;
          setStatus("status.projectFailed", { message: String(error?.message ?? error) }, "empty status-error");
        }
      }

      // --------------------------------------------------------------- refresh
      //
      // Refresh policy, in order of authority:
      //
      //   1. `session:turnEnded` — the shell broadcasts it to every loaded view
      //      with { sessionId, turnId, reason }. One turn settles at a time, so
      //      this is the precise moment the ledger gained its new rows.
      //   2. `session:activated` — the user moved to another conversation.
      //   3. A guarded fallback while this tab is visible and idle: stat the
      //      session file (`traj.stamp`, no parse) and re-project only when size
      //      or mtime moved. Covers mid-turn streaming and a missed event without
      //      repainting anything when nothing changed.
      //
      // 800ms probe, but it only costs a `stat`: a re-projection happens solely
      // when the session file actually grew. pi appends a line per settled message
      // or tool call, so this tracks the agent as it works, without repainting
      // anything while nothing is being written.
      const POLL_INTERVAL_MS = 800;
      const IDLE_AFTER_INPUT_MS = 1500;
      let pollTimer = null;
      let lastInteractionAt = 0;

      // Refresh triggers are coalesced: a turn that settles after a burst of
      // tool calls broadcasts several `session:turnEnded` events, and one
      // projection per event re-sent the whole ledger each time.
      const REFRESH_DEBOUNCE_MS = 120;
      let refreshTimer = null;
      let refreshTarget = null;

      /** Queue one re-projection for the session this view is showing. */
      function scheduleRefresh(sessionId) {
        if (typeof sessionId !== "string" || sessionId === "") return;
        refreshTarget = sessionId;
        if (refreshTimer !== null) return;
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          const target = refreshTarget;
          refreshTarget = null;
          if (target === null || target !== state.activeSessionId) return;
          void openSession(target, { quiet: true });
        }, REFRESH_DEBOUNCE_MS);
      }

      function noteInteraction() {
        lastInteractionAt = Date.now();
      }

      function isVisible() {
        return document.visibilityState !== "hidden";
      }

      async function refreshIfChanged() {
        const sessionId = state.activeSessionId;
        if (sessionId === null || !isVisible()) return;
        try {
          const result = await invoke("traj.stamp", { sessionId });
          const next = result?.stamp ?? null;
          if (next === null) return;
          const previous = state.stamp;
          const changed =
            previous === null ||
            previous === undefined ||
            previous.size !== next.size ||
            previous.mtimeMs !== next.mtimeMs;
          if (!changed) return;
          await openSession(sessionId, { quiet: true });
        } catch {
          // A probe failure must never disturb what is already on screen.
        }
      }

      function startPolling() {
        if (pollTimer !== null) return;
        pollTimer = setInterval(() => {
          if (!isVisible()) return;
          if (Date.now() - lastInteractionAt < IDLE_AFTER_INPUT_MS) return;
          void refreshIfChanged();
        }, POLL_INTERVAL_MS);
      }

      function stopPolling() {
        if (pollTimer === null) return;
        clearInterval(pollTimer);
        pollTimer = null;
      }

      document.addEventListener("visibilitychange", () => {
        if (!isVisible()) return;
        noteInteraction();
        void refreshIfChanged();
      });
      for (const eventName of ["wheel", "keydown", "pointerdown", "input"]) {
        document.addEventListener(eventName, noteInteraction, { passive: true });
      }

      function applySnapshotMeta(snapshot) {
        // Title + identity are rendered once by renderIdentity(); this function
        // only renders the aggregate facts, so the title cannot appear twice.
        const facts = [
          tn("facts.records", snapshot.totals.records),
          tn("facts.tools", snapshot.totals.tools),
          tn("facts.turns", snapshot.totals.turns),
        ];
        if (snapshot.totals.turns > 0) {
          facts.push(t("facts.input", { n: fmtNumber(snapshot.totals.usage.input) }));
          facts.push(t("facts.output", { n: fmtNumber(snapshot.totals.usage.output) }));
        }
        if (snapshot.totals.toolDurationMs > 0) {
          facts.push(t("facts.toolDuration", { value: fmtDuration(snapshot.totals.toolDurationMs) }));
        }
        if (snapshot.totals.prompts > 0) {
          facts.push(tn("facts.prompts", snapshot.totals.prompts));
        }
        if (snapshot.totals.compactions > 0) {
          facts.push(tn("facts.compactions", snapshot.totals.compactions));
        }
        el("facts").textContent = facts.join(" · ");
        if (snapshot.records.length === 0) setStatus("status.noMessages");
        else clearStatus();
        // Notes arrive from the plugin process as { code, params } so the view
        // owns the wording: the same projection reads in either language.
        state.notes = Array.isArray(snapshot.notes) ? [...snapshot.notes] : [];
        renderNotes();
      }

      // ------------------------------------------------------------- filtering
      function recompute() {
        const snapshot = state.snapshot;
        if (!snapshot) return;
        const needle = state.filter.trim().toLowerCase();
        state.matched = snapshot.records.filter((record) => {
          if (needle === "") return true;
          return (
            record.summary.toLowerCase().includes(needle) ||
            record.kind.toLowerCase().includes(needle) ||
            (record.tool?.name ?? "").toLowerCase().includes(needle) ||
            (record.turnId ?? "").toLowerCase().includes(needle)
          );
        });

        // Paginate the matched set. Without this a long session squeezes every
        // record into one timeline whose blocks are sub-pixel and unclickable.
        const pageSize = Math.max(1, Number(snapshot.pageSize) || DEFAULT_PAGE_SIZE);
        state.pageCount = Math.max(1, Math.ceil(state.matched.length / pageSize));
        if (state.page > state.pageCount - 1) state.page = state.pageCount - 1;
        if (state.page < 0) state.page = 0;
        const from = state.page * pageSize;
        state.filtered = state.matched.slice(from, from + pageSize);
        state.pageRange = [from, from + state.filtered.length];

        el("count").textContent =
          `${fmtNumber(state.filtered.length)} / ${fmtNumber(state.matched.length)}` +
          (snapshot.records.length !== state.matched.length
            ? t("count.total", { n: fmtNumber(snapshot.records.length) })
            : "");
        renderPager();
        renderTimeline();
        renderRows(true);
      }

      /** Page controls. Shown only when the matched set needs more than one page. */
      function renderPager() {
        const host = el("pager");
        if (state.pageCount <= 1) {
          host.replaceChildren();
          host.hidden = true;
          return;
        }
        host.hidden = false;
        const button = (label, enabled, delta, title) =>
          node("button", {
            type: "button",
            text: label,
            title,
            ...(enabled ? {} : { disabled: "disabled" }),
            onclick: () => {
              if (!enabled) return;
              state.page = Math.min(state.pageCount - 1, Math.max(0, state.page + delta));
              recompute();
            },
          });
        const label = node("span", {
          class: "pager-label",
          text: t("pager.label", {
            page: fmtNumber(state.page + 1),
            pages: fmtNumber(state.pageCount),
            from: fmtNumber(state.pageRange[0] + 1),
            to: fmtNumber(state.pageRange[1]),
          }),
        });
        host.replaceChildren(
          button(t("pager.first"), state.page > 0, -state.page, t("pager.firstTitle")),
          button(t("pager.prev"), state.page > 0, -1, t("pager.prevTitle")),
          label,
          button(t("pager.next"), state.page < state.pageCount - 1, 1, t("pager.nextTitle")),
          button(t("pager.last"), state.page < state.pageCount - 1, state.pageCount - 1 - state.page, t("pager.lastTitle")),
        );
      }

      // ------------------------------------------------------------- timeline
      /** Append one lane's blocks and the lane itself to the timeline. */
      function appendLane(track, laneEl, blocks) {
        if (blocks.length > 0) track.append(...blocks);
        timelineHost.append(laneEl);
      }

      /**
       * Collapse runs of consecutive same-tool calls into groups.
       *
       * "Consecutive" means adjacent in dispatch order with no other tool in
       * between, which is exactly the shape of a batch of parallel reads or a
       * burst of Edits. A group keeps every span, so expanding it still lists
       * each call and each record stays selectable.
       */
      function groupSpans(spans) {
        const groups = [];
        for (const span of spans) {
          const last = groups[groups.length - 1];
          // Consecutive only: a different tool in between starts a new group, so
          // "Read ×140" cannot swallow interleaved Bash/Edit calls.
          if (last !== undefined && last.name === span.name && span.start >= last.end - 1) {
            last.spans.push(span);
            last.start = Math.min(last.start, span.start);
            last.end = Math.max(last.end, span.end);
            last.totalMs += span.durationMs;
            last.lanes = Array.from(new Set(last.spans.map((s) => s.lane))).sort((a, b) => a - b);
            continue;
          }
          groups.push({
            id: `g${groups.length}`,
            name: span.name,
            start: span.start,
            end: span.end,
            totalMs: span.durationMs,
            spans: [span],
            lanes: [span.lane],
          });
        }
        for (const group of groups) {
          group.maxLane = Math.max(...group.lanes);
          group.count = group.spans.length;
        }
        return groups;
      }

      /** One timeline block for a group; click expands its per-call list. */
      function renderGroup(group, start, span) {
        const left = ((group.start - start) / span) * 100;
        const width = Math.max(0.9, ((group.end - group.start) / span) * 100);
        const label = group.count > 1 ? `${group.name} ×${group.count}` : group.name;
        const expanded = state.expandedGroup === group.id;
        const block = node("button", {
          type: "button",
          class: "lane-block lane-block-span lane-block-group",
          title: (group.count > 1
            ? t("group.tooltip", { label, total: fmtDuration(group.totalMs), start: fmtTime(group.start), end: fmtTime(group.end) })
            : t("group.tooltipSingle", { label, total: fmtDuration(group.totalMs), start: fmtTime(group.start), end: fmtTime(group.end) })),
          style: `left:${left.toFixed(3)}%;width:${width.toFixed(3)}%`,
          onclick: (event) => {
            event.stopPropagation();
            if (group.count === 1) {
              selectRecord(group.spans[0].recordId, true);
              return;
            }
            state.expandedGroup = expanded ? null : group.id;
            renderTimeline();
          },
        });
        if (expanded) block.setAttribute("aria-current", "true");
        else if (group.spans.some((s) => s.recordId === state.selectedRecordId)) {
          block.setAttribute("aria-current", "true");
        }
        return block;
      }

      /** Per-call list for the expanded group: every record stays clickable. */
      function renderGroupDetail() {
        const host = el("group-detail");
        if (host === null) return;
        const groups = Array.isArray(state.groups) ? state.groups : [];
        const group = groups.find((g) => g.id === state.expandedGroup);
        if (group === undefined) {
          host.hidden = true;
          host.replaceChildren();
          return;
        }
        host.hidden = false;
        const head = node("div", { class: "group-detail-head" }, [
          node("span", { class: "group-detail-title", text: `${group.name} ×${group.count}` }),
          node("span", {
            class: "group-detail-meta",
            text: t("group.meta", { total: fmtDuration(group.totalMs), start: fmtTime(group.start), end: fmtTime(group.end) }),
          }),
          node("button", {
            type: "button",
            text: t("group.collapse"),
            onclick: () => {
              state.expandedGroup = null;
              renderTimeline();
            },
          }),
        ]);
        const items = group.spans.map((s, index) => {
          const row = node("button", {
            type: "button",
            class: "group-detail-item",
            title: `${s.name} · ${fmtDuration(s.durationMs)} · ${fmtTime(s.start)} → ${fmtTime(s.end)}`,
            onclick: () => selectRecord(s.recordId, true),
          }, [
            node("span", { class: "gd-index", text: `#${index + 1}` }),
            node("span", { class: "gd-name", text: s.name }),
            node("span", { class: "gd-dur", text: fmtDuration(s.durationMs) }),
            node("span", { class: "gd-time", text: `${fmtTime(s.start)} → ${fmtTime(s.end)}` }),
          ]);
          if (s.recordId === state.selectedRecordId) row.setAttribute("aria-current", "true");
          return row;
        });
        host.replaceChildren(head, node("div", { class: "group-detail-list" }, items));
      }

      function renderTimeline() {
        const snapshot = state.snapshot;
        timelineHost.replaceChildren();
        if (!snapshot || snapshot.records.length === 0) {
          // Nothing to draw: drop any open group detail too, so it cannot linger
          // above an empty timeline.
          state.groups = [];
          renderGroupDetail();
          return;
        }

        // The timeline covers THIS PAGE, not the whole session. With the full
        // range a 100-minute conversation collapses every block to sub-pixel;
        // scoping it to the page makes the same records wide enough to click.
        const pageTimes = state.filtered.map((record) => record.timestamp).filter((value) => value > 0);
        const times = pageTimes.length >= 2
          ? pageTimes
          : snapshot.records.map((record) => record.timestamp).filter((value) => value > 0);
        if (times.length < 2) return;
        const start = Math.min(...times);
        const end = Math.max(...times);
        const span = end - start || 1;

        const lanes = [
          { id: "user", label: t("lane.user"), match: (record) => record.kind === "user" },
          { id: "assistant", label: t("lane.assistant"), match: (record) => record.kind === "assistant" },
        ];

        for (const lane of lanes) {
          const track = node("div", { class: "lane-track" });
          const laneEl = node("div", { class: `lane lane-${lane.id}` }, [
            node("span", { class: "lane-label", text: lane.label }),
            track,
          ]);
          // A record without a usable timestamp cannot be placed on the axis:
          // keep it in the ledger, leave it off the timeline instead of drawing
          // it at NaN%.
          const blocks = state.filtered
            .filter((record) => lane.match(record) && Number.isFinite(record.timestamp) && record.timestamp > 0)
            .map((record) => {
            const offset = ((record.timestamp - start) / span) * 100;
            const block = node("button", {
              type: "button",
              class: "lane-block",
              title: `${kindLabel(record.kind)} · ${fmtTime(record.timestamp)} · ${record.summary}`,
              style: `left:${offset.toFixed(3)}%;width:${Math.max(0.35, 100 / Math.max(20, span / 1000)).toFixed(3)}%`,
              onclick: (event) => {
                event.stopPropagation();
                selectRecord(record.recordId, true);
              },
            });
            if (record.recordId === state.selectedRecordId) block.setAttribute("aria-current", "true");
            return block;
          });
          appendLane(track, laneEl, blocks);
        }

        // Tool lane: consecutive calls of the same tool collapse into one group.
        //
        // A busy turn can run the same tool dozens of times back to back; drawing
        // each one as its own sub-pixel block produced a solid band that said
        // nothing. A group keeps the real span and the call count, and expanding
        // it lists every call so each record stays reachable.
        const spans = Array.isArray(snapshot.totals?.toolSpans) ? snapshot.totals.toolSpans : [];
        const visibleTools = new Set(state.filtered.filter((r) => r.kind === "tool").map((r) => r.recordId));
        const shownSpans = spans
          .filter((s) => visibleTools.has(s.recordId))
          .sort((left, right) => left.start - right.start);
        const groups = groupSpans(shownSpans);
        state.groups = groups;
        const laneCount = groups.reduce((max, g) => Math.max(max, (g.maxLane ?? 0) + 1), 0);
        if (laneCount > 0) {
          const toolEl = node("div", { class: "lane lane-tool lane-tool-parallel" }, [
            node("span", { class: "lane-label", text: t("lane.tool") }),
          ]);
          const rows = new Map();
          for (const group of groups) {
            const laneIndex = group.lanes.length === 1 ? group.lanes[0] : 0;
            if (!rows.has(laneIndex)) {
              const track = node("div", { class: "lane-track lane-track-tool" });
              rows.set(laneIndex, track);
              toolEl.append(track);
            }
            rows.get(laneIndex).append(renderGroup(group, start, span));
          }
          timelineHost.append(toolEl);
        }
        renderGroupDetail();

        const peak = snapshot.totals?.peakToolConcurrency ?? 0;
        const concurrencyNote = peak > 1 ? t("timeline.concurrency", { peak: fmtNumber(peak) }) : "";

        timelineHost.append(
          node("div", {
            id: "timeline-note",
            text: t("timeline.note", { span: fmtDuration(span), concurrency: concurrencyNote }),
          }),
        );
      }

      // -------------------------------------------------------- virtual table
      function renderRows(force) {
        const rows = state.filtered;
        rowsSpacer.style.height = `${rows.length * ROW_HEIGHT}px`;
        if (rows.length === 0) {
          rowsSpacer.replaceChildren();
          state.renderedRange = [-1, -1];
          return;
        }
        const viewport = rowsHost.clientHeight || 320;
        const scrollTop = rowsHost.scrollTop;
        let startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
        let endIndex = Math.min(rows.length, Math.ceil((scrollTop + viewport) / ROW_HEIGHT) + OVERSCAN);
        if (!force && startIndex === state.renderedRange[0] && endIndex === state.renderedRange[1]) return;
        state.renderedRange = [startIndex, endIndex];

        const slice = rows.slice(startIndex, endIndex).map((record, offset) => {
          const index = startIndex + offset;
          const row = node("button", {
            type: "button",
            class: "row",
            style: `top:${index * ROW_HEIGHT}px`,
            title: record.summary,
            onclick: () => selectRecord(record.recordId, false),
          }, [
            node("span", { class: "cell idx", text: String(record.index) }),
            node("span", { class: "cell time", text: fmtTime(record.timestamp) }),
            node("span", { class: `cell kind kind-${record.kind}`, text: kindLabel(record.kind) }),
            node("span", { class: "cell", text: record.summary }),
          ]);
          if (record.recordId === state.selectedRecordId) row.setAttribute("aria-current", "true");
          return row;
        });
        rowsSpacer.replaceChildren(...slice);
      }

      rowsHost.addEventListener("scroll", () => renderRows(false));

      // ----------------------------------------------------------- inspector
      // `traj.record` is the only channel that carries a body: the list rows are
      // summaries, so selecting a record fetches its full, capped text.
      let detailSeq = 0;

      async function loadRecordDetail(sessionId, recordId) {
        const seq = (detailSeq += 1);
        try {
          const detail = await invoke("traj.record", { sessionId, recordId });
          // A late answer for a record that is no longer selected must not
          // repaint the inspector.
          if (seq !== detailSeq) return;
          if (state.selectedRecordId !== recordId || state.activeSessionId !== sessionId) return;
          state.recordDetail = detail ?? null;
          state.detailError = null;
          renderInspector();
        } catch (error) {
          if (seq !== detailSeq) return;
          if (state.selectedRecordId !== recordId) return;
          state.recordDetail = null;
          state.detailError = String(error?.message ?? error);
          renderInspector();
        }
      }

      function selectRecord(recordId, scrollIntoView) {
        state.selectedRecordId = recordId;
        state.recordDetail = null;
        state.detailFor = recordId;
        state.detailError = null;
        if (scrollIntoView) {
          const index = state.filtered.findIndex((record) => record.recordId === recordId);
          if (index >= 0) {
            rowsHost.scrollTop = Math.max(0, index * ROW_HEIGHT - rowsHost.clientHeight / 2);
          }
        }
        renderRows(true);
        renderTimeline();
        renderInspector();
        const sessionId = state.activeSessionId;
        if (sessionId !== null) void loadRecordDetail(sessionId, recordId);
      }

      function renderInspector() {
        const snapshot = state.snapshot;
        const record =
          snapshot === null
            ? undefined
            : (snapshot.records ?? []).find((candidate) => candidate.recordId === state.selectedRecordId);
        if (record === undefined) {
          inspector.replaceChildren(node("div", { class: "empty", text: t("inspector.empty") }));
          return;
        }
        // The row carries the metadata, `traj.record` carries the body: the
        // snapshot never holds message text, thinking or tool args any more.
        const detail = state.detailFor === record.recordId ? state.recordDetail : null;
        const turn = (snapshot.turns ?? []).find((candidate) => candidate.turnId === record.turnId);
        const parts = [];

        parts.push(node("h2", { text: t("inspector.record") }));
        const kv = node("dl", { class: "kv" }, [
          node("dt", { text: t("field.index") }), node("dd", { text: String(record.index) }),
          node("dt", { text: t("field.type") }), node("dd", { text: kindLabel(record.kind) }),
          node("dt", { text: t("field.time") }), node("dd", { text: fmtDateTime(record.timestamp) }),
          node("dt", { text: t("field.turn") }), node("dd", { text: record.turnId ?? "—" }),
          node("dt", { text: t("field.recordId") }), node("dd", { text: record.recordId }),
        ]);
        parts.push(kv);

        if (record.tool !== undefined || (detail?.tool !== undefined && detail?.tool !== null)) {
          const row = record.tool ?? {};
          const body = detail?.tool ?? null;
          parts.push(node("h2", { text: t("inspector.toolCall") }));
          parts.push(node("dl", { class: "kv" }, [
            node("dt", { text: t("field.name") }), node("dd", { text: row.name ?? body?.name ?? "—" }),
            node("dt", { text: t("field.status") }), node("dd", { text: row.status ?? body?.status ?? "—" }),
            node("dt", { text: t("field.duration") }),
            node("dd", { text: fmtDuration(row.durationMs ?? body?.durationMs) }),
            node("dt", { text: "callId" }), node("dd", { text: row.callId ?? body?.callId ?? "—" }),
          ]));
          if (body !== null && body.args !== null && body.args !== undefined) {
            parts.push(node("h2", { text: t("inspector.args") }), node("pre", { text: pretty(body.args) }));
            if (body.argsTruncated === true) {
              parts.push(node("div", { class: "note", text: t("inspector.contentTruncated") }));
            }
          }
          if (body !== null && body.result !== null && body.result !== undefined) {
            parts.push(node("h2", { text: t("inspector.result") }), node("pre", { text: pretty(body.result) }));
            if (body.resultTruncated === true) {
              parts.push(node("div", { class: "note", text: t("inspector.contentTruncated") }));
            }
          }
        }

        // Per-record facts ride on the list row: they come from the session log,
        // not from the host message API.
        if (record.durationMs !== null || record.usage !== null) {
          parts.push(node("h2", { text: t("inspector.messageUsage") }));
          const facts = [];
          if (record.durationMs !== null) {
            facts.push(node("dt", { text: t("field.response") }), node("dd", { text: fmtDuration(record.durationMs) }));
          }
          if (record.modelId) {
            facts.push(
              node("dt", { text: t("field.model") }),
              node("dd", { text: record.providerId ? `${record.providerId}/${record.modelId}` : record.modelId }),
            );
          }
          if (record.usage !== null) {
            const u = record.usage;
            facts.push(
              node("dt", { text: t("usage.input") }), node("dd", { text: t("unit.tok", { n: fmtNumber(u.input) }) }),
              node("dt", { text: t("usage.output") }), node("dd", { text: t("unit.tok", { n: fmtNumber(u.output) }) }),
              node("dt", { text: t("usage.cacheRead") }), node("dd", { text: t("unit.tok", { n: fmtNumber(u.cacheRead) }) }),
              node("dt", { text: t("usage.cacheWrite") }), node("dd", { text: t("unit.tok", { n: fmtNumber(u.cacheWrite) }) }),
              node("dt", { text: t("usage.reasoning") }), node("dd", { text: t("unit.tok", { n: fmtNumber(u.reasoning) }) }),
            );
          }
          parts.push(node("dl", { class: "kv" }, facts));
        }

        if (typeof detail?.thinking === "string" && detail.thinking !== "") {
          parts.push(node("h2", { text: t("inspector.thinking") }), node("pre", { text: detail.thinking }));
          if (detail.thinkingTruncated === true) {
            parts.push(node("div", { class: "note", text: t("inspector.contentTruncated") }));
          }
        }
        if (detail !== null && detail.error !== null && detail.error !== undefined) {
          parts.push(node("h2", { text: t("inspector.error") }), node("pre", { text: pretty(detail.error) }));
        }

        parts.push(node("h2", { text: t("inspector.content") }));
        if (detail === null) {
          // Nothing to show yet: the row only ever carried a summary, so the
          // body is still on its way from `traj.record`.
          parts.push(node("div", {
            class: state.detailError === null ? "empty" : "note",
            text: state.detailError === null ? t("inspector.loading") : state.detailError,
          }));
        } else {
          const body = typeof detail.content === "string" ? detail.content : "";
          parts.push(node("pre", { text: body === "" ? t("inspector.emptyContent") : body }));
          if (detail.contentTruncated === true) {
            parts.push(node("div", { class: "note", text: t("inspector.contentTruncated") }));
          }
        }

        parts.push(node("h2", { text: t("inspector.turnUsage") }));
        parts.push(
          turn === undefined
            ? node("div", { class: "empty", text: t("inspector.turnMissing") })
            : node("dl", { class: "kv" }, [
                node("dt", { text: t("field.duration") }), node("dd", { text: fmtDuration(turn.durationMs) }),
                node("dt", { text: t("field.model") }), node("dd", { text: turn.model ?? "—" }),
                node("dt", { text: t("usage.input") }), node("dd", { text: t("unit.tok", { n: fmtNumber(turn.usage.input) }) }),
                node("dt", { text: t("usage.output") }), node("dd", { text: t("unit.tok", { n: fmtNumber(turn.usage.output) }) }),
                node("dt", { text: t("usage.cacheRead") }), node("dd", { text: t("unit.tok", { n: fmtNumber(turn.usage.cacheRead) }) }),
                node("dt", { text: t("usage.cacheWrite") }), node("dd", { text: t("unit.tok", { n: fmtNumber(turn.usage.cacheWrite) }) }),
                node("dt", { text: t("usage.reasoning") }), node("dd", { text: t("unit.tok", { n: fmtNumber(turn.usage.reasoning) }) }),
              ]),
        );

        // Prompt anatomy: the snapshot carries the metadata (which snapshot, how
        // long, when), `traj.record` carries the body and its sections.
        const prompts = Array.isArray(snapshot.prompts) ? snapshot.prompts : [];
        if (prompts.length > 0) {
          let active;
          for (const prompt of prompts) {
            if (
              Number.isFinite(record.timestamp) &&
              Number.isFinite(prompt.timestamp) &&
              prompt.timestamp <= record.timestamp
            ) {
              active = prompt;
            }
          }
          if (active === undefined) active = prompts[0];
          parts.push(node("h2", { text: t("inspector.prompt") }));
          parts.push(node("dl", { class: "kv" }, [
            node("dt", { text: t("field.snapshot") }),
            node("dd", { text: `${fmtNumber(prompts.indexOf(active) + 1)} / ${fmtNumber(prompts.length)}` }),
            node("dt", { text: t("field.length") }),
            node("dd", { text: t("field.chars", { n: fmtNumber(active.length) }) }),
            node("dt", { text: t("field.time") }),
            node("dd", { text: fmtDateTime(active.timestamp) }),
          ]));
          const prompt = detail?.prompt ?? null;
          if (prompt !== null) {
            const sections = Array.isArray(prompt.sections) ? prompt.sections : [];
            if (sections.length > 0) {
              for (const section of sections) {
                parts.push(node("details", {}, [
                  node("summary", { text: t("inspector.section", { label: section.label, n: fmtNumber(section.length) }) }),
                  node("pre", { text: section.content }),
                ]));
              }
            } else if (typeof prompt.prompt === "string" && prompt.prompt !== "") {
              parts.push(node("pre", { text: prompt.prompt }));
            }
            if (prompt.truncated === true) {
              parts.push(node("div", { class: "note", text: t("inspector.contentTruncated") }));
            }
          }
        }

        inspector.replaceChildren(...parts);
      }

      function pretty(value) {
        // A capped field arrives as the JSON *text* it was cut from, so a string
        // is already displayable and must not be quoted a second time.
        if (typeof value === "string") return value;
        try {
          return JSON.stringify(value, null, 2);
        } catch {
          return String(value);
        }
      }

      // -------------------------------------------------------------- wiring
      filterInput.addEventListener("input", () => {
        state.filter = filterInput.value;
        state.page = 0;
        state.expandedGroup = null;
        recompute();
      });
      async function resolveCurrentSession() {
        try {
          const active = await withTimeout(invoke("session.getActive"), 4000, "session.getActive");
          if (active !== null && typeof active?.sessionId === "string" && active.sessionId !== "") {
            selectSession(active.sessionId);
            return true;
          }
        } catch {
          // handled by the caller
        }
        return false;
      }

      // ---------------------------------------------------------- entry points
      //
      // Two ways in, and the SECOND one is the common case:
      //
      //   1. `?piViewOpen=` / `view:open` — an explicit subject, e.g. the
      //      `trajectory.openView` command (`pi.ui.revealView({location})`).
      //      The shell writes a plain string into the query and sends
      //      `{ path: <location> }` for live retargets.
      //   2. No subject at all — clicking the work-panel tab directly. Then the
      //      view asks the host which session the user is looking at via the
      //      `session.getActive` bridge channel (no extra permission), and keeps
      //      following `session:activated`.
      //
      // Reading the list first and stopping there was the bug: with no subject the
      // panel just showed every conversation.
      const initialLocation = readLocation();

      function extractSubject(payload) {
        const candidate =
          typeof payload === "string"
            ? payload
            : typeof payload?.path === "string"
              ? payload.path
              : typeof payload?.location === "string"
                ? payload.location
                : typeof payload?.sessionId === "string"
                  ? payload.sessionId
                  : undefined;
        return typeof candidate === "string" ? candidate.trim() : "";
      }

      function withTimeout(promise, ms, label) {
        return Promise.race([
          Promise.resolve(promise),
          new Promise((_, reject) => setTimeout(() => reject(new Error(t("diag.timeout", { label }))), ms)),
        ]);
      }

      function selectSession(sessionId) {
        if (typeof sessionId !== "string") return;
        const id = sessionId.trim();
        if (id === "" || id === state.activeSessionId) return;
        openSession(id);
      }

      // Localize the static chrome before the first projection and render the
      // empty inspector, so no untranslated placeholder survives at boot.
      applyStaticTexts();
      renderInspector();

      void (async () => {
        if (initialLocation !== undefined && initialLocation !== "") {
          selectSession(initialLocation);
          return;
        }
        // Clicking the work-panel tab carries no subject; ask which conversation
        // the user is looking at. This view never lists other conversations.
        if (await resolveCurrentSession()) return;
        setStatus("status.noSession");
      })();

      // Live retarget: the shell pushed a new subject to this already-loaded view.
      bridge?.on?.("view:open", (payload) => {
        const next = extractSubject(payload);
        if (next !== "") selectSession(next);
      });

      // Follow the session the user switches to, so the panel keeps up without
      // the user hunting through the picker.
      bridge?.on?.("session:activated", (payload) => {
        if (typeof payload?.sessionId === "string") selectSession(payload.sessionId);
      });

      // Primary refresh signal: one turn settled, so the ledger has new rows.
      // Triggers are coalesced: a turn that settles after a burst of tool calls
      // used to fire one projection per event.
      bridge?.on?.("session:turnEnded", (payload) => {
        const sessionId = state.activeSessionId;
        if (sessionId === null) return;
        if (typeof payload?.sessionId === "string" && payload.sessionId !== sessionId) return;
        scheduleRefresh(sessionId);
      });

      // A model switch changes every following record's model, so re-project.
      bridge?.on?.("session:modelChanged", (payload) => {
        const sessionId = state.activeSessionId;
        if (sessionId === null) return;
        if (typeof payload?.sessionId === "string" && payload.sessionId !== sessionId) return;
        scheduleRefresh(sessionId);
      });

      startPolling();
    