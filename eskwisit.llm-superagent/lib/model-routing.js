"use strict";

// ---------- task types: one worker persona each, with the traits its model needs ----------
const TRAITS = ["reasoning", "coding", "writing", "context", "speed", "cost"];
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** Thinking levels workers never get unless the person allows them (setting excludeThinking). */
const DEFAULT_EXCLUDE_THINKING = ["high", "xhigh", "max"];

/** Two sub-agent definitions: the writer edits files, the reader never does. `role` names the prompts/roles/*.md section a ticket's brief carries. */
const WRITER = "superagent-writer";
const READER = "superagent-reader";
const TASK_TYPES = {
  code: { agent: WRITER, role: "code", weights: { coding: 5, reasoning: 3, context: 2 }, thinking: "medium", about: "implement a change: feature, fix, refactor", writes: true },
  debug: { agent: WRITER, role: "code", weights: { coding: 4, reasoning: 5, context: 2 }, thinking: "high", about: "find and fix the root cause of a failure", writes: true },
  test: { agent: WRITER, role: "code", weights: { coding: 4, reasoning: 2, speed: 2, cost: 1 }, thinking: "medium", about: "write or repair tests", writes: true },
  research: { agent: READER, role: "research", weights: { reasoning: 3, context: 4, speed: 2, cost: 1 }, thinking: "medium", about: "investigate code, docs or behaviour and answer with evidence; read-only" },
  analysis: { agent: READER, role: "analysis", weights: { reasoning: 5, context: 3, coding: 1 }, thinking: "high", about: "design, tradeoff, data or root-cause analysis; read-only" },
  review: { agent: READER, role: "review", weights: { reasoning: 5, coding: 3, context: 3 }, thinking: "high", about: "review a change or another ticket's result for defects; read-only" },
  docs: { agent: WRITER, role: "docs", weights: { writing: 5, reasoning: 2, context: 2 }, thinking: "low", about: "write or update documentation and prose", writes: true },
  run: { agent: WRITER, role: "code", weights: { speed: 4, cost: 3, coding: 1 }, thinking: "low", about: "run commands such as tests, builds or linters and report the results; read-only, shares the main checkout" },
  // internal: started by the plugin, never accepted from a message; merge and proof carry their own brief
  merge: { agent: WRITER, weights: { coding: 4, reasoning: 4, context: 2 }, thinking: "medium", about: "land finished ticket branches in the person's checkout and resolve their conflicts", writes: true, internal: true },
  spec: { agent: WRITER, role: "code", weights: { coding: 3, reasoning: 2, speed: 2, cost: 3 }, thinking: "low", about: "write the acceptance checklist and tests of a change from its request, apart from its implementation", writes: true, internal: true },
  proof: { agent: READER, weights: { reasoning: 3, coding: 3, speed: 1, cost: 3 }, thinking: "medium", about: "check that finished work passes its acceptance tests and fits the request and the codebase, and list its defects; read-only", internal: true },
};
const AGENTS = [WRITER, READER];
/** Task types a decision may accept; `merge` is the plugin's own. */
const ACCEPT_TYPES = Object.keys(TASK_TYPES).filter((k) => !TASK_TYPES[k].internal);
/** Ticket types that change files: each runs in its own git worktree, or alone in the shared checkout. */
const writes = (t) => !!TASK_TYPES[t.type].writes;
const MARKER = "Use only from the llm-superagent skill.";

const MAX_FALLBACKS = 3;
const REQ_ENUMS = {
  quality: ["low", "normal", "high", "max"],
  speed: ["low", "normal", "high"],
  budget: ["low", "normal", "high"],
  context: ["short", "normal", "long", "huge"],
};
const REQ_KEYS = [...Object.keys(REQ_ENUMS), "vision", "reasoning", "thinking", "differentFrom", "prefer", "avoid"];

// ---------- helpers ----------
const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : []);
const clamp = (n) => Math.max(1, Math.min(5, n));
const round = (n) => Math.round(n * 100) / 100;

/** A refused argument or a refused state change; `code` lets callers tell the two apart. */
function fail(message, code = "INVALID_ARGUMENT") {
  const e = new Error(message);
  e.code = code;
  throw e;
}


