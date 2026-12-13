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

/**
 * A packaged host drains its provider queue at startup, so a provider added or
 * re-pointed mid-session is only selectable after a reload. Same sentence as the
 * full panel prints, because it is the same fact.
 */
const RELOAD_NOTICE = "provider list updated — reload PI-Desktop to select the new models";

/** The pool id is a file name and a host provider id, so it has one shape. */
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

/** The API styles a provider can speak; the same list `main.js` accepts. */
const API_STYLES = ["chat_completions", "responses", "anthropic_messages", "google_generative_ai"];

const NO_ADD_PROVIDER =
  "This build cannot create providers from the dock. Add the provider in Settings → AI providers, then press Refresh here.";
const NO_LIST_MODELS =
  "This build cannot ask the provider for its models. Set the model ids for this provider in Settings → AI providers.";
const NO_SET_MODELS =
  "This build cannot save a model list from the dock. Set the models for this provider in Settings → AI providers.";
const NO_UPDATE_PROVIDER =
  "This build cannot change a provider from the dock. Edit this provider in Settings → AI providers, then press Refresh here.";
const NO_REMOVE_PROVIDER =
  "This build cannot remove a provider from the dock. Remove it in Settings → AI providers, then press Refresh here.";

const state = {
  overview: null,
  hash: "",
  expanded: new Set(),
  showEmpty: false,
  addDialog: null,
  // The configuration dialog on screen, if any (models, edit, add provider). It
  // lives on `document.body`: the list below it is rebuilt on every poll.
  dialog: null,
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
  } catch {
    state.expanded = new Set();
    state.showEmpty = false;
  }
}

