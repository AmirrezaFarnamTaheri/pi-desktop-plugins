/**
 * Key Pool work-panel dock.
 *
 * Opens as a tab in the right-hand work panel, beside Files and the Browser, so
 * it is narrow by design: every pool, its keys and their live state, one line
 * each. Adding keys is one click from here too: the dialog takes a whole paste
 * (commas, semicolons or new lines) and sends it to the plugin process, which
 * owns the batch format. Choosing a strategy still belongs to the full panel.
 *
 * Data comes through the same bridge as a panel window: `window.pluginBridge`
 * routes any channel the host does not own to the plugin's `onPanelInvoke`.
 */

const bridge = window.pluginBridge;

const PREFS_KEY = "pi.keypool.dock.v1";
const POLL_MS = 3_000;
const POLL_HIDDEN_MS = 8_000;

const STATE_TEXT = {
  ready: "Ready",
  cooldown: "Cooling",
  exhausted: "No budget",
  disabled: "Off",
};

const state = {
  overview: null,
  hash: "",
  expanded: new Set(),
  showEmpty: false,
  addDialog: null,
  pollTimer: null,
  tickTimer: null,
  darkQuery: window.matchMedia("(prefers-color-scheme: dark)"),
};

/* ------------------------------------------------------------------ helpers */

const el = (id) => document.getElementById(id);

/** Copy text with a fallback for a webview that refuses the async clipboard. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/**
 * Fold state and the "show unused pools" toggle share one stored object, so the
 * dock comes back the way you left it.
 */
function readPrefs() {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    state.expanded = new Set(
      Array.isArray(parsed.expanded) ? parsed.expanded.filter((id) => typeof id === "string") : [],
    );
    state.showEmpty = parsed.showEmpty === true;
  state.revealKeys = parsed.revealKeys !== false;
  } catch {
    state.expanded = new Set();
    state.showEmpty = false;
  }
}

function writeExpanded() {
  try {
    window.localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({ expanded: [...state.expanded], showEmpty: state.showEmpty, revealKeys: state.revealKeys }),
    );
  } catch {
    /* a dock that cannot persist a fold state still works */
  }
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function formatCount(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString() : "—";
}

function setStatus(kind, message) {
  const line = el("statusLine");
  if (!message) {
    line.hidden = true;
    line.textContent = "";
    return;
  }
  line.hidden = false;
  line.className = kind === "error" ? "status is-error" : "status";
  line.textContent = message;
}

async function call(channel, payload) {
  if (!bridge || typeof bridge.invoke !== "function") {
    throw new Error("This view cannot reach the plugin bridge.");
  }
  const result = await bridge.invoke(channel, payload || {});
  if (!result || typeof result !== "object") return result;
  if (result.ok === false) throw new Error(result.error || "The plugin rejected the request.");
  return result;
}

/* ------------------------------------------------------------------- render */

