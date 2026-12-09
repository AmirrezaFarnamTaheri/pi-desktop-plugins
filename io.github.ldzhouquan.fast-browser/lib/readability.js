/**
 * Page → markdown.
 *
 * Steel does this with `defuddle` + `jsdom` + `turndown`; this plugin has no
 * runtime dependency, so the shape of the idea is kept and the libraries are
 * not: one page script reduces the document to a compact block list, and the
 * renderer below turns those blocks into markdown in Node. That split is also
 * why the interesting half — the renderer — is unit-testable without a browser.
 *
 * What it does not do: fetch, follow links, run a readability model, or keep
 * images inline. Remote images are emitted as markdown links only.
 */

"use strict";

const MAX_BLOCKS = 400;
const MAX_CHARS = 120_000;
const MAX_TABLE_ROWS = 40;
const MAX_TABLE_COLS = 8;
const DEFAULT_MAX_CHARS = 20_000;

/** Containers that are chrome rather than content, by tag. */
const SKIP_TAGS = ["SCRIPT", "STYLE", "NOSCRIPT", "IFRAME", "SVG", "CANVAS", "TEMPLATE", "FORM", "BUTTON", "SELECT", "INPUT", "NAV", "FOOTER", "ASIDE"];

/**
 * Page script: pick the article-shaped container, walk it into blocks.
 * Everything is capped inside the page so a pathological document cannot send
 * megabytes through the CDP channel.
 */