function writeExpanded() {
  try {
    window.localStorage.setItem(
      PREFS_KEY,
      JSON.stringify({ expanded: [...state.expanded], showEmpty: state.showEmpty }),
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
  if (result.ok === false) throw new Error(refusalMessage(result.error));
  return result;
}

/**
 * A channel's `error` as a sentence.
 *
 * Most channels reject with a plain string, but `keypool.listModels` rejects
 * with `{ code, message }`; `new Error(object)` would print `[object Object]`,
 * which tells the operator nothing. Prefer the message, fall back to the code.
 */
function refusalMessage(error) {
  if (error && typeof error === "object") {
    const text = typeof error.message === "string" && error.message ? error.message : String(error.code || "");
    return text || "The plugin rejected the request.";
  }
  return String(error || "The plugin rejected the request.");
}

/**
 * An installed plugin version that does not implement a channel answers
 * `unknown channel <name>`. That is a fact about the build, not something a
 * person can act on, so the view answers with the route that does work.
 */
function explainFailure(cause, fallback) {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (fallback && /unknown channel/i.test(message)) return fallback;
  return message;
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

  // The row shows the key's digest, exactly as the panel's hidden state does: the
  // secret itself reaches the DOM only when "copy" asks for it, at click time.
  const secretCell = item.querySelector(".key-secret");
  if (secretCell) secretCell.textContent = row.masked || "";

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
        // The click is the whole reason this call exists; say so, so the plugin's
        // audit line is a fact about a person and not about a timer.
        const result = await call("keypool.revealKey", {
          providerId: provider.providerId,
          keyId: row.id,
          operator: true,
        });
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

  // Configuring the provider itself. Every pool owns its model list; only a
  // provider this plugin created owns its name, endpoint and existence — an app
  // provider is configured in Settings, and `updateProvider` refuses it for the
  // same reason.
  const modelsBtn = make("button", "mini models-open", "models…");
  modelsBtn.type = "button";
  modelsBtn.title = "Choose which of this provider's models the pool offers";
  modelsBtn.addEventListener("click", () => openModelsDialog(provider));
  footer.appendChild(modelsBtn);

  if (provider.origin === "custom") {
    const editBtn = make("button", "mini provider-edit", "edit");
    editBtn.type = "button";
    editBtn.title = "Change this provider's name, endpoint or API style";
    editBtn.addEventListener("click", () => openEditDialog(provider));
    footer.appendChild(editBtn);

    const removeBtn = make("button", "mini is-danger provider-remove", "remove");
    removeBtn.type = "button";
    removeBtn.title = "Remove every key from this pool first; provider removal is refused until the pool is empty.";
    removeBtn.addEventListener("click", () => openRemoveDialog(provider));
    footer.appendChild(removeBtn);
  }
  body.insertBefore(footer, hint);

  // No bulk reveal: the dock has no switch to ask for one, and a reveal from a
  // render is a reveal nobody requested — it printed every key of every pool into
  // a tooltip on each three-second poll. The row shows the key's digest; "copy"
  // is the one click that fetches a single key.

  hint.textContent = view.total === 0
    ? "Use ＋ add keys below, or ⤢ for the full panel."
    : `${view.strategy.replace(/_/g, " ")} · ＋ add keys · open the panel for strategy and removal`;

  return fragment;
}

/* ------------------------------------------------------- provider dialogs */

/**
 * One configuration dialog at a time, on `document.body` and never inside a
 * pool row: `render()` rebuilds that list on every poll, so a form living in it
 * would vanish under the operator's hands, mid-edit.
 */
function closeDialog(expected) {
  const open = state.dialog;
  if (expected && open !== expected) return false;
  state.dialog = null;
  if (!open) return false;
  open.remove();
  document.removeEventListener("keydown", onDialogKey);
  return true;
}

/** Keep keyboard traversal inside the active modal, in document order. */
function trapDialogTab(event, card) {
  if (event.key !== "Tab" || !card) return;
  const focusable = [...card.querySelectorAll("button, input, select, textarea, a[href], [tabindex]")]
    .filter((item) => !item.disabled && !item.hidden && item.getAttribute("tabindex") !== "-1");
  const active = document.activeElement;
  const index = focusable.indexOf(active);
  if (!focusable.length) {
    event.preventDefault();
    card.tabIndex = -1;
    card.focus();
  } else if (index < 0 || (event.shiftKey ? index === 0 : index === focusable.length - 1)) {
    event.preventDefault();
    focusable[event.shiftKey ? focusable.length - 1 : 0].focus();
  }
}

function onDialogKey(event) {
  if (!state.dialog || !event) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeDialog();
  } else {
    trapDialogTab(event, state.dialog.querySelector(".dialog"));
  }
}

/** Build a labelled modal with one document-level keyboard listener. */
function openDialog(options) {
  closeDialog();
  closeAddDialog();
  const backdrop = make("div", "dialog-backdrop");
  const card = make("div", `dialog ${options.className || ""}`.trim());
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "true");
  card.setAttribute("aria-label", options.label || options.title);
  card.appendChild(make("h3", "dialog-title", options.title));
  if (options.hint) card.appendChild(make("p", "dialog-help", options.hint));
  if (options.body) card.appendChild(options.body);

  const message = make("p", "dialog-message");
  message.hidden = true;
  message.setAttribute("role", "alert");
  card.appendChild(message);

  const actions = make("div", "dialog-actions");
  card.appendChild(actions);

  backdrop.appendChild(card);
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) closeDialog(backdrop);
  });
  document.addEventListener("keydown", onDialogKey);
  document.body.appendChild(backdrop);
  state.dialog = backdrop;

  const showMessage = (kind, text) => {
    message.hidden = !text;
    message.className = kind === "error" ? "dialog-message is-error" : "dialog-message";
    message.textContent = text || "";
  };

  return { backdrop, card, message, actions, showMessage };
}

function currentProvider(provider) {
  const latest = state.overview && Array.isArray(state.overview.providers)
    ? state.overview.providers.find((entry) => entry.providerId === provider.providerId)
    : null;
  return latest || provider;
}

/** `[{ id }]` or `["id"]` becomes `["id"]`: the view never assumes which. */
function modelIds(value) {
  return (Array.isArray(value) ? value : [])
    .map((entry) => (entry && typeof entry === "object" ? entry.id : entry))
    .map((id) => (id === null || id === undefined ? "" : String(id).trim()))
    .filter(Boolean);
}

/** A labelled field for the dialog forms. */
function dialogField(labelText, control) {
  const wrap = make("label", "dialog-field");
  wrap.appendChild(make("span", "dialog-label", labelText));
  wrap.appendChild(control);
  return wrap;
}

/** An <input> with the attributes every field in this view wants. */
function dialogInput(className, type, value) {
  const input = make("input", `input ${className}`);
  input.type = type || "text";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.value = value === undefined || value === null ? "" : String(value);
  return input;
}