/** Shell-style glob (* ? [..]) matched case-insensitively against the whole id. */
function globMatch(pattern, value) {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else if (c === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end < 0) re += "\\[";
      else {
        let set = pattern.slice(i + 1, end).replace(/\\/g, "\\\\");
        if (set.startsWith("!")) set = "^" + set.slice(1);
        re += `[${set}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\/]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i").test(value);
}
const matchesAny = (id, patterns) => patterns.some((p) => globMatch(p, id) || globMatch(p, tail(id)));
const tail = (id) => id.split("/").pop().toLowerCase();

// ---------- catalog and model profiles ----------
/**
 * Normalize the catalog: strings "id" or "id — description" (the form of the "Available models
 * for delegation" list), or objects { id, description }. Duplicates are dropped.
 */
function parseCatalog(models) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(models) ? models : []) {
    let id = "";
    let desc = "";
    if (typeof m === "string") {
      const s = m.trim().replace(/^[-*]\s+/, "");
      const parts = s.split(/\s+[—–-]+\s+/);
      id = parts[0].replace(/`/g, "").trim();
      desc = parts.slice(1).join(" — ");
    } else if (isObj(m)) {
      id = str(m.id).trim();
      desc = str(m.description || m.desc);
    }
    if (!id || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, desc });
  }
  return out;
}

const FAMILIES = [
  ["claude", /claude|opus|sonnet|haiku/],
  ["openai", /^(gpt|o[1-9]|chatgpt|codex)/],
  ["gemini", /gemini|gemma/],
  ["qwen", /qwen|qwq/],
  ["llama", /llama/],
  ["mistral", /mistral|mixtral|codestral|devstral|pixtral|magistral/],
  ["grok", /grok/],
  ["kimi", /kimi|moonshot/],
  ["glm", /glm|zhipu/],
  ["minimax", /minimax/],
];
function familyOf(id) {
  const t = tail(id);
  for (const [name, re] of FAMILIES) if (re.test(t)) return name;
  return t.split(/[-_.:@]/)[0] || t;
}

const TIER_BONUS = { flagship: 0.4, mid: 0, small: -0.2, tiny: -0.4 };
const TIER_BASE = {
  flagship: { reasoning: 5, coding: 4, writing: 5, context: 3, speed: 2, cost: 1 },
  mid: { reasoning: 4, coding: 4, writing: 4, context: 3, speed: 3, cost: 3 },
  small: { reasoning: 3, coding: 3, writing: 3, context: 3, speed: 5, cost: 4 },
  tiny: { reasoning: 2, coding: 2, writing: 2, context: 3, speed: 5, cost: 5 },
};

/**
 * Infer a trait profile (1–5 per trait; vision true/false/null) from the model id and its
 * catalog description. Heuristic and vendor-neutral: size words (opus/pro/ultra vs
 * flash/mini/nano), parameter counts, coder variants, family traits and description flags.
 */
function inferProfile(id, desc = "") {
  const t = tail(id);
  const toks = t.split(/[-_.:@\s/]+/).filter(Boolean);
  const has = (...w) => w.some((x) => toks.includes(x));
  const d = str(desc).toLowerCase();
  const family = familyOf(id);
  const sizeM = toks.map((x) => /^(\d+(?:\.\d+)?)b$/.exec(x)).find(Boolean);
  const size = sizeM ? parseFloat(sizeM[1]) : null;
  // host metadata in the description: "reasoning" and "thinking: low/medium/high/xhigh/max"
  const levels = /thinking\s*:\s*([a-z/ ,]+)/.exec(d);
  const thinking = levels ? THINKING.filter((l) => levels[1].split(/[\s/,]+/).includes(l)) : [];
  const deepThinker = thinking.includes("xhigh") || thinking.includes("max");

  let tier = "mid";
  if (has("nano", "lite", "tiny", "micro") || (size !== null && size <= 4)) tier = "tiny";
  else if (has("haiku", "flash", "mini", "small", "instant", "air", "fast") || (size !== null && size <= 40)) tier = "small";
  else if (
    has("opus", "ultra", "pro", "max", "large", "o1", "o3", "o4", "r1", "reasoner", "thinking", "k2") ||
    (size !== null && size >= 200) ||
    (family === "openai" && /^gpt-?5/.test(t))
  ) tier = "flagship";

  const p = { ...TIER_BASE[tier], vision: null, reasoningModel: false, unstable: false, thinking: [], tier, family };

  if (has("coder", "codestral", "devstral", "codex", "code")) {
    p.coding = clamp(p.coding + 2);
    p.writing = clamp(p.writing - 1);
  }
  if (family === "claude") { p.coding = clamp(p.coding + 1); p.context = 4; p.vision = true; }
  if (family === "gemini") { p.context = 5; p.vision = true; }
  if (family === "openai" && /^(gpt-?4o|gpt-?4\.1|gpt-?5|o3|o4)/.test(t)) p.vision = true;
  if (family === "openai" && /^gpt-?4\.1/.test(t)) p.context = 5;
  if (family === "kimi") p.context = 4;
  if (has("vl", "vision", "omni", "4o", "pixtral", "llava")) p.vision = true;
  if (has("1m", "2m")) p.context = 5;
  else if (has("128k", "200k", "256k")) p.context = Math.max(p.context, 4);

  if (has("reasoner", "r1", "thinking", "o1", "o3", "o4", "qwq") || /\breasoning\b/.test(d)) {
    p.reasoningModel = true;
    p.reasoning = clamp(p.reasoning + 1);
    if (has("reasoner", "r1", "thinking")) p.speed = clamp(p.speed - 1);
  }
  p.thinking = thinking;
  // a model the host lets think at xhigh/max reasons deeply, whatever its name says
  if (deepThinker) { p.reasoningModel = true; p.reasoning = clamp(p.reasoning + 1); }
  if (has("preview", "exp", "experimental", "beta", "free") || /\bfree\b|preview|rate.?limit/.test(d)) p.unstable = true;

  const nums = toks.filter((x) => /^\d/.test(x) && !/^\d+(\.\d+)?[bkm]$/.test(x)).map((x) => parseInt(x, 10));
  p.version = nums.length ? nums[0] + (nums[1] !== undefined ? Math.min(nums[1], 99) / (nums[1] < 10 ? 10 : 100) : 0) : 0;
  return p;
}