function extractScript() {
  return `(() => {
  const MAX_BLOCKS = ${MAX_BLOCKS}, MAX_CHARS = ${MAX_CHARS};
  const MAX_TABLE_ROWS = ${MAX_TABLE_ROWS}, MAX_TABLE_COLS = ${MAX_TABLE_COLS};
  const SKIP_TAGS = ${JSON.stringify(SKIP_TAGS)};
  const NOISE = /(^|[-_])(comment|sidebar|footer|nav|share|related|promo|sponsor|advert|banner|cookie|consent|subscribe|newsletter|breadcrumb|menu|modal|popup|social|widget|skip-link|sr-only|toolbar|pagination)([-_]|$)/i;

  const meta = {};
  const attr = (selector, name) => {
    const el = document.querySelector(selector);
    return el ? String(el.getAttribute(name) || "").trim() : "";
  };
  meta.description = attr('meta[name="description"]', "content") || attr('meta[property="og:description"]', "content");
  meta.siteName = attr('meta[property="og:site_name"]', "content");
  meta.author = attr('meta[name="author"]', "content") || attr('[rel="author"]', "content");
  meta.published = attr('meta[property="article:published_time"]', "content") || attr("time[datetime]", "datetime");
  meta.canonical = attr('link[rel="canonical"]', "href");
  meta.image = attr('meta[property="og:image"]', "content");
  meta.lang = document.documentElement.getAttribute("lang") || "";
  const jsonLd = [];
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    const text = String(script.textContent || "").trim();
    if (text) jsonLd.push(text.slice(0, 2000));
    if (jsonLd.length >= 3) break;
  }
  meta.jsonLd = jsonLd;

  const noise = (el) => {
    if (SKIP_TAGS.includes(el.tagName)) return true;
    const role = el.getAttribute("role") || "";
    if (role === "navigation" || role === "banner" || role === "contentinfo" || role === "complementary") return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    const id = el.id || "";
    const cls = typeof el.className === "string" ? el.className : "";
    return NOISE.test(id) || NOISE.test(cls);
  };

  const scoreOf = (el) => {
    let score = 0;
    for (const block of el.querySelectorAll("p, pre, li, h2, h3, blockquote")) {
      const length = String(block.textContent || "").trim().length;
      if (length > 25) score += Math.min(length, 600);
    }
    return score / (1 + el.querySelectorAll("*").length * 0.02);
  };

  const candidates = [document.body].filter(Boolean);
  for (const el of document.querySelectorAll('article, main, [role="main"], main article, .post, .article, .entry-content, #content')) {
    candidates.push(el);
  }
  let root = null;
  let best = 0;
  for (const candidate of candidates) {
    const score = scoreOf(candidate);
    if (score > best) { best = score; root = candidate; }
  }
  if (!root) root = document.body || document.documentElement;

  const text = (el) => String(el.textContent || "").replace(/\\s+/g, " ").trim();

  // Inline markdown for one block: links, code, emphasis survive; everything else flattens.
  const inline = (node) => {
    let out = "";
    for (const child of node.childNodes) {
      if (child.nodeType === 3) { out += child.nodeValue; continue; }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName;
      if (tag === "A") {
        const href = String(child.getAttribute("href") || "").trim();
        const label = inline(child).trim();
        out += href && !/^javascript:/i.test(href) ? "[" + label + "](" + href + ")" : label;
      } else if (tag === "CODE") {
        const code = text(child);
        out += code ? "\`" + code + "\`" : "";
      } else if (tag === "STRONG" || tag === "B") {
        const strong = inline(child).trim();
        out += strong ? "**" + strong + "**" : "";
      } else if (tag === "EM" || tag === "I") {
        const em = inline(child).trim();
        out += em ? "_" + em + "_" : "";
      } else if (tag === "BR") {
        out += " ";
      } else {
        out += inline(child);
      }
    }
    return out;
  };

  const blocks = [];
  let truncated = false;
  let removed = 0;
  let chars = 0;

  const push = (typ, body, extra) => {
    const clean = String(body == null ? "" : body).replace(/[ \\t\\u00a0]+/g, " ").replace(/ ?\\n ?/g, "\\n").trim();
    if (!clean) return;
    if (blocks.length >= MAX_BLOCKS || chars >= MAX_CHARS) { truncated = true; return; }
    const block = Object.assign({ t: typ, text: clean }, extra || {});
    blocks.push(block);
    chars += clean.length;
  };

  const listDepth = new Map();
  const walk = (node, depth) => {
    if (node.nodeType === 3) return;
    if (node.nodeType !== 1) return;
    const el = node;
    if (noise(el)) { removed += 1; return; }
    const tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) { push(tag.toLowerCase(), inline(el)); return; }
    if (tag === "P") {
      const body = inline(el).trim();
      // A paragraph that holds only a link or an image is navigation, not prose.
      if (body.length > 0) push("p", body);
      return;
    }
    if (tag === "BLOCKQUOTE") { push("quote", inline(el)); return; }
    if (tag === "PRE") {
      const code = String(el.textContent || "").replace(/\\s+$/g, "");
      const lang = (el.querySelector("code") && (el.querySelector("code").className || "")) || "";
      const match = /language-([\\w-]+)/.exec(String(lang));
      push("pre", code.replace(/^\\s+/, ""), { lang: match ? match[1] : "" });
      return;
    }
    if (tag === "LI") {
      const level = listDepth.get(el.parentElement) || depth;
      push("li", inline(el), { depth: Math.min(level, 6) });
      return;
    }
    if (tag === "IMG") {
      const src = String(el.getAttribute("src") || "").trim();
      if (src && !/^data:/i.test(src)) push("img", String(el.getAttribute("alt") || "").trim(), { src });
      return;
    }
    if (tag === "TABLE") {
      const rows = [];
      for (const tr of el.querySelectorAll("tr")) {
        const cells = [];
        for (const cell of tr.querySelectorAll("th, td")) {
          cells.push(text(cell));
          if (cells.length >= MAX_TABLE_COLS) break;
        }
        if (cells.length) rows.push(cells);
        if (rows.length >= MAX_TABLE_ROWS) { truncated = true; break; }
      }
      if (rows.length) push("table", "", { rows });
      return;
    }
    if (tag === "HR") { push("hr", ""); return; }
    if (tag === "UL" || tag === "OL") {
      listDepth.set(el, depth);
      for (const child of el.children) walk(child, depth + 1);
      return;
    }
    for (const child of el.childNodes) walk(child, depth);
  };

  walk(root, 0);

  return {
    url: location.href,
    title: String(document.title || "").trim(),
    meta,
    blocks,
    stats: { blocks: blocks.length, chars, removed, truncated },
  };
})()`;
}