/**
 * The model list of one provider.
 *
 * The ids the pool already declares are on screen from the first frame, so one
 * can be unticked without a round trip; "Reload from provider" asks the endpoint
 * what it offers. A reload that answered `source: "declared"` carries the
 * plugin's own sentence about why it could not fetch; it is printed verbatim,
 * because otherwise "nothing changed" and "the endpoint refused me" look alike.
 *
 * Model ids are provider-supplied text: textContent and a checkbox value, never
 * markup.
 */
function openModelsDialog(provider) {
  provider = currentProvider(provider);
  const name = String(provider.name || provider.providerId).replace(/\s*key pool$/i, "");
  const selected = new Set(modelIds(provider.models));

  const body = make("div", "dialog-fields");
  const reload = make("button", "mini models-reload", "Reload from provider");
  reload.type = "button";
  reload.title = "Ask this provider's endpoint which models it offers";
  body.appendChild(reload);
  const list = make("div", "models-list");
  body.appendChild(list);
  const manual = make("textarea", "input models-manual");
  manual.rows = 2;
  manual.placeholder = "model-a, model-b";
  manual.setAttribute("aria-label", "Additional model IDs");
  const manualField = dialogField("Add model IDs manually (comma or newline separated)", manual);
  body.appendChild(manualField);

  const dialog = openDialog({
    className: "models-dialog",
    label: `Models for ${name}`,
    title: `Models: ${name}`,
    hint: "Tick the model ids this pool should offer or enter them manually below. Reloading asks the provider's own /models endpoint; if that cannot be read, the ids this pool already declares are shown instead.",
    body,
  });

  const cancel = make("button", "mini models-cancel", "Cancel");
  cancel.type = "button";
  const save = make("button", "add-submit models-save", "Save");
  save.type = "button";
  dialog.actions.appendChild(cancel);
  dialog.actions.appendChild(save);

  const paint = (ids) => {
    clear(list);
    for (const id of ids) {
      const row = make("label", "models-row");
      const box = make("input", "models-check");
      box.type = "checkbox";
      box.value = id;
      box.checked = selected.has(id);
      box.dataset.modelId = id;
      box.addEventListener("change", () => {
        if (box.checked) selected.add(id);
        else selected.delete(id);
      });
      row.appendChild(box);
      row.appendChild(make("span", "models-id", id));
      list.appendChild(row);
    }
    if (list.children.length === 0) {
      list.appendChild(
        make("p", "models-empty", "No model ids discovered yet. Enter model IDs below or reload from the provider."),
      );
    }
  };
  paint([...selected]);

  reload.addEventListener("click", () => {
    reload.disabled = true;
    reload.textContent = "Reloading…";
    dialog.showMessage("", "");
    void (async () => {
      try {
        const result = await call("keypool.listModels", { providerId: provider.providerId });
        const data = (result && result.data) || {};
        const fetched = modelIds(data.models);
        // A tick the fetch did not return is kept: an endpoint answering with
        // fewer ids than the pool uses must not silently drop one.
        paint([...fetched, ...[...selected].filter((id) => !fetched.includes(id))]);
        // `upstream` means the endpoint listed its models; `declared` means the
        // fetch failed and what is on screen is what the pool already had, with
        // the plugin's own sentence about why. Saying which is which is the
        // whole point: "nothing changed" and "it refused me" look identical.
        if (data.source === "declared") {
          dialog.showMessage(
            "info",
            typeof data.message === "string" && data.message
              ? data.message
              : "The provider did not answer for its model list; the ids this pool already declares are shown.",
          );
        } else {
          dialog.showMessage(
            "info",
            `Reloaded from the provider: ${fetched.length} model id${fetched.length === 1 ? "" : "s"} offered.`,
          );
        }
      } catch (error) {
        dialog.showMessage("error", explainFailure(error, NO_LIST_MODELS));
      } finally {
        reload.disabled = false;
        reload.textContent = "Reload from provider";
      }
    })();
  });

  save.addEventListener("click", () => {
    const models = [...list.querySelectorAll(".models-check")]
      .filter((box) => box.checked)
      .map((box) => String(box.value));
    save.disabled = true;
    save.textContent = "Saving…";
    dialog.showMessage("", "");
    void (async () => {
      try {
        const manualIds = manual.value.split(/[\s,]+/).map((id) => id.trim()).filter(Boolean);
        const combined = [...new Set([...models, ...manualIds])];
        await call("keypool.setModels", { providerId: provider.providerId, models: combined });
        closeDialog(dialog.backdrop);
        await refresh(true);
        setStatus("info", `${name}: ${combined.length} model${combined.length === 1 ? "" : "s"} declared. ${RELOAD_NOTICE}`);
      } catch (error) {
        save.disabled = false;
        save.textContent = "Save";
        dialog.showMessage("error", explainFailure(error, NO_SET_MODELS));
      }
    })();
  });

  cancel.addEventListener("click", () => closeDialog(dialog.backdrop));
  const firstBox = list.querySelector(".models-check");
  (firstBox || reload).focus();
  return dialog;
}
/**
 * Name, endpoint and API style of a provider this plugin created.
 *
 * Saving asks first: the keys already in the pool are sent to whatever endpoint
 * is set here, so a typo in the URL points a live pool at nothing.
 */