/** Profile with the user's overrides ({ glob: { trait: value } }, applied in order) on top. */
function profileOf(entry, overrides) {
  const p = inferProfile(entry.id, entry.desc);
  p.overridden = false;
  for (const [pattern, patch] of Object.entries(isObj(overrides) ? overrides : {})) {
    if (!isObj(patch) || !matchesAny(entry.id, [pattern])) continue;
    for (const k of TRAITS) if (typeof patch[k] === "number") p[k] = clamp(patch[k]);
    for (const k of ["vision", "reasoningModel", "unstable"]) if (typeof patch[k] === "boolean") p[k] = patch[k];
    if (Array.isArray(patch.thinking)) p.thinking = THINKING.filter((l) => patch.thinking.includes(l));
    p.overridden = true;
  }
  return p;
}

const profileLine = (id, p) =>
  `${id}: ${p.tier}${p.overridden ? "*" : ""} R${p.reasoning} C${p.coding} W${p.writing} X${p.context} S${p.speed} $${p.cost}` +
  `${p.vision === true ? " vision" : p.vision === false ? " no-vision" : ""}${p.reasoningModel ? " reasoning" : ""}${p.unstable ? " unstable" : ""}`;

// ---------- requirements and scoring ----------
function normalizeRequirements(req, where) {
  const warnings = [];
  const r = isObj(req) ? req : {};
  const out = {};
  for (const [k, allowed] of Object.entries(REQ_ENUMS)) {
    if (r[k] === undefined) continue;
    if (!allowed.includes(r[k])) fail(`${where}: requirements.${k} must be one of ${allowed.join(", ")}`);
    out[k] = r[k];
  }
  for (const k of ["vision", "reasoning"]) if (r[k] !== undefined) out[k] = r[k] === true;
  if (r.thinking !== undefined) {
    if (!THINKING.includes(r.thinking)) fail(`${where}: requirements.thinking must be one of ${THINKING.join(", ")}`);
    out.thinking = r.thinking;
  }
  out.differentFrom = typeof r.differentFrom === "string" ? [r.differentFrom] : strList(r.differentFrom);
  out.prefer = strList(r.prefer);
  out.avoid = strList(r.avoid);
  const unknown = Object.keys(r).filter((k) => !REQ_KEYS.includes(k));
  if (unknown.length) warnings.push(`${where}: ignored unknown requirement(s) ${unknown.join(", ")}`);
  return { req: out, warnings };
}

/** Trait weights of a task type adjusted by its requirements. */
function weightsFor(type, req) {
  const w = Object.fromEntries(TRAITS.map((k) => [k, TASK_TYPES[type].weights[k] || 0]));
  const q = { low: 0.6, normal: 1, high: 1.4, max: 2 }[req.quality || "normal"];
  for (const k of ["reasoning", "coding", "writing"]) w[k] *= q;
  if (req.quality === "low") w.cost += 2;
  if (req.speed === "high") w.speed += 4;
  if (req.speed === "low") w.speed = 0;
  if (req.budget === "low") w.cost += 5;
  if (req.budget === "high") w.cost = 0;
  if (req.context === "long") w.context += 3;
  if (req.context === "huge") w.context += 6;
  if (req.context === "short") w.context = Math.min(w.context, 1);
  return w;
}

