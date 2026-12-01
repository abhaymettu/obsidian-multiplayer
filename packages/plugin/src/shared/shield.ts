// AINV-08 exfiltration shield, the parts shared by the plugin and the Web Guest (UNIFIED-SPEC 6.1, D16).
// No obsidian imports. Pure helpers plus DOM neutralizing that runs before an element can fetch.

/** Unicode bidi controls and marks, rendered as visible pills (AINV-08). */
export const BIDI: Record<string, string> = {
  "\u061C": "ALM", "\u200E": "LRM", "\u200F": "RLM",
  "\u202A": "LRE", "\u202B": "RLE", "\u202C": "PDF", "\u202D": "LRO", "\u202E": "RLO",
  "\u2066": "LRI", "\u2067": "RLI", "\u2068": "FSI", "\u2069": "PDI",
};
export const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** `[RLO U+202E]` */
export function bidiLabel(ch: string): string {
  const cp = ch.codePointAt(0) ?? 0;
  return `[${BIDI[ch] ?? "BIDI"} U+${cp.toString(16).toUpperCase().padStart(4, "0")}]`;
}

export function bidiPill(doc: Document, ch: string): HTMLElement {
  const s = doc.createElement("span");
  s.className = "obmp-bidi";
  s.textContent = bidiLabel(ch);
  s.setAttribute("data-cp", (ch.codePointAt(0) ?? 0).toString(16));
  return s;
}

/** Replace every bidi control under `root` with a pill (reading view, Web Guest lists, names). */
export function pillifyBidi(root: Node): number {
  const doc = root.ownerDocument ?? (root as Document);
  const walker = doc.createTreeWalker(root, 4 /* SHOW_TEXT */);
  const hits: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    BIDI_RE.lastIndex = 0;
    if (BIDI_RE.test((n as Text).data) && !(n.parentElement?.closest(".obmp-bidi"))) hits.push(n as Text);
  }
  let count = 0;
  for (const t of hits) {
    const frag = doc.createDocumentFragment();
    let last = 0;
    BIDI_RE.lastIndex = 0;
    for (const m of t.data.matchAll(BIDI_RE)) {
      const i = m.index ?? 0;
      if (i > last) frag.appendChild(doc.createTextNode(t.data.slice(last, i)));
      frag.appendChild(bidiPill(doc, m[0]));
      last = i + m[0].length;
      count++;
    }
    if (last < t.data.length) frag.appendChild(doc.createTextNode(t.data.slice(last)));
    t.replaceWith(frag);
  }
  return count;
}

/** Plain text with bidi controls spelled out, for attribute values and titles. */
export function spellBidi(s: string): string {
  return s.replace(BIDI_RE, (c) => bidiLabel(c));
}

export type UriVerdict = "external" | "internal" | "open-note" | "block";