function openEditDialog(provider) {
  provider = currentProvider(provider);
  const current = String(provider.name || provider.providerId).replace(/\s*key pool$/i, "");
  const nameInput = dialogInput("edit-name", "text", provider.name || "");
  const urlInput = dialogInput("edit-url", "url", provider.baseUrl || "");
  const modelsInput = make("textarea", "input edit-models");
  modelsInput.rows = 3;
  modelsInput.value = modelIds(provider.models).join(", ");
  modelsInput.setAttribute("aria-label", "Model IDs");
  const styleSelect = make("select", "input edit-style");
  for (const style of API_STYLES) {
    const option = make("option", null, style);
    option.value = style;
    styleSelect.appendChild(option);
  }
  styleSelect.value = API_STYLES.includes(provider.apiStyle) ? provider.apiStyle : API_STYLES[0];

  const body = make("div", "dialog-fields");
  body.appendChild(dialogField("Name in the model picker", nameInput));
  body.appendChild(dialogField("Base URL", urlInput));
  body.appendChild(dialogField("API style", styleSelect));
  body.appendChild(dialogField("Model IDs (comma or newline separated)", modelsInput));

  const dialog = openDialog({
    className: "edit-dialog",
    label: `Edit ${current}`,
    title: `Edit: ${current}`,
    hint: "A provider this pool created. Its id stays the same; the keys already in the pool are sent to the endpoint set here.",
    body,
  });

  const cancel = make("button", "mini edit-cancel", "Cancel");
  cancel.type = "button";
  const save = make("button", "add-submit edit-save", "Save");
  save.type = "button";
  dialog.actions.appendChild(cancel);
  dialog.actions.appendChild(save);

  save.addEventListener("click", () => {
    const values = {
      providerId: provider.providerId,
      name: nameInput.value.trim(),
      baseUrl: urlInput.value.trim(),
      apiStyle: styleSelect.value,
    };
    const enteredModels = modelsInput.value.split(/[\s,]+/).map((id) => id.trim()).filter(Boolean);
    if (enteredModels.length === 0 && modelIds(provider.models).length > 0) {
      dialog.showMessage("error", "Keep at least one model ID; use the Models dialog to change the selection.");
      return;
    }
    if (JSON.stringify(enteredModels) !== JSON.stringify(modelIds(provider.models))) values.models = enteredModels;
    if (!values.name) {
      dialog.showMessage("error", "Give the provider a name: it is what the model picker shows.");
      return;
    }
    if (!/^https?:\/\/\S+$/i.test(values.baseUrl)) {
      dialog.showMessage("error", "The base URL must start with http:// or https://.");
      return;
    }
    try {
      const url = new URL(values.baseUrl);
      if (values.baseUrl.includes("?") || values.baseUrl.includes("#")) {
        dialog.showMessage("error", "The base URL cannot include a query string or fragment.");
        return;
      }
    } catch {
      dialog.showMessage("error", "Enter a valid base URL.");
      return;
    }
    const patch = { providerId: values.providerId };
    if (values.name !== (provider.name || "")) patch.name = values.name;
    if (values.baseUrl !== (provider.baseUrl || "")) patch.baseUrl = values.baseUrl;
    if (values.apiStyle !== provider.apiStyle) patch.apiStyle = values.apiStyle;
    if (values.models !== undefined) patch.models = values.models;
    const destinationChanged = patch.baseUrl !== undefined || patch.apiStyle !== undefined;
    if (destinationChanged) {
      patch.expectedDestination = { baseUrl: provider.baseUrl, apiStyle: provider.apiStyle };
    }
    if (Object.keys(patch).length === 1) {
      closeDialog(dialog.backdrop);
      return;
    }
    const question = destinationChanged
      ? `Point ${current} at ${values.baseUrl} using ${values.apiStyle}? Every key in this pool will be sent there from now on.`
      : `Save the changes to ${current}?`;
    if (!window.confirm(question)) return;

    save.disabled = true;
    save.textContent = "Saving…";
    dialog.showMessage("", "");
    void (async () => {
      try {
        await call("keypool.updateProvider", patch);
        closeDialog(dialog.backdrop);
        await refresh(true);
        setStatus("info", `${values.name} updated. ${RELOAD_NOTICE}`);
      } catch (error) {
        save.disabled = false;
        save.textContent = "Save";
        dialog.showMessage("error", explainFailure(error, NO_UPDATE_PROVIDER));
      }
    })();
  });

  cancel.addEventListener("click", () => closeDialog(dialog.backdrop));
  nameInput.focus();
  return dialog;
}