function keyRow(provider, row) {
  const fragment = document.getElementById("keyTemplate").content.cloneNode(true);
  const item = fragment.querySelector(".key");

  item.querySelector(".key-label").textContent = row.label || row.id;

  const dot = item.querySelector(".dot");
  if (dot) dot.classList.add(`is-${row.health || "ok"}`);
  const badge = item.querySelector(".badge");
  badge.classList.add(`is-${row.state}`);
  const rejected = row.health === "dead" && row.lastOutcome && (row.lastOutcome.status === 401 || row.lastOutcome.status === 403);
  if (rejected) {
    badge.classList.add("is-dead");
    badge.textContent = "Rejected";
    badge.title = row.lastOutcome.message || "The provider rejected this key.";
  } else if (row.state === "cooldown" || row.state === "exhausted") {
    const until = row.cooldownUntil || (row.quota && row.quota.resetAt) || 0;
    badge.dataset.cooldownUntil = String(until);
    badge.textContent = `${STATE_TEXT[row.state]} · ${formatDuration(row.cooldownMs)}`;
  } else if (row.state === "disabled") {
    badge.textContent = "Off";
  } else {
    // The green dot is the whole message; the word "Ready" would only repeat it.
    badge.textContent = "";
    badge.classList.add("is-dot-only");
    badge.title = "Ready";
  }

  // Reveal the key itself, one audited bulk call per provider row.
  const secretCell = item.querySelector(".key-secret");
  if (secretCell) secretCell.dataset.keyId = row.id;

  const meter = item.querySelector(".meter");
  if (row.remainingShare === null || row.remainingShare === undefined) {
    meter.classList.add("is-unknown");
  } else {
    meter.querySelector("i").style.width = `${Math.max(0, Math.min(100, row.remainingShare))}%`;
    if (row.remainingShare <= 15) meter.classList.add("is-low");
  }

  const detail = row.quota && row.quota.remainingRequests !== null
    ? `${formatCount(row.quota.remainingRequests)} left · ${formatCount(row.assignedCount)} used`
    : `${formatCount(row.assignedCount)} used · budget unknown`;
  const detailNode = item.querySelector(".key-detail");
  detailNode.textContent = detail;
  if (row.lastOutcome && row.lastOutcome.message) detailNode.title = row.lastOutcome.message;

  const actions = item.querySelector(".key-actions");

  const probeBtn = make("button", "mini", "probe");
  probeBtn.type = "button";
  probeBtn.addEventListener("click", () => {
    probeBtn.disabled = true;
    probeBtn.textContent = "…";
    void (async () => {
      try {
        const result = await call("keypool.probe", { providerId: provider.providerId, keyId: row.id });
        const entry = ((result.data && result.data.results) || [])[0];
        if (entry && !entry.ok) setStatus("error", `${row.label || row.id}: ${entry.message}`);
        else setStatus("info", `${row.label || row.id}: healthy.`);
        await refresh(true);
      } catch (error) {
        setStatus("error", error instanceof Error ? error.message : String(error));
      } finally {
        probeBtn.disabled = false;
        probeBtn.textContent = "probe";
      }
    })();
  });
  actions.appendChild(probeBtn);

  const copyBtn = make("button", "mini", "copy");
  copyBtn.type = "button";
  copyBtn.title = "Copy this key to the clipboard";
  copyBtn.addEventListener("click", () => {
    void (async () => {
      try {
        const result = await call("keypool.revealKey", { providerId: provider.providerId, keyId: row.id });
        const ok = await copyText(result.data.secret);
        setStatus(ok ? "info" : "error", ok ? `${row.label || row.id}: copied.` : "Could not access the clipboard.");
      } catch (error) {
        setStatus("error", error instanceof Error ? error.message : String(error));
      }
    })();
  });
  actions.appendChild(copyBtn);

  const toggle = make("button", "mini", row.enabled ? "off" : "on");
  toggle.type = "button";
  toggle.title = row.enabled ? "Disable this key" : "Enable this key";
  toggle.addEventListener("click", () => {
    void (async () => {
      try {
        await call("keypool.updateKey", {
          providerId: provider.providerId,
          keyId: row.id,
          patch: { enabled: !row.enabled },
        });
        await refresh(true);
      } catch (error) {
        setStatus("error", error instanceof Error ? error.message : String(error));
      }
    })();
  });
  actions.appendChild(toggle);

  if (row.state === "cooldown" || row.state === "exhausted") {
    const clear_ = make("button", "mini", "clear");
    clear_.type = "button";
    clear_.title = "Clear this key's bench";
    clear_.addEventListener("click", () => {
      void (async () => {
        try {
          await call("keypool.updateKey", {
            providerId: provider.providerId,
            keyId: row.id,
            patch: { resetCooldown: true },
          });
          await refresh(true);
        } catch (error) {
          setStatus("error", error instanceof Error ? error.message : String(error));
        }
      })();
    });
    actions.appendChild(clear_);
  }

  return fragment;
}