/** URI allowlist (AINV-08): http, https, mailto, internal links, obsidian:// open-note only. */
export function uriVerdict(raw: string): UriVerdict {
  // WHATWG URL parsing drops ASCII tab/newline anywhere and C0 controls and spaces at the ends
  const href = raw.replace(/[\t\n\r]/g, "").replace(/^[\u0000- ]+|[\u0000- ]+$/g, "");
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(href);
  if (!m) return href.startsWith("//") ? "block" : "internal";
  const scheme = m[1].toLowerCase();
  if (scheme === "http" || scheme === "https" || scheme === "mailto") return "external";
  if (scheme === "app") return "internal"; // Obsidian's own resource origin
  if (scheme === "obsidian") {
    const rest = href.slice(m[0].length).replace(/^\/\//, "");
    const action = rest.split(/[/?#]/, 1)[0].toLowerCase();
    return action === "open" ? "open-note" : "block";
  }
  return "block";
}

export function uriAllowed(raw: string): boolean {
  return uriVerdict(raw) !== "block";
}

/** A URL that would leave the device: http(s), protocol-relative, or any unknown scheme. */
export function isExternalUrl(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (/^(data|blob|app|capacitor):/i.test(s)) return false; // inline or device-local, no request leaves
  if (s.startsWith("//")) return true;
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s);
}

const URL_IN_CSS = /url\(\s*(['"]?)([^'")]+)\1\s*\)|@import\s+(['"])([^'"]+)\3/gi;
export function cssHasExternalUrl(css: string): boolean {
  for (const m of css.matchAll(URL_IN_CSS)) if (isExternalUrl(m[2] ?? m[4] ?? "")) return true;
  return false;
}

const MEDIA_ATTRS = ["src", "srcset", "poster", "data", "href", "xlink:href", "background"] as const;
const MEDIA_TAGS = new Set(["IMG", "IFRAME", "VIDEO", "AUDIO", "SOURCE", "OBJECT", "EMBED", "WEBVIEW", "TRACK", "INPUT", "IMAGE", "USE", "FRAME", "LINK"]);

/**
 * Take every external fetch target off `el` and keep it in data-obmp-* so `Load` can restore it.
 * Returns true when something was held. Runs on detached and attached elements alike.
 */
export function neutralize(el: Element): boolean {
  let held = false;
  if (MEDIA_TAGS.has(el.tagName.toUpperCase())) {
    if (el.tagName === "LINK" && !/\b(stylesheet|preload|prefetch|icon|import)\b/i.test(el.getAttribute("rel") ?? "")) return false;
    if (el.tagName === "INPUT" && (el.getAttribute("type") ?? "").toLowerCase() !== "image") return false;
    for (const a of MEDIA_ATTRS) {
      const v = el.getAttribute(a);
      if (v == null) continue;
      const ext = a === "srcset" ? v.split(",").some((p) => isExternalUrl(p.trim().split(/\s+/)[0] ?? "")) : isExternalUrl(v);
      if (!ext) continue;
      el.setAttribute(`data-obmp-${a.replace(":", "-")}`, v);
      el.removeAttribute(a);
      held = true;
    }
  }
  const style = el.getAttribute("style");
  if (style && cssHasExternalUrl(style)) {
    el.setAttribute("data-obmp-style", style);
    el.removeAttribute("style");
    held = true;
  }
  if (el.tagName === "STYLE" && cssHasExternalUrl(el.textContent ?? "")) {
    el.setAttribute("data-obmp-css", el.textContent ?? "");
    el.textContent = "";
    held = true;
  }
  if (held) el.setAttribute("data-obmp-held", "1");
  return held;
}

/** Neutralize `root` and everything under it. */
export function neutralizeTree(root: Element, keep?: (e: Element) => boolean): Element[] {
  const out: Element[] = [];
  if (!keep?.(root) && neutralize(root)) out.push(root);
  for (const e of Array.from(root.querySelectorAll("*"))) if (!keep?.(e) && neutralize(e)) out.push(e);
  return out;
}

/** Put the held targets back, loading with no Referer. */
export function restoreHeld(el: Element): void {
  el.setAttribute("referrerpolicy", "no-referrer");
  if (el.tagName === "IFRAME") el.setAttribute("credentialless", "");
  for (const a of MEDIA_ATTRS) {
    const k = `data-obmp-${a.replace(":", "-")}`;
    const v = el.getAttribute(k);
    if (v == null) continue;
    el.removeAttribute(k);
    el.setAttribute(a, v);
  }
  const st = el.getAttribute("data-obmp-style");
  if (st != null) {
    el.removeAttribute("data-obmp-style");
    el.setAttribute("style", st);
  }
  const css = el.getAttribute("data-obmp-css");
  if (css != null) {
    el.removeAttribute("data-obmp-css");
    el.textContent = css;
  }
  el.removeAttribute("data-obmp-held");
}

/** Shield chip: shape (octagon), icon and text, never colour alone. */
export function shieldChip(doc: Document, onLoad: () => void): HTMLElement {
  const chip = doc.createElement("span");
  chip.className = "obmp-shield-chip";
  chip.setAttribute("role", "group");
  chip.setAttribute("aria-label", "External media blocked");
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("class", "obmp-shield-icon");
  svg.setAttribute("aria-hidden", "true");
  const oct = doc.createElementNS(ns, "path");
  oct.setAttribute("d", "M5.2 1.5h5.6l3.7 3.7v5.6l-3.7 3.7H5.2l-3.7-3.7V5.2z M4.6 11.4l6.8-6.8");
  svg.appendChild(oct);
  chip.appendChild(svg);
  const t = doc.createElement("span");
  t.className = "obmp-shield-text";
  t.textContent = "External media blocked";
  chip.appendChild(t);
  const b = doc.createElement("button");
  b.className = "obmp-shield-load";
  b.type = "button";
  b.textContent = "Load";
  b.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onLoad();
  });
  chip.appendChild(b);
  return chip;
}

/** CSV cells (RFC 4180 quoting: commas and newlines inside quotes stay in the cell, "" is a quote). */
export function csvCells(csv: string): string[] {
  const out: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i]!;
    if (q) {
      if (ch === '"' && csv[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") q = true;
    else if (ch === ",") { out.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && csv[i + 1] === "\n") i++;
      out.push(cell);
      cell = "";
    } else cell += ch;
  }
  if (cell !== "") out.push(cell);
  return out;
}
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
/** a cell a spreadsheet would run as a formula (3.3, OWASP CSV injection): leads with = + - @ tab or CR, unless a plain number */
export function isFormulaCell(cell: string): boolean {
  if (/^[\t\r]/.test(cell)) return true;
  const c = cell.trimStart();
  return /^[=+\-@]/.test(c) && !NUMBER.test(c);
}
/** CSV cells that a spreadsheet would run as a formula (3.3). */
export function formulaCellCount(csv: string): number {
  return csvCells(csv).filter(isFormulaCell).length;
}
/** formula cells in `after` that `before` did not hold (multiset by cell text): what this edit added */
export function newFormulaCells(before: string, after: string): number {
  const had = new Map<string, number>();
  for (const c of csvCells(before)) if (isFormulaCell(c)) had.set(c, (had.get(c) ?? 0) + 1);
  let n = 0;
  for (const c of csvCells(after)) {
    if (!isFormulaCell(c)) continue;
    const k = had.get(c) ?? 0;
    if (k > 0) had.set(c, k - 1);
    else n++;
  }
  return n;
}