/**
 * Add a provider: the flow the dock was missing.
 *
 * A provider that is neither in PI-Desktop's table nor in the starter catalogue
 * had no row here and no way in, so "the plugin should let me add new pools"
 * was, from this surface, impossible. The fields are the same ones the full
 * panel asks for, and the same checks are made before the round trip.
 */
function openAddProviderDialog() {
  const idInput = dialogInput("provider-id-input", "text");
  idInput.maxLength = 64;
  idInput.placeholder = "my-gateway";
  const nameInput = dialogInput("provider-name-input", "text");
  nameInput.maxLength = 80;
  nameInput.placeholder = "My gateway";
  const urlInput = dialogInput("provider-url-input", "url");
  urlInput.placeholder = "https://gateway.example/v1";
  const modelsInput = dialogInput("provider-models-input", "text");
  modelsInput.placeholder = "model-a, model-b";
  const styleSelect = make("select", "input provider-style-select");
  for (const style of API_STYLES) {
    const option = make("option", null, style);
    option.value = style;
    styleSelect.appendChild(option);
  }

  const body = make("div", "dialog-fields");
  body.appendChild(dialogField("Provider id", idInput));
  body.appendChild(dialogField("Name in the model picker", nameInput));
  body.appendChild(dialogField("Base URL", urlInput));
  body.appendChild(dialogField("API style", styleSelect));
  body.appendChild(dialogField("Model ids (optional, comma separated)", modelsInput));

  const dialog = openDialog({
    className: "add-provider-dialog",
    label: "Add a provider",
    title: "Add a provider",
    hint: "A provider this pool should rotate keys for. If PI-Desktop already knows the endpoint, press ↻ instead: two entries for one endpoint are two pools.",
    body,
  });

  const cancel = make("button", "mini provider-cancel", "Cancel");
  cancel.type = "button";
  const submit = make("button", "add-submit provider-submit", "Add provider");
  submit.type = "button";
  dialog.actions.appendChild(cancel);
  dialog.actions.appendChild(submit);

  submit.addEventListener("click", () => {
    const values = {
      providerId: idInput.value.trim().toLowerCase(),
      name: nameInput.value.trim(),
      baseUrl: urlInput.value.trim(),
      apiStyle: styleSelect.value,
      models: modelsInput.value
        .split(/[\s,]+/)
        .map((id) => id.trim())
        .filter(Boolean),
    };
    if (!PROVIDER_ID_PATTERN.test(values.providerId)) {
      dialog.showMessage("error", "The provider id must start with a lower-case letter and use only lower-case letters, digits, dashes or underscores.");
      return;
    }
    if (["providers", "model-overrides", "settings-pool-owners"].includes(values.providerId) || values.providerId.startsWith("p_")) {
      dialog.showMessage("error", "That provider id is reserved for configuration or Settings providers. Choose a different id.");
      return;
    }
    if (!values.name) {
      dialog.showMessage("error", "Give the provider a name: it is what the model picker shows.");
      return;
    }
    if (!/^https?:\/\/\S+$/i.test(values.baseUrl)) {
      dialog.showMessage("error", "The base URL must start with http:// or https://.");
      return;
    }
    try {
      const url = new URL(values.baseUrl);
      if (values.baseUrl.includes("?") || values.baseUrl.includes("#")) {
        dialog.showMessage("error", "The base URL cannot include a query string or fragment.");
        return;
      }
    } catch {
      dialog.showMessage("error", "Enter a valid base URL.");
      return;
    }

    submit.disabled = true;
    submit.textContent = "Adding…";
    dialog.showMessage("", "");
    void (async () => {
      try {
        const result = await call("keypool.addProvider", values);
        closeDialog(dialog.backdrop);
        await refresh(true);
        const dropped = Number(result && result.data && result.data.modelsDropped) || 0;
        const omitted = dropped ? ` ${dropped} model id(s) were not saved; edit the provider to add them.` : "";
        setStatus("info", `${values.name} added. ${RELOAD_NOTICE}${omitted}`);
      } catch (error) {
        submit.disabled = false;
        submit.textContent = "Add provider";
        dialog.showMessage("error", explainFailure(error, NO_ADD_PROVIDER));
      }
    })();
  });

  cancel.addEventListener("click", () => closeDialog(dialog.backdrop));
  idInput.focus();
  return dialog;
}