function providerRow(provider) {
  const fragment = document.getElementById("providerTemplate").content.cloneNode(true);
  const section = fragment.querySelector(".provider");
  const head = fragment.querySelector(".provider-head");
  const body = fragment.querySelector(".provider-body");
  const summary = fragment.querySelector(".provider-summary");
  const hint = fragment.querySelector(".hint");

  fragment.querySelector(".provider-name").textContent = provider.name.replace(/\s*key pool$/i, "");

  // Compact traffic light in the collapsed row: three dots, counts in the tooltip.
  const healthMini = fragment.querySelector(".health-mini");
  const counts = provider.pool && provider.pool.total ? provider.pool.health : null;
  if (healthMini && counts) {
    for (const [cls, count] of [["is-ok", counts.ok], ["is-cooldown", counts.cooldown], ["is-dead", counts.dead]]) {
      const dot = make("span", `dot ${cls}`);
      dot.style.opacity = count > 0 ? "1" : "0.25";
      healthMini.appendChild(dot);
    }
    healthMini.title = `${counts.ok} working · ${counts.cooldown} cooling down · ${counts.dead} dead or off`;
  }

  const view = provider.pool;
  if (provider.error) {
    summary.textContent = provider.error;
    summary.classList.add("is-bad");
    body.hidden = true;
    head.disabled = true;
    return fragment;
  }

  if (view.total === 0) {
    // "no keys" on a provider that already works in PI-Desktop reads as a bug:
    // its key lives in the app's secret store, which a plugin cannot read.
    if (provider.appHasKey) {
      summary.textContent = "app key";
      summary.classList.add("is-app-key");
      summary.title = "PI-Desktop holds a working key for this provider. The pool is a separate set — add keys here to rotate.";
      if (hint) hint.textContent = "The app's key keeps working. This pool is empty.";
    } else {
      summary.textContent = "no keys";
      if (hint) hint.textContent = "Add a key in the Key Pools panel.";
    }
  } else if (view.benched > 0) {
    const next = view.nextRecoveryAt ? ` · next ${formatDuration(view.nextRecoveryAt - Date.now())}` : "";
    summary.textContent = `${view.ready}/${view.total} ready${next}`;
    summary.classList.add("is-warn");
  } else {
    summary.textContent = `${view.ready}/${view.total} ready`;
  }

  if (provider.connected === false && view.total > 0) {
    // Keys in the pool are not enough: the host needs a credential of its own before
    // the model picker will use this provider. Say so rather than showing a
    // reassuring "10/10 ready" next to a card that cannot serve.
    summary.textContent = `not connected · ${summary.textContent}`;
    summary.classList.add("is-offline");
    summary.title =
      "This pool has keys, but PI-Desktop holds no credential for it yet: press “Connect key pool” for this provider in Settings → AI providers.";
  }

  const expanded = state.expanded.has(provider.providerId);
  head.setAttribute("aria-expanded", expanded ? "true" : "false");
  body.hidden = !expanded;

  head.addEventListener("click", () => {
    const next = !state.expanded.has(provider.providerId);
    if (next) state.expanded.add(provider.providerId);
    else state.expanded.delete(provider.providerId);
    writeExpanded();
    body.hidden = !next;
    head.setAttribute("aria-expanded", next ? "true" : "false");
  });

  const list = fragment.querySelector(".keys");
  for (const row of view.keys) list.appendChild(keyRow(provider, row));

  // "No keys" is exactly when a paste box is needed, so the body always offers
  // one: opening the full panel to add a single key is a detour.
  const footer = make("div", "provider-actions");
  const addBtn = make("button", "mini", "＋ add keys");
  addBtn.type = "button";
  addBtn.title = `Paste one or more keys for ${provider.name}`;
  addBtn.addEventListener("click", () => openAddDialog(provider));
  footer.appendChild(addBtn);
  body.insertBefore(footer, hint);

  if (state.revealKeys !== false && view.total > 0) {
    void call("keypool.revealAll", { providerId: provider.providerId })
      .then((result) => {
        const secrets = (result.data && result.data.secrets) || {};
        for (const cell of fragment.querySelectorAll(".key-secret")) {
          const secret = secrets[cell.dataset.keyId];
          if (!secret) continue;
          cell.textContent = secret;
          cell.title = secret;
        }
      })
      .catch(() => {
        /* the fingerprint stays if the reveal fails */
      });
  }

  hint.textContent = view.total === 0
    ? "Use ＋ add keys below, or ⤢ for the full panel."
    : `${view.strategy.replace(/_/g, " ")} · ＋ add keys · open the panel for strategy and removal`;

  return fragment;
}

/* ------------------------------------------------------------------ add keys */

function onAddDialogKey(event) {
  if (event.key === "Escape") closeAddDialog();
}