function scoreProfile(p, w, req, id, avoidFamilies) {
  let sum = 0;
  let wsum = 0;
  for (const k of TRAITS) {
    sum += w[k] * p[k];
    wsum += w[k];
  }
  let s = wsum ? sum / wsum : 3;
  // traits saturate at 5: on quality-heavy tasks the stronger tier still wins a tie
  const qShare = wsum ? (w.reasoning + w.coding + w.writing) / wsum : 0;
  s += TIER_BONUS[p.tier] * qShare;
  const notes = [];
  if (p.unstable && req.budget !== "low") { s -= 0.75; notes.push("unstable/free tier"); }
  if (req.reasoning && p.reasoningModel) s += 0.5;
  if (req.vision && p.vision === true) s += 0.25;
  if (req.prefer.length && matchesAny(id, req.prefer)) { s += 1; notes.push("preferred"); }
  if (avoidFamilies.has(p.family)) { s -= 0.6; notes.push(`same family as ${[...avoidFamilies].join("/")}`); }
  s += Math.min(p.version || 0, 20) * 0.01; // newer generation breaks ties
  return { score: round(s), notes };
}

/**
 * Pick the suggested thinking level the model supports, closest to the wanted one.
 * `exclude` lists levels never to use (setting excludeThinking); they are skipped, the level goes down first.
 */
function thinkingFor(type, req, p, exclude = []) {
  let want = req.thinking;
  if (!want) {
    const i = THINKING.indexOf(TASK_TYPES[type].thinking);
    const bump = { low: -1, normal: 0, high: 1, max: 9 }[req.quality || "normal"];
    want = THINKING[Math.max(0, Math.min(THINKING.length - 1, i + bump))];
  }
  const ok = (l) => !exclude.includes(l);
  const allowed = THINKING.filter(ok);
  if (allowed.length && !ok(want)) {
    const down = allowed.filter((l) => THINKING.indexOf(l) < THINKING.indexOf(want));
    want = down.length ? down[down.length - 1] : allowed[0];
  }
  if (!p || !p.thinking.length) return p && p.reasoningModel ? want : null;
  const levels = p.thinking.filter(ok).length ? p.thinking.filter(ok) : p.thinking.slice(0, 1);
  const wi = THINKING.indexOf(want);
  const below = levels.filter((l) => THINKING.indexOf(l) <= wi);
  return below.length ? below[below.length - 1] : levels[0];
}

/**
 * Route one task. `ctx` = { entries, profiles, exclude, pins, chosen: Map(taskId -> model) }.
 * Returns { model, fallbacks, thinking, score, why, candidates, warnings }.
 */
