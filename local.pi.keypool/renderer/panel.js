/**
 * Key Pool panel.
 *
 * A panel window has no `pi` object. It talks to the plugin process through
 * `window.pluginBridge.invoke(channel, payload)`: the host routes everything it
 * does not own itself to the plugin's `onPanelInvoke`. Nothing here can reach the
 * network or the filesystem, which is why the pool is edited through this panel
 * and not from the renderer directly.
 *
 * Re-render policy: a poll replaces the provider list only when the data changed
 * *and* no field inside the list has focus, so typing a key is never interrupted
 * by the two-second refresh.
 */

const bridge = window.pluginBridge;

const PREFS_KEY = "pi.keypool.prefs.v1";
const POLL_MS = 2_000;
const POLL_HIDDEN_MS = 8_000;

const STRATEGY_LABELS = {
  round_robin: "Round robin",
  least_recently_used: "Least recently used",
  least_used: "Fewest requests",
  weighted: "Weighted",
};

const state = {
  overview: null,
  hash: "",
  status: "loading",
  busy: false,
  prefs: { theme: "auto", revealKeys: false, collapsedPools: [] },
  // providerId → { keyId: secret } for the cards the operator chose to reveal.
  // Secrets live here and nowhere else in the page: never on a DOM node, so a
  // re-render cannot carry them along and nothing can read them back as data.
  revealed: new Map(),
  pollTimer: null,
  tickTimer: null,
  darkQuery: window.matchMedia("(prefers-color-scheme: dark)"),
};

/* ------------------------------------------------------------------ helpers */

function el(id) {
  return document.getElementById(id);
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

/* --------------------------------------------------------- card fold state */

/**
 * Which cards are folded, kept in the stored preference so a re-render does not
 * pop every card open again. Both the card builder and the delegated click
 * handler need them; while these two names had no definition, the first card the
 * panel ever built threw `isPoolCollapsed is not defined`, and `refresh` swallowed
 * that into the status line — an empty panel with an error nobody could act on.
 */
function isPoolCollapsed(providerId) {
  return state.prefs.collapsedPools.includes(String(providerId));
}

function setPoolCollapsed(providerId, collapsed) {
  const id = String(providerId);
  const ids = state.prefs.collapsedPools.filter((entry) => entry !== id);
  if (collapsed) ids.push(id);
  state.prefs.collapsedPools = ids.slice(-200);
  writePrefs();
}

/* ----------------------------------------------------- key list visibility */

/**
 * The traffic light: green can serve a request now, orange is benched and recovers
 * on its own, red was rejected or switched off. The bar is proportional, so a
 * glance answers "is this pool healthy?" without reading every row.
 */


/**
 * The stored preferences, with a default that never reveals anything.
 *
 * `revealKeys` used to default to true, and `parsed.revealKeys !== false` kept it
 * true for every panel that had never been clicked — so the first render of a
 * fresh install asked the plugin for every key of every pool. Only an explicit
 * `true` in the stored object turns the switch on now.
 */
function readPrefs() {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return { theme: "auto", revealKeys: false, collapsedPools: [] };
    const parsed = JSON.parse(raw);
    const ids = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === "string").slice(0, 200) : []);
    return {
      theme: ["auto", "light", "dark"].includes(parsed.theme) ? parsed.theme : "auto",
      revealKeys: parsed.revealKeys === true,
      collapsedPools: ids(parsed.collapsedPools),
    };
  } catch {
    return { theme: "auto", revealKeys: false, collapsedPools: [] };
  }
}

function writePrefs() {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs));
  } catch {
    /* a panel that cannot persist a preference still works */
  }
}

function applyTheme() {
  const theme = state.prefs.theme;
  if (theme === "auto") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", theme);
  el("themeBtn").textContent = `Theme: ${theme === "auto" ? "Auto" : theme === "light" ? "Light" : "Dark"}`;
}

/**
 * Paint the header traffic light. Counts, never decoration: a category with no keys
 * fades out so the row still reads at a glance.
 */
function paintHealth(card, view) {
  const health = view.health || { ok: 0, cooldown: 0, dead: 0 };
  for (const dot of card.querySelectorAll(".card-health .dot")) {
    const kind = dot.dataset.health;
    const count = health[kind] || 0;
    dot.className = `dot is-${kind}`;
    dot.style.opacity = count > 0 ? "1" : "0.28";
  }
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/** Relative time for "last probe" and "last synced" lines. */
function formatWhen(timestamp) {
  const at = Number(timestamp);
  if (!Number.isFinite(at) || at <= 0) return "never";
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 45) return "just now";
  if (seconds < 90) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Grouped digits; an absent number is a dash, never a zero. */
function formatNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && value !== null && value !== undefined ? number.toLocaleString() : "—";
}