/** Close the paste dialog, if one is open. */
function closeAddDialog() {
  if (!state.addDialog) return;
  state.addDialog.remove();
  state.addDialog = null;
  document.removeEventListener("keydown", onAddDialogKey);
}

/**
 * The paste dialog.
 *
 * It lives on `document.body`, not inside the pool row: the list is rebuilt
 * whenever a poll sees a change, and a form living inside it would be destroyed
 * under the cursor mid-paste. The whole paste goes to `keypool.addKeys` in one
 * call, so this view and the full panel can never disagree about how keys are
 * split out of a batch.
 */
function openAddDialog(provider) {
  closeAddDialog();
  const name = String(provider.name || provider.providerId).replace(/\s*key pool$/i, "");

  const backdrop = make("div", "add-backdrop");
  const card = make("div", "add-card");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "true");
  card.setAttribute("aria-label", `Add keys for ${name}`);

  card.appendChild(make("h3", "add-title", `Add keys — ${name}`));
  card.appendChild(
    make(
      "p",
      "add-help",
      "Paste one or more keys. Separate them with commas, semicolons or new lines; a key repeated in the paste is ignored.",
    ),
  );

  const field = make("textarea", "add-field");
  field.rows = 3;
  field.spellcheck = false;
  field.autocomplete = "off";
  field.placeholder = "sk-…, sk-…, sk-…";
  field.setAttribute("aria-label", "API keys");
  card.appendChild(field);

  const status = make("p", "add-status");
  status.hidden = true;
  status.setAttribute("role", "status");
  card.appendChild(status);

  const actions = make("div", "add-actions");
  const cancel = make("button", "mini", "Cancel");
  cancel.type = "button";
  const submit = make("button", "add-submit", "Add keys");
  submit.type = "button";
  actions.appendChild(cancel);
  actions.appendChild(submit);
  card.appendChild(actions);

  const showStatus = (kind, message) => {
    status.hidden = false;
    status.className = kind === "error" ? "add-status is-error" : "add-status";
    status.textContent = message;
  };

  submit.addEventListener("click", () => {
    if (!field.value.trim()) {
      showStatus("error", "Paste at least one key.");
      return;
    }
    submit.disabled = true;
    submit.textContent = "Adding…";
    void (async () => {
      try {
        const result = await call("keypool.addKeys", {
          providerId: provider.providerId,
          text: field.value,
        });
        const data = result.data || {};
        const added = (data.added || []).length;
        const rejected = data.rejected || [];
        const ignored = Number(data.duplicates) || 0;
        if (rejected.length > 0) {
          // Keep the dialog open so a corrected paste can be dropped straight in.
          field.value = "";
          showStatus(
            "error",
            `${added} added, ${rejected.length} rejected — ${rejected
              .map((entry) => `${entry.masked}: ${entry.error}`)
              .join("; ")}`,
          );
        } else {
          closeAddDialog();
          const repeated = ignored > 0 ? ` ${ignored} repeated in the paste ignored.` : "";
          setStatus("info", `${name}: ${added === 1 ? "1 key added" : `${added} keys added`}.${repeated}`);
        }
        await refresh(true);
      } catch (error) {
        showStatus("error", error instanceof Error ? error.message : String(error));
      } finally {
        submit.disabled = false;
        submit.textContent = "Add keys";
      }
    })();
  });

  cancel.addEventListener("click", closeAddDialog);
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) closeAddDialog();
  });

  backdrop.appendChild(card);
  document.body.appendChild(backdrop);
  state.addDialog = backdrop;
  document.addEventListener("keydown", onAddDialogKey);
  field.focus();
}