function routeTask(task, ctx) {
  const { type } = task;
  const { req } = task;
  const warnings = [];
  if (!ctx.entries.length) {
    if (strList(ctx.pins[type]).length) warnings.push(`${task.id}: no delegation catalog, so the ${type} role model is ignored and the session model is used`);
    return { model: "inherit", fallbacks: [], thinking: thinkingFor(type, req, null, ctx.excludeThinking), score: null, why: "no delegation catalog: run on the session model", candidates: [], warnings };
  }
  let pool = ctx.entries.filter((e) => !matchesAny(e.id, ctx.exclude) && !matchesAny(e.id, req.avoid));
  if (!pool.length) {
    warnings.push(`${task.id}: every model is excluded or avoided; ignoring avoid patterns`);
    pool = ctx.entries.filter((e) => !matchesAny(e.id, ctx.exclude));
  }
  if (!pool.length) fail("every model of the catalog is excluded; remove an exclusion with config set");
  const hard = [
    ["vision", req.vision, (p) => p.vision === true, (p) => p.vision !== false],
    ["context huge", req.context === "huge", (p) => p.context >= 4, null],
    ["reasoning", req.reasoning, (p) => p.reasoningModel || p.reasoning >= 5, null],
  ];
  for (const [name, on, strict, loose] of hard) {
    if (!on) continue;
    const s = pool.filter((e) => strict(ctx.profiles.get(e.id)));
    const l = loose ? pool.filter((e) => loose(ctx.profiles.get(e.id))) : [];
    if (s.length) pool = s;
    else if (l.length) { pool = l; warnings.push(`${task.id}: no model is known to support ${name}; using models not known to lack it`); }
    else warnings.push(`${task.id}: no model satisfies ${name}; requirement ignored`);
  }
  const avoidFamilies = new Set();
  for (const other of req.differentFrom) {
    const m = ctx.chosen.get(other);
    if (m && m !== "inherit") avoidFamilies.add((ctx.profiles.get(m) || inferProfile(m)).family);
    else if (!m) warnings.push(`${task.id}: differentFrom ${other} is not routed before this task; ignored`);
  }
  if (avoidFamilies.size) {
    const other = pool.filter((e) => !avoidFamilies.has(ctx.profiles.get(e.id).family));
    if (other.length) pool = other;
    else warnings.push(`${task.id}: no usable model outside the ${[...avoidFamilies].join("/")} family; differentFrom kept as a preference`);
  }
  const w = weightsFor(type, req);
  const ranked = pool
    .map((e) => ({ id: e.id, ...scoreProfile(ctx.profiles.get(e.id), w, req, e.id, avoidFamilies) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  const pinned = strList(ctx.pins[type]);
  const pins = pinned.filter((id) => pool.some((e) => e.id === id));
  const lost = pinned.filter((id) => !pins.includes(id));
  if (lost.length) warnings.push(`${task.id}: role model(s) ${lost.join(", ")} for ${type} not usable here (not in the catalog, excluded, or filtered by the requirements)`);
  const primary = pins[0] || ranked[0].id;
  const chain = [primary];
  const add = (id) => { if (!chain.includes(id)) chain.push(id); };
  const sameModel = (id) => ranked.filter((r) => r.id !== id && tail(r.id) === tail(id)).map((r) => r.id);
  sameModel(primary).forEach(add);
  pins.slice(1).forEach(add);
  const pFam = ctx.profiles.get(primary).family;
  const primaryScore = (ranked.find((r) => r.id === primary) || ranked[0]).score;
  const otherFamily = ranked.find((r) => !chain.includes(r.id) && ctx.profiles.get(r.id).family !== pFam && r.score >= primaryScore - 1);
  let extra = 0;
  for (const r of [otherFamily, ...ranked].filter(Boolean)) {
    if (extra >= MAX_FALLBACKS) break;
    if (chain.includes(r.id)) continue;
    add(r.id);
    sameModel(r.id).forEach(add);
    extra++;
  }
  const p = ctx.profiles.get(primary);
  const top = ranked.find((r) => r.id === primary);
  const lead = Object.entries(w).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);
  const why = pins.includes(primary)
    ? `pinned for ${type} in settings`
    : `best ${lead.join("+")} fit (score ${top.score}/5; ${p.tier} ${p.family}${top.notes.length ? "; " + top.notes.join(", ") : ""})`;
  return {
    model: primary,
    fallbacks: chain.slice(1),
    thinking: thinkingFor(type, req, p, ctx.excludeThinking),
    score: top ? top.score : null,
    why,
    candidates: ranked.slice(0, 5).map((r) => `${r.id} ${r.score}`),
    warnings,
  };
}

function routingContext(entries, cfg) {
  const profiles = new Map(entries.map((e) => [e.id, profileOf(e, cfg.profiles)]));
  return { entries, profiles, exclude: cfg.exclude, excludeThinking: cfg.excludeThinking || DEFAULT_EXCLUDE_THINKING, pins: cfg.pins, chosen: new Map() };
}

/** A stored thinking level, stepped down when the person excluded it after the ticket was routed. */
function allowedThinking(level, exclude) {
  if (!level || !exclude.includes(level)) return level;
  const down = THINKING.filter((l) => !exclude.includes(l) && THINKING.indexOf(l) < THINKING.indexOf(level));
  return down.length ? down[down.length - 1] : level;
}


module.exports = {
  TRAITS,
  THINKING,
  DEFAULT_EXCLUDE_THINKING,
  WRITER,
  READER,
  TASK_TYPES,
  AGENTS,
  ACCEPT_TYPES,
  writes,
  MARKER,
  MAX_FALLBACKS,
  REQ_ENUMS,
  REQ_KEYS,
  str,
  isObj,
  strList,
  clamp,
  round,
  fail,
  globMatch,
  matchesAny,
  tail,
  parseCatalog,
  FAMILIES,
  familyOf,
  TIER_BONUS,
  TIER_BASE,
  inferProfile,
  profileOf,
  profileLine,
  normalizeRequirements,
  weightsFor,
  scoreProfile,
  thinkingFor,
  routeTask,
  routingContext,
  allowedThinking
};