/** Escape the characters that would otherwise break a markdown line. */
function escapeText(value) {
  return String(value == null ? "" : value).replace(/\|/g, "\\|");
}

function renderTable(rows) {
  const width = Math.max(...rows.map((row) => row.length));
  const line = (row) => `| ${Array.from({ length: width }, (_, index) => escapeText(row[index] || "")).join(" | ")} |`;
  const head = [line(rows[0]), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`];
  return [...head, ...rows.slice(1).map(line)].join("\n");
}

/** Blocks → markdown. Separate from the page script so it is testable in Node. */
function renderMarkdown(payload, options) {
  const settings = options || {};
  const maxChars = Number.isFinite(Number(settings.maxChars)) && Number(settings.maxChars) > 0
    ? Math.min(Number(settings.maxChars), MAX_CHARS)
    : DEFAULT_MAX_CHARS;
  const blocks = payload && Array.isArray(payload.blocks) ? payload.blocks : [];
  const out = [];
  let used = 0;
  let cut = false;

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const body = String(block.text == null ? "" : block.text);
    let chunk = "";
    switch (block.t) {
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
        chunk = `${"#".repeat(Number(block.t.slice(1)))} ${body}`;
        break;
      case "p": chunk = body; break;
      case "quote": chunk = body.split("\n").map((line) => `> ${line}`).join("\n"); break;
      case "li": chunk = `${"  ".repeat(Math.max(0, Number(block.depth) || 0))}- ${body}`; break;
      case "pre": chunk = `\`\`\`${block.lang || ""}\n${body}\n\`\`\``; break;
      case "img": chunk = block.src ? `![${body}](${block.src})` : ""; break;
      case "hr": chunk = "---"; break;
      case "table": chunk = Array.isArray(block.rows) && block.rows.length ? renderTable(block.rows) : ""; break;
      default: chunk = "";
    }
    if (!chunk) continue;
    if (used + chunk.length > maxChars) {
      cut = true;
      // One character goes to the ellipsis itself; without reserving it the returned
      // markdown could be one character over the budget the caller asked for.
      const room = maxChars - used - 1;
      if (room > 40) out.push(`${chunk.slice(0, room)}…`);
      break;
    }
    out.push(chunk);
    used += chunk.length + 2;
  }

  return {
    markdown: out.join("\n\n"),
    chars: used,
    truncated: cut || Boolean(payload && payload.stats && payload.stats.truncated),
    blocks: out.length,
  };
}

/**
 * Read the attached target and return markdown.
 * `deps` is `{ evaluate(expression) }`, stubbed in tests.
 */
async function pageToMarkdown(deps, options) {
  const settings = options || {};
  const payload = await deps.evaluate(extractScript());
  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "Page returned no readable content" };
  }
  const rendered = renderMarkdown(payload, { maxChars: settings.maxChars });
  if (!rendered.markdown) {
    return {
      ok: false,
      error: "No readable content found: the page may be a script-rendered shell, an image, or a navigation page",
      url: payload.url || null,
      title: payload.title || null,
    };
  }
  const meta = payload.meta && typeof payload.meta === "object" ? payload.meta : {};
  return {
    ok: true,
    url: typeof payload.url === "string" ? payload.url : null,
    title: typeof payload.title === "string" ? payload.title : null,
    meta: {
      description: meta.description || "",
      siteName: meta.siteName || "",
      author: meta.author || "",
      published: meta.published || "",
      canonical: meta.canonical || "",
      image: meta.image || "",
      lang: meta.lang || "",
      jsonLd: Array.isArray(meta.jsonLd) ? meta.jsonLd.length : 0,
    },
    markdown: rendered.markdown,
    stats: {
      ...(payload.stats && typeof payload.stats === "object" ? payload.stats : {}),
      chars: rendered.chars,
      blocks: rendered.blocks,
      truncated: rendered.truncated,
    },
  };
}

module.exports = { pageToMarkdown, renderMarkdown, extractScript, SKIP_TAGS, DEFAULT_MAX_CHARS };