/** Confirm provider removal; the backend refuses any pool not verified empty. */
function openRemoveDialog(provider) {
  provider = currentProvider(provider);
  const name = String(provider.name || provider.providerId).replace(/\s*key pool$/i, "");
  const held = provider.pool && Number(provider.pool.total) ? Number(provider.pool.total) : 0;

  const body = make("div", "dialog-fields");
  body.appendChild(
    make(
      "p",
      "dialog-help",
      held
        ? `${name} still holds ${held} key${held === 1 ? "" : "s"}. Remove every key from this pool first; provider removal is refused until the pool is empty. No keys are deleted.`
        : `Remove ${name} only if the pool can be verified empty. No keys will be deleted; an unreadable or damaged pool must be recovered first.`,
    ),
  );

  const dialog = openDialog({
    className: "remove-dialog",
    label: `Remove ${name}`,
    title: `Remove ${name}?`,
    body,
  });

  const cancel = make("button", "mini remove-cancel", "Keep it");
  cancel.type = "button";
  const confirmRemove = make("button", "add-submit remove-confirm", "Remove provider");
  confirmRemove.type = "button";
  dialog.actions.appendChild(cancel);
  dialog.actions.appendChild(confirmRemove);

  confirmRemove.addEventListener("click", () => {
    confirmRemove.disabled = true;
    confirmRemove.textContent = "Removing…";
    dialog.showMessage("", "");
    void (async () => {
      try {
        await call("keypool.removeProvider", { providerId: provider.providerId });
        closeDialog(dialog.backdrop);
        await refresh(true);
        setStatus("info", `${name} removed from the pool.`);
      } catch (error) {
        confirmRemove.disabled = false;
        confirmRemove.textContent = "Remove provider";
        dialog.showMessage("error", explainFailure(error, NO_REMOVE_PROVIDER));
      }
    })();
  });

  cancel.addEventListener("click", () => closeDialog(dialog.backdrop));
  cancel.focus();
  return dialog;
}

/* ------------------------------------------------------------------ add keys */

function onAddDialogKey(event) {
  if (!state.addDialog || !event) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeAddDialog();
  } else {
    trapDialogTab(event, state.addDialog.querySelector(".add-card"));
  }
}

/** Close the paste dialog, if one is open. */
function closeAddDialog(expected) {
  if (!state.addDialog || (expected && state.addDialog !== expected)) return;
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
  closeDialog();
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
          closeAddDialog(backdrop);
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

  cancel.addEventListener("click", () => closeAddDialog(backdrop));
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) closeAddDialog(backdrop);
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
    // Providers you configured in PI-Desktop, and the ones you added here, always
    // show, even with an empty pool: those are the ones you came here to watch.
    // A custom provider used to be filed with the starters and hidden behind
    // "show starter pools", so a pool added from this plugin was invisible on the
    // surface that added it. Only the curated starter catalogue collapses.
    if (provider.origin === "app" || provider.origin === "custom") configured.push(provider);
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
      name: provider.name,
      baseUrl: provider.baseUrl,
      apiStyle: provider.apiStyle,
      origin: provider.origin,
      connected: provider.connected,
      models: modelIds(provider.models),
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
  // Adding a pool, from the dock. Guarded, because a dock page older than this
  // script must still render the pools it has.
  const addProviderBtn = el("addProviderBtn");
  if (addProviderBtn) addProviderBtn.addEventListener("click", () => openAddProviderDialog());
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
window.__keyPoolDock = {
  state,
  refresh,
  render,
  fingerprint,
  formatDuration,
  openAddDialog,
  closeAddDialog,
  openAddProviderDialog,
  openModelsDialog,
  closeDialog,
};

void init();