function render() {
  const overview = state.overview;
  const host = el("providers");
  clear(host);
  if (!overview) return;

  let ready = 0;
  let total = 0;
  const configured = [];
  const starters = [];
  for (const provider of overview.providers) {
    if (provider.pool) {
      ready += provider.pool.ready;
      total += provider.pool.total;
    }
    // Providers you configured in PI-Desktop always show, even with an empty
    // pool: that is the one you came here to watch. The starter catalogue
    // collapses into a single row so it can never bury them.
    if (provider.origin === "app") configured.push(provider);
    else starters.push(provider);
  }

  for (const provider of configured) host.appendChild(providerRow(provider));

  if (starters.length > 0) {
    if (state.showEmpty) {
      for (const provider of starters) host.appendChild(providerRow(provider));
    }
    const toggle = make(
      "button",
      "show-empty",
      state.showEmpty ? "Hide starter pools" : `${starters.length} starter pool${starters.length === 1 ? "" : "s"}`,
    );
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", state.showEmpty ? "true" : "false");
    toggle.addEventListener("click", () => {
      state.showEmpty = !state.showEmpty;
      writeExpanded();
      render();
    });
    host.appendChild(toggle);
  }

  const tally = el("tally");
  tally.textContent = total === 0 ? "no keys" : `${ready}/${total}`;
  tally.title = total === 0
    ? "No keys in any pool yet"
    : `${ready} of ${total} keys ready across ${configured.length} configured pool${configured.length === 1 ? "" : "s"}`;
  tally.classList.toggle("is-empty", total === 0);

  if (!overview.probeSupported) {
    setStatus("error", "This build does not expose net.fetch, so keys cannot be probed.");
  }
}

/** Keep the countdown badges honest between polls without rebuilding the DOM. */
function tickCountdowns() {
  const now = Date.now();
  for (const badge of document.querySelectorAll("[data-cooldown-until]")) {
    const until = Number(badge.dataset.cooldownUntil);
    if (!Number.isFinite(until) || until <= 0) continue;
    const label = badge.textContent.split("·")[0].trim();
    badge.textContent = until > now ? `${label} · ${formatDuration(until - now)}` : label;
  }
}

/* --------------------------------------------------------------------- data */

function fingerprint(overview) {
  // Only fields that change meaning, never the raw clock, so a poll that merely
  // advances a countdown does not rebuild the list.
  return JSON.stringify(
    overview.providers.map((provider) => ({
      id: provider.providerId,
      error: provider.error,
      strategy: provider.pool ? provider.pool.strategy : null,
      keys: provider.pool
        ? provider.pool.keys.map((row) => [
            row.id,
            row.label,
            row.state,
            row.enabled,
            row.assignedCount,
            row.state === "ready" ? 0 : row.cooldownUntil,
            row.quota,
            row.lastOutcome ? row.lastOutcome.status : null,
          ])
        : null,
    })),
  );
}

async function refresh(force) {
  try {
    const result = await call("keypool.overview");
    state.overview = result.data;
    const next = fingerprint(result.data);
    if (force || next !== state.hash) {
      state.hash = next;
      render();
    }
    if (result.data.probeSupported && el("statusLine").classList.contains("is-error")) setStatus("info", "");
  } catch (error) {
    setStatus("error", error instanceof Error ? error.message : String(error));
  }
}

/* ------------------------------------------------------------------- events */

function startPolling() {
  stopPolling();
  const cadence = document.hidden ? POLL_HIDDEN_MS : POLL_MS;
  state.pollTimer = window.setInterval(() => void refresh(false), cadence);
  state.tickTimer = window.setInterval(tickCountdowns, 1_000);
}

function stopPolling() {
  if (state.pollTimer) window.clearInterval(state.pollTimer);
  if (state.tickTimer) window.clearInterval(state.tickTimer);
  state.pollTimer = null;
  state.tickTimer = null;
}

function applyTheme() {
  // The view inherits the host theme; only an explicit override is stored.
  const theme = window.localStorage.getItem("pi.keypool.dock.theme");
  if (theme === "light" || theme === "dark") document.documentElement.setAttribute("data-theme", theme);
  else document.documentElement.removeAttribute("data-theme");
}

function bindEvents() {
  el("refreshBtn").addEventListener("click", () => void refresh(true));
  el("openPanelBtn").addEventListener("click", () => {
    void (async () => {
      try {
        await call("keypool.openPanel");
      } catch (error) {
        setStatus("error", error instanceof Error ? error.message : String(error));
      }
    })();
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refresh(false);
    startPolling();
  });
}

/* -------------------------------------------------------------------- init */

async function init() {
  readPrefs();
  applyTheme();
  bindEvents();
  await refresh(true);
  startPolling();
}

/** Test surface for the verification harness; unused in normal operation. */
window.__keyPoolDock = { state, refresh, render, fingerprint, formatDuration, openAddDialog, closeAddDialog };

void init();