function setStatus(kind, message) {
  const line = el("statusLine");
  if (!message) {
    line.hidden = true;
    line.textContent = "";
    return;
  }
  line.hidden = false;
  line.className = kind === "error" ? "statusline is-error" : "statusline";
  line.textContent = message;
}

async function call(channel, payload) {
  if (!bridge || typeof bridge.invoke !== "function") {
    throw new Error("This panel cannot reach the plugin bridge.");
  }
  const result = await bridge.invoke(channel, payload || {});
  if (!result || typeof result !== "object") return result;
  if (result.ok === false) throw new Error(result.error || "The plugin rejected the request.");
  return result;
}

function notify(message, level) {
  // Best effort: the host owns the toast UI, and a panel without it still works.
  try {
    void bridge.invoke("ui.showToast", { message, level: level || "info" });
  } catch {
    /* ignore */
  }
}

/**
 * An installed plugin version that does not implement a channel answers
 * `unknown channel <name>`. That is a fact about the build, not something an
 * operator can act on, so the panel answers with the route that does work.
 */
function explainFailure(cause, fallback) {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (fallback && /unknown channel/i.test(message)) return fallback;
  return message;
}

const NO_ADD_PROVIDER =
  "This build cannot create providers from the panel. Add the provider in Settings → AI providers, then press Sync here.";
const NO_AUTH_START =
  "This build cannot start a sign-in from the panel. Connect the provider in Settings → AI providers (Connect key pool), then press Refresh here.";

/** The pool id is a file name and a host provider id, so it has one shape. */
const PROVIDER_ID_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;

/* ------------------------------------------------------------ add provider */

function showProviderError(message) {
  const form = el("addProviderForm");
  if (!form) return;
  const error = form.querySelector(".provider-error");
  error.hidden = !message;
  error.textContent = message || "";
}

/** The one place that opens or closes the add-provider form. */
function openProviderForm(open) {
  const form = el("addProviderForm");
  const button = el("addProviderBtn");
  if (!form) return;
  form.hidden = !open;
  if (button) button.setAttribute("aria-expanded", String(open));
  if (open) {
    showProviderError("");
    form.querySelector(".provider-id-input").focus();
    return;
  }
  form.reset();
  showProviderError("");
}

/** What the operator typed. `models` is a list of ids, never a sentence. */
function readProviderForm() {
  const form = el("addProviderForm");
  return {
    providerId: form.querySelector(".provider-id-input").value.trim().toLowerCase(),
    name: form.querySelector(".provider-name-input").value.trim(),
    baseUrl: form.querySelector(".provider-url-input").value.trim(),
    apiStyle: form.querySelector(".provider-style-select").value,
    models: form
      .querySelector(".provider-models-input")
      .value.split(/[\s,]+/)
      .map((id) => id.trim())
      .filter(Boolean),
  };
}

/**
 * The same checks the plugin makes, made here first: a round trip to be told the
 * id has a space in it is a worse answer than the one under the field.
 */
function providerFormProblem(values) {
  if (!PROVIDER_ID_PATTERN.test(values.providerId)) {
    return "The provider id is lower-case letters, digits, dashes or underscores — e.g. my-gateway.";
  }
  if (!values.name) return "Give the provider a name: it is what the model picker shows.";
  if (!/^https?:\/\/\S+$/i.test(values.baseUrl)) return "The base URL must start with http:// or https://.";
  return "";
}

async function addProvider() {
  const values = readProviderForm();
  const problem = providerFormProblem(values);
  if (problem) {
    showProviderError(problem);
    return;
  }
  showProviderError("");
  try {
    await call("keypool.addProvider", values);
    openProviderForm(false);
    notify(`${values.name} added to the pool.`);
    // Said after the refresh, because a refresh clears the status line: the
    // reload notice is the whole reason the operator knows to restart.
    await refresh(true);
    setStatus("info", `${values.name} added. ${RELOAD_NOTICE}`);
  } catch (cause) {
    showProviderError(explainFailure(cause, NO_ADD_PROVIDER));
  }
}

/* ------------------------------------------------------------------ render */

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

function providerCard(provider) {
  const fragment = document.getElementById("providerTemplate").content.cloneNode(true);
  const card = fragment.querySelector(".card");
  card.dataset.providerId = provider.providerId;

  card.querySelector(".provider-name").textContent = provider.name;
  card.querySelector(".provider-endpoint").textContent = `${provider.baseUrl} · ${provider.apiStyle}`;

  // The chip says where the provider came from. A pool the operator added in this
  // panel is not part of the curated starter catalogue and must not be labelled so.
  const originLabel = provider.origin === "app" ? "from PI-Desktop" : provider.origin === "custom" ? "added here" : "starter";
  const chip = make("span", "chip", originLabel);
  if (provider.appHasKey) {
    chip.classList.add("is-app-key");
    chip.title = "PI-Desktop holds a key for this provider; the pool keeps its own.";
  }
  card.querySelector(".card-toggle").insertBefore(chip, card.querySelector(".card-health"));

  if (provider.connected === false) {
    const offline = make("span", "chip is-offline", "not connected");
    offline.title =
      "PI-Desktop holds no credential for this pool yet. Add keys, then press “Connect key pool” for this provider in Settings → AI providers — keys alone cannot serve a request.";
    card.querySelector(".card-toggle").insertBefore(offline, card.querySelector(".card-health"));
  }

  const select = card.querySelector(".strategy-select");
  for (const strategy of provider.strategies || []) {
    const option = make("option", null, STRATEGY_LABELS[strategy] || strategy);
    option.value = strategy;
    select.appendChild(option);
  }
  if (provider.pool) select.value = provider.pool.strategy;
  select.addEventListener("change", () => {
    void run(async () => {
      await call("keypool.setStrategy", {
        providerId: provider.providerId,
        strategy: select.value,
      });
      notify("Rotation strategy updated.");
      await refresh(true);
    });
  });

  card.querySelector(".probe-provider").addEventListener("click", () => {
    void probe(provider.providerId, null, card.querySelector(".probe-provider"));
  });

  // Copy every enabled key at once: label and key, one per line.
  card.querySelector(".copy-all").addEventListener("click", () => {
    void run(async () => {
      try {
        const result = await call("keypool.exportKeys", { providerId: provider.providerId });
        const count = Number(result.data.count) || 0;
        if (count === 0) {
          notify("No enabled keys to copy.");
          return;
        }
        const ok = await copyText(result.data.text);
        notify(ok ? `Copied ${count} key${count === 1 ? "" : "s"}.` : "Could not access the clipboard.", ok ? "info" : "error");
      } catch (cause) {
        notify(cause instanceof Error ? cause.message : String(cause), "error");
      }
    });
  });

  /**
   * Signing in belongs to the host, not to this page: a plugin provider declared
   * `authKind: "oauth"` is asked for its credential through PI-Desktop's own
   * Connect flow, so the only thing the panel can do is ask the plugin to start
   * that flow. Without this, a provider whose pool has keys could never be
   * connected from here — the card only printed a tooltip pointing at Settings.
   */
  const authBtn = card.querySelector(".auth-start");
  if (authBtn) {
    authBtn.hidden = provider.connected !== false;
    if (provider.connected === false) {
      authBtn.addEventListener("click", () => {
        authBtn.disabled = true;
        void run(async () => {
          try {
            const result = await call("keypool.authStart", { providerId: provider.providerId });
            const data = (result && result.data) || {};
            const message =
              typeof data.message === "string" && data.message
                ? data.message
                : `Signing in to ${provider.name}. Finish in the window PI-Desktop opened, then press Refresh.`;
            // After the refresh: a poll clears the status line.
            await refresh(true);
            setStatus("info", message);
          } catch (cause) {
            setStatus("error", explainFailure(cause, NO_AUTH_START));
          } finally {
            authBtn.disabled = false;
          }
        });
      });
    }
  }

  const rows = card.querySelector(".keys-body");
  const empty = card.querySelector(".empty");
  const tableWrap = card.querySelector(".table-wrap");
  const legend = card.querySelector(".health-legend");
  const toggleCard = card.querySelector(".card-toggle");
  const cardBody = card.querySelector(".card-body");
  const readyChip = card.querySelector(".card-ready");
  const form = card.querySelector(".add-form");
  const openAdd = card.querySelector(".add-key-open");
  const cancelAdd = card.querySelector(".add-cancel");
  const error = card.querySelector(".form-error");

  const editBox = card.querySelector(".key-edit");
  const editTarget = card.querySelector(".edit-target");
  const editLabel = card.querySelector(".edit-label");
  const editWeight = card.querySelector(".edit-weight");
  const editSecret = card.querySelector(".edit-secret");
  const editEnabled = card.querySelector(".edit-enabled");
  const editError = card.querySelector(".edit-error");
  let editingId = null;

  // Paint the restored state. The click itself is handled once, by delegation in
  // bindEvents, so a re-render can never leave a card without its toggle.
  const applyExpanded = (open) => {
    cardBody.hidden = !open;
    toggleCard.setAttribute("aria-expanded", String(open));
    card.classList.toggle("is-open", open);
  };
  const showForm = (open) => {
    form.hidden = !open;
    openAdd.setAttribute("aria-expanded", String(open));
    if (open) {
      editBox.hidden = true;
      form.querySelector(".secrets-input").focus();
    } else {
      form.reset();
      error.hidden = true;
    }
  };
  const showEdit = (row) => {
    editingId = row ? row.id : null;
    editBox.hidden = !row;
    if (!row) return;
    form.hidden = true;
    editTarget.textContent = row.label || row.id;
    editLabel.value = row.label || "";
    editWeight.value = String(row.weight || 1);
    editSecret.value = "";
    editEnabled.checked = row.enabled !== false;
    editError.hidden = true;
    editLabel.focus();
  };

  openAdd.addEventListener("click", () => showForm(form.hidden));
  cancelAdd.addEventListener("click", () => showForm(false));
  card.querySelector(".edit-cancel").addEventListener("click", () => showEdit(null));
  card.querySelector(".edit-save").addEventListener("click", () => {
    if (!editingId) return;
    const keyId = editingId;
    void run(async () => {
      try {
        const patch = {
          label: editLabel.value,
          weight: Number(editWeight.value) || 1,
          enabled: editEnabled.checked,
        };
        if (editSecret.value.trim()) patch.secret = editSecret.value.trim();
        await call("keypool.updateKey", { providerId: provider.providerId, keyId, patch });
        showEdit(null);
        notify("Key updated.");
        await refresh(true);
      } catch (cause) {
        editError.hidden = false;
        editError.textContent = cause instanceof Error ? cause.message : String(cause);
      }
    });
  });

  applyExpanded(!isPoolCollapsed(provider.providerId));

  if (provider.error) {
    readyChip.textContent = "unreadable";
    legend.hidden = false;
    legend.classList.add("is-bad");
    legend.textContent = `Could not read this pool: ${provider.error}`;
    tableWrap.hidden = true;
    empty.hidden = true;
  } else {
    const view = provider.pool;
    // A provider that already works in PI-Desktop has its key in the app's
    // secret store, which this plugin never reads. Saying "no keys" there reads
    // as a bug, so the empty state names the difference instead.
    const appHasKey = Boolean(provider.appHasKey);
    readyChip.textContent = view.total ? `${view.ready}/${view.total} ready` : appHasKey ? "app key" : "no keys";
    paintHealth(card, view);

    if (view.total === 0) {
      legend.hidden = true;
      empty.textContent = appHasKey
        ? "Pool empty. Your existing key keeps working; it lives in PI-Desktop and this plugin cannot read it."
        : "No keys yet. Use Add keys above.";
    } else {
      const health = view.health || { ok: 0, cooldown: 0, dead: 0 };
      legend.hidden = false;
      legend.textContent = [
        `${health.ok} working`,
        `${health.cooldown} cooling down`,
        `${health.dead} dead or off`,
        provider.pinnedSessions
          ? `${provider.pinnedSessions} pinned session${provider.pinnedSessions === 1 ? "" : "s"}`
          : null,
        view.nextRecoveryAt ? `next recovery in ${formatDuration(view.nextRecoveryAt - Date.now())}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
    }

    tableWrap.hidden = view.total === 0;
    empty.hidden = view.total !== 0;
    for (const row of view.keys) rows.appendChild(keyRow(provider, row, { onEdit: showEdit }));

    // No reveal here, deliberately. `render` runs from the two-second poll, and
    // asking for every key from a poll put the plaintext on screen (and an
    // "at the operator's request" line in the plugin's audit log) twice a minute
    // with nobody pressing anything. `revealVisibleKeys` is the only caller of
    // `keypool.revealAll`, and it runs from the click on the keys switch.
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    error.hidden = true;
    const field = form.querySelector(".secrets-input");
    const label = form.querySelector(".label-input").value.trim();
    const weight = Number(form.querySelector(".weight-input").value) || 1;
    if (!field.value.trim()) {
      error.hidden = false;
      error.textContent = "Paste at least one key.";
      return;
    }
    void run(async () => {
      try {
        // One call for the whole paste: the plugin process owns the batch format
        // (commas, semicolons or new lines) and the numbering of the labels, so the
        // panel and the dock cannot drift apart on what a batch means.
        const result = await call("keypool.addKeys", {
          providerId: provider.providerId,
          text: field.value,
          label,
          weight,
        });
        const data = result.data || {};
        const added = (data.added || []).length;
        const rejected = data.rejected || [];
        const ignored = Number(data.duplicates) || 0;
        // The secrets leave the DOM as soon as they are stored.
        form.reset();
        if (rejected.length > 0) {
          error.hidden = false;
          error.textContent = `${added} added, ${rejected.length} rejected — ${rejected
            .map((entry) => `${entry.masked}: ${entry.error}`)
            .join("; ")}`;
        } else if (ignored > 0) {
          error.hidden = false;
          error.textContent = `${added} added, ${ignored} repeated in the paste and ignored.`;
        } else {
          showForm(false);
        }
        notify(added === 1 ? "1 key added." : `${added} keys added.`);
        await refresh(true);
      } catch (cause) {
        // A refusal — a duplicate, a pool at its key limit, a key under eight
        // characters — is thrown by the plugin with a message written for the
        // person pasting. The page-wide status line lives above the cards, so a
        // paste that was refused used to look like a paste that did nothing.
        error.hidden = false;
        error.textContent = explainFailure(cause, "This build cannot add keys from the panel.");
      }
    });
  });

  return fragment;
}

function keyRow(provider, row, handlers = {}) {
  const fragment = document.getElementById("keyRowTemplate").content.cloneNode(true);
  const tr = fragment.querySelector(".key-row");
  tr.dataset.keyId = row.id;

  tr.querySelector(".key-label").textContent = row.label || row.id;

  // The key only ever reaches the DOM as the text of this cell, and only while
  // the operator has the reveal switch on. It is never stored on the node — not
  // in `dataset`, not in an attribute — because a copy of the secret in a data
  // attribute survives re-renders and is readable by anything that can read the
  // page. The masked digest is what every other state shows.
  const value = tr.querySelector(".key-value");
  value.dataset.keyId = row.id;
  const revealedFor = state.prefs.revealKeys ? state.revealed.get(provider.providerId) : null;
  const secret = revealedFor && Object.hasOwn(revealedFor, row.id) ? String(revealedFor[row.id] || "") : "";
  value.textContent = secret || row.masked;
  if (!secret) value.classList.add("is-hidden-value");

  const badge = tr.querySelector(".badge");
  const badgeText = tr.querySelector(".badge-text");
  const dot = tr.querySelector(".dot");
  badge.classList.add(`is-${row.state}`);
  if (dot) dot.classList.add(`is-${row.health || "ok"}`);

  const rejected =
    row.health === "dead" && row.lastOutcome && (row.lastOutcome.status === 401 || row.lastOutcome.status === 403);
  if (rejected) {
    badgeText.textContent = "Rejected";
    badge.title = row.lastOutcome.message || `HTTP ${row.lastOutcome.status}`;
  } else if (row.state === "cooldown" || row.state === "exhausted") {
    badge.dataset.cooldownUntil = String(row.cooldownUntil || row.quota.resetAt || 0);
    const label = row.state === "exhausted" ? "Out of budget" : "Cooling down";
    badgeText.textContent = `${label} · ${formatDuration(row.cooldownMs)}`;
  } else if (row.state === "disabled") {
    badgeText.textContent = "Off";
  } else {
    // A green dot already says "ready"; printing the word as well just doubles it.
    badgeText.textContent = "";
    badge.classList.add("is-dot-only");
    badge.title = "Ready";
    badge.setAttribute("aria-label", "Ready");
  }

  tr.querySelector(".col-assigned").textContent = formatNumber(row.assignedCount);

  // Budget is only shown when a probe actually reported one. Anything else is
  // "unknown" — never a zero standing in for a number nobody measured.
  const quotaText = tr.querySelector(".quota-text");
  const bar = tr.querySelector(".quota-bar");
  const quota = row.quota || {};
  if (quota.remainingRequests !== null && quota.remainingRequests !== undefined) {
    quotaText.textContent =
      quota.limitRequests !== null && quota.limitRequests !== undefined
        ? `${formatNumber(quota.remainingRequests)} / ${formatNumber(quota.limitRequests)} left`
        : `${formatNumber(quota.remainingRequests)} left`;
    if (row.remainingShare !== null && row.remainingShare !== undefined) {
      bar.querySelector("i").style.width = `${Math.max(0, Math.min(100, row.remainingShare))}%`;
      if (row.remainingShare <= 15) bar.classList.add("is-low");
    } else {
      bar.hidden = true;
    }
  } else {
    quotaText.textContent = "unknown";
    quotaText.classList.add("is-unknown");
    bar.hidden = true;
  }

  const probeCell = tr.querySelector(".col-probe");
  if (row.lastOutcome) {
    const status = row.lastOutcome.status === null ? "no response" : `HTTP ${row.lastOutcome.status}`;
    probeCell.textContent = `${status} · ${formatWhen(row.lastOutcome.at)}`;
    probeCell.title = row.lastOutcome.message || "";
  } else {
    probeCell.textContent = "never";
  }

  const actions = tr.querySelector(".row-actions");

  const probeBtn = make("button", "row-btn", "Probe");
  probeBtn.type = "button";
  probeBtn.addEventListener("click", () => void probe(provider.providerId, row.id, probeBtn));
  actions.appendChild(probeBtn);

  const copyBtn = make("button", "row-btn", "Copy");
  copyBtn.type = "button";
  copyBtn.title = "Copy this key to the clipboard";
  copyBtn.addEventListener("click", () => {
    void (async () => {
      try {
        // Click-time fetch, one key at a time: the value is not cached on the node
        // any more, so a copy is always attributable to the click that asked for it.
        const result = await call("keypool.revealKey", {
          providerId: provider.providerId,
          keyId: row.id,
          operator: true,
        });
        const ok = await copyText(result.data.secret);
        notify(ok ? "Key copied." : "Could not access the clipboard.", ok ? "info" : "error");
      } catch (cause) {
        notify(cause instanceof Error ? cause.message : String(cause), "error");
      }
    })();
  });
  actions.appendChild(copyBtn);

  const editBtn = make("button", "row-btn", "Edit");
  editBtn.type = "button";
  editBtn.addEventListener("click", () => {
    if (typeof handlers.onEdit === "function") handlers.onEdit(row);
  });
  actions.appendChild(editBtn);

  const toggle = make("button", "row-btn", row.enabled ? "Disable" : "Enable");
  toggle.type = "button";
  toggle.addEventListener("click", () => {
    void run(async () => {
      await call("keypool.updateKey", {
        providerId: provider.providerId,
        keyId: row.id,
        patch: { enabled: !row.enabled },
      });
      await refresh(true);
    });
  });
  actions.appendChild(toggle);

  if (row.state === "cooldown" || row.state === "exhausted" || row.backoffLevel > 0) {
    const reset = make("button", "row-btn", "Clear bench");
    reset.type = "button";
    reset.addEventListener("click", () => {
      void run(async () => {
        await call("keypool.updateKey", {
          providerId: provider.providerId,
          keyId: row.id,
          patch: { resetCooldown: true },
        });
        await refresh(true);
      });
    });
    actions.appendChild(reset);
  }

  const remove = make("button", "row-btn is-danger", "Remove");
  remove.type = "button";
  remove.addEventListener("click", () => {
    if (!window.confirm(`Remove the key "${row.label || row.id}" from this pool?`)) return;
    void run(async () => {
      await call("keypool.removeKey", { providerId: provider.providerId, keyId: row.id });
      notify("Key removed.");
      await refresh(true);
    });
  });
  actions.appendChild(remove);

  return fragment;
}

/**
 * One line that says what sync did: this is the answer to "is syncing working?"
 * — when it last ran, how many providers it found, what it merged in, and what it
 * had to skip.
 */
function describeSync(status) {
  if (!status) return "Not synced from PI-Desktop yet — press Sync.";
  const parts = [
    `Synced ${formatWhen(status.at)}`,
    `${status.synced} provider${status.synced === 1 ? "" : "s"} from PI-Desktop`,
  ];
  if (status.modelsMerged > 0) {
    parts.push(`merged ${status.modelsMerged} model${status.modelsMerged === 1 ? "" : "s"} into existing pools`);
  }
  if (status.error) parts.push(`error: ${status.error}`);
  if (Array.isArray(status.skipped) && status.skipped.length > 0) {
    parts.push(`skipped ${status.skipped.map((row) => `${row.name} (${row.reason})`).join(", ")}`);
  }
  return parts.join(" · ");
}

/**
 * The one thing a sync cannot do: hand the running app a new provider list. A
 * packaged host reads the manifest at load and drains its runtime provider queue
 * once at startup, so a provider added mid-session is only selectable after a
 * reload. Nothing is shown when the change did apply.
 */
const RELOAD_NOTICE = "provider list updated — reload PI-Desktop to select the new models";

function render() {
  const host = el("providers");
  clear(host);
  const overview = state.overview;
  if (!overview) return;
  // Providers you configured in PI-Desktop come first, always expanded: those
  // are the pools worth watching. The starter catalogue collapses into one
  // details block so it cannot bury them.
  // Providers you configured in PI-Desktop, and the ones you added in this panel,
  // come first and stay expanded: those are the pools worth watching. Only the
  // curated starter catalogue collapses into one details block, so it cannot bury
  // them.
  const configured = overview.providers.filter(
    (provider) => provider.origin === "app" || provider.origin === "custom",
  );
  const starters = overview.providers.filter(
    (provider) => provider.origin !== "app" && provider.origin !== "custom",
  );
  for (const provider of configured) host.appendChild(providerCard(provider));
  if (starters.length > 0) {
    const wrap = make("details", "starters");
    const summary = make(
      "summary",
      null,
      `${starters.length} starter pool${starters.length === 1 ? "" : "s"} — providers this plugin can pool but that are not configured in PI-Desktop`,
    );
    wrap.appendChild(summary);
    for (const provider of starters) wrap.appendChild(providerCard(provider));
    host.appendChild(wrap);
  }
  el("dataDirLine").textContent = overview.dataDir
    ? `Key files: ${overview.dataDir}`
    : "Key files: (data directory unavailable)";
  // One extra line only while the running app is behind the merged list.
  el("syncLine").textContent =
    overview.sync && overview.sync.needsReload
      ? `${RELOAD_NOTICE} · ${describeSync(overview.sync)}`
      : describeSync(overview.sync);
  if (!overview.probeSupported) {
    setStatus("error", "This PI-Desktop build does not expose net.fetch, so keys cannot be probed.");
  }
}

/** Keep countdown badges honest between polls without rebuilding the DOM. */
function tickCountdowns() {
  const now = Date.now();
  for (const badge of document.querySelectorAll("[data-cooldown-until]")) {
    const until = Number(badge.dataset.cooldownUntil);
    if (!Number.isFinite(until) || until <= 0) continue;
    const text = badge.querySelector(".badge-text");
    if (!text) continue;
    const label = text.textContent.split("·")[0].trim();
    text.textContent = until > now ? `${label} · ${formatDuration(until - now)}` : label;
  }
}

/* -------------------------------------------------------------------- data */

function fingerprint(overview) {
  // Volatile fields are excluded so a poll that only advances a clock does not
  // rebuild the list (and steal focus).
  const stable = {
    providers: overview.providers.map((provider) => ({
      id: provider.providerId,
      error: provider.error,
      strategy: provider.pool ? provider.pool.strategy : null,
      keys: provider.pool
        ? provider.pool.keys.map((row) => ({
            id: row.id,
            label: row.label,
            state: row.state,
            enabled: row.enabled,
            assigned: row.assignedCount,
            cooldownUntil: row.state === "ready" ? 0 : row.cooldownUntil,
            quota: row.quota,
            lastStatus: row.lastOutcome ? row.lastOutcome.status : null,
            lastAt: row.lastOutcome ? row.lastOutcome.at : null,
          }))
        : null,
    })),
  };
  return JSON.stringify(stable);
}

function hasFocusInsideProviders() {
  const active = document.activeElement;
  return Boolean(active && el("providers").contains(active) && ["INPUT", "SELECT", "TEXTAREA"].includes(active.tagName));
}

async function refresh(force) {
  try {
    const result = await call("keypool.overview");
    const overview = result.data;
    state.overview = overview;
    state.status = "ready";
    const next = fingerprint(overview);
    if (force || next !== state.hash) {
      state.hash = next;
      if (force || !hasFocusInsideProviders()) render();
      else el("providers").dataset.stale = "1";
    }
    if (overview.probeSupported) setStatus("info", "");
  } catch (error) {
    state.status = "error";
    setStatus("error", error instanceof Error ? error.message : String(error));
  }
}

async function run(task) {
  if (state.busy) return;
  state.busy = true;
  document.body.dataset.busy = "1";
  try {
    await task();
  } catch (error) {
    setStatus("error", error instanceof Error ? error.message : String(error));
  } finally {
    state.busy = false;
    delete document.body.dataset.busy;
  }
}

async function probe(providerId, keyId, button) {
  if (button) {
    button.disabled = true;
    button.textContent = "…";
  }
  try {
    await run(async () => {
      const result = await call("keypool.probe", { providerId, keyId });
      const data = result.data || {};
      const failures = (data.results || []).filter((entry) => !entry.ok);
      if (!data.probed) setStatus("info", "No keys to probe.");
      else if (failures.length === 0) setStatus("info", `Probed ${data.probed} key(s): all healthy.`);
      else setStatus("error", `Probed ${data.probed} key(s): ${failures.length} failed — ${failures[0].message}`);
      await refresh(true);
    });
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = "Probe";
    }
  }
}

async function probeAll() {
  const overview = state.overview;
  if (!overview) return;
  const targets = overview.providers.filter((provider) => provider.pool && provider.pool.total > 0);
  if (targets.length === 0) {
    setStatus("info", "Add a key to a pool first.");
    return;
  }
  el("probeAllBtn").disabled = true;
  setStatus("info", `Probing ${targets.length} pool(s)…`);
  try {
    let total = 0;
    let failures = 0;
    for (const provider of targets) {
      const result = await call("keypool.probe", { providerId: provider.providerId });
      total += (result.data && result.data.probed) || 0;
      failures += (result.data && result.data.results || []).filter((entry) => !entry.ok).length;
    }
    setStatus(failures ? "error" : "info", `Probed ${total} key(s); ${failures} reported a problem.`);
    await refresh(true);
  } catch (error) {
    setStatus("error", error instanceof Error ? error.message : String(error));
  } finally {
    el("probeAllBtn").disabled = false;
  }
}

/* ------------------------------------------------------------------ events */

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

/** Label the global key-visibility switch from the stored preference. */
function applyKeysLabel() {
  el("keysBtn").textContent = state.prefs.revealKeys ? "Keys: shown" : "Keys: hidden";
  el("keysBtn").setAttribute("aria-pressed", String(Boolean(state.prefs.revealKeys)));
  el("keysBtn").title = state.prefs.revealKeys
    ? "Keys are visible. Click to mask them."
    : "Keys are masked. Click to show them.";
}

/**
 * Ask the plugin for the keys of every card, once, because the operator just
 * clicked the switch that shows them.
 *
 * This is the only caller of `keypool.revealAll`. It is deliberately not called
 * from `render()`: a render happens on every poll, and a poll has never been an
 * operator action. What comes back is kept in `state.revealed` for the rest of
 * the session, so a re-render while the switch is on does not ask again (which
 * would put one audit line per card per poll into the plugin's log).
 */
async function revealVisibleKeys() {
  const overview = state.overview;
  if (!overview) return;
  for (const provider of overview.providers) {
    if (!provider.pool || provider.pool.total === 0) continue;
    if (state.revealed.has(provider.providerId)) continue;
    try {
      const result = await call("keypool.revealAll", { providerId: provider.providerId, operator: true });
      state.revealed.set(provider.providerId, (result.data && result.data.secrets) || {});
    } catch {
      /* a failed reveal leaves the digest in place, which is the safe default */
    }
  }
}

function bindEvents() {
  el("refreshBtn").addEventListener("click", () => void refresh(true));

  // Adding a provider: the form is the topbar button's other half, so the two
  // are wired together here and nowhere else. Guarded, because a panel whose
  // `index.html` is older than this script must still render the pools.
  const addProviderForm = el("addProviderForm");
  const addProviderBtn = el("addProviderBtn");
  if (addProviderForm && addProviderBtn) {
    addProviderBtn.addEventListener("click", () => openProviderForm(addProviderForm.hidden));
    el("addProviderCancel").addEventListener("click", () => openProviderForm(false));
    addProviderForm.addEventListener("submit", (event) => {
      event.preventDefault();
      void run(addProvider);
    });
  }

  el("keysBtn").addEventListener("click", () => {
    state.prefs.revealKeys = !state.prefs.revealKeys;
    writePrefs();
    applyKeysLabel();
    if (state.prefs.revealKeys) {
      // The click is the permission, and it is the only thing that is.
      void revealVisibleKeys().then(
        () => render(),
        () => render(),
      );
    } else {
      // Masking drops the plaintext entirely instead of leaving it in the DOM
      // behind a CSS class.
      state.revealed.clear();
      render();
    }
  });

  // One delegated handler owns expand/collapse. Attaching a listener per card meant a
  // re-render (or a recycled fragment) could leave a card whose chevron did nothing.
  el("providers").addEventListener("click", (event) => {
    const toggle = event.target.closest(".card-toggle");
    if (!toggle) return;
    const card = toggle.closest(".card");
    const body = card && card.querySelector(".card-body");
    if (!body) return;
    const open = body.hidden;
    body.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    card.classList.toggle("is-open", open);
    if (card.dataset.providerId) setPoolCollapsed(card.dataset.providerId, !open);
  });

  // Keyboard: the header is a button, so Enter/Space must do the same thing.
  el("providers").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const toggle = event.target.closest(".card-toggle");
    if (!toggle) return;
    event.preventDefault();
    toggle.click();
  });
  el("syncBtn").addEventListener("click", () => {
    void run(async () => {
      const result = await call("keypool.sync");
      notify(`Synced ${result.data.synced} provider${result.data.synced === 1 ? "" : "s"} from PI-Desktop.`);
      await refresh(true);
    });
  });
  el("probeAllBtn").addEventListener("click", () => void probeAll());
  el("themeBtn").addEventListener("click", () => {
    const order = ["auto", "light", "dark"];
    const next = order[(order.indexOf(state.prefs.theme) + 1) % order.length];
    state.prefs.theme = next;
    writePrefs();
    applyTheme();
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refresh(false);
    startPolling();
  });

  state.darkQuery.addEventListener?.("change", () => {
    if (state.prefs.theme === "auto") applyTheme();
  });
}

/* -------------------------------------------------------------------- init */

async function init() {
  state.prefs = readPrefs();
  applyTheme();
  applyKeysLabel();
  bindEvents();
  await refresh(true);
  startPolling();
}

/** Test surface for the verification harness; unused in normal operation. */
window.__keyPool = {
  state,
  refresh,
  render,
  fingerprint,
  formatDuration,
  applyTheme,
};

void init();
