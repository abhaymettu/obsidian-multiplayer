// Frontmatter entry map (SPEC 7.1, ADR-22, 02 3.2). A file is a frontmatter container plus body text.
// fm: LoroMap key -> LoroMap { raw, ord, list?: LoroMovableList<string>, style: "block" | "flow" }.
// Reserved keys: OPEN / CLOSE (delimiter lines, present iff the file has frontmatter), TRAIL (standalone trailing
// comment lines), OPAQUE (whole block as one LWW register: flow style at top level, JSON, anchors, aliases).
// Invalid YAML never enters the CRDT: ingestFm returns "invalid" and the caller keeps the bytes as a draft.
import { LoroMap, LoroMovableList, type LoroDoc } from "loro-crdt";
import { docMutant } from "./structured.js";
import { parseDocument, isMap, isSeq, isScalar, isAlias, visit, type Node } from "yaml";

export const OPEN = "\u0000open", CLOSE = "\u0000close", TRAIL = "\u0000trail", OPAQUE = "\u0000opaque";
const RESERVED = new Set([OPEN, CLOSE, TRAIL, OPAQUE]);
export const SET_KEYS = new Set(["tags", "aliases", "cssclasses"]);

export interface FmEntry { key: string; raw: string; items?: string[]; style?: "block" | "flow" }
export interface FmParsed { open: string; close: string; entries: FmEntry[]; trail: string; opaque?: string }

/** Split file text into frontmatter block and body (02 3.2: fm iff the file starts with `---\n` and a closing `---` line follows). */
export function splitFm(text: string): { fm: { open: string; block: string; close: string } | null; body: string } {
  const m = /^---(\r?\n)/.exec(text);
  if (!m) return { fm: null, body: text };
  const open = m[0];
  let i = open.length;
  while (i <= text.length) {
    const nl = text.indexOf("\n", i);
    const line = nl < 0 ? text.slice(i) : text.slice(i, nl + 1);
    if (/^---\r?\n?$/.test(line) && (nl >= 0 || line.length)) return { fm: { open, block: text.slice(open.length, i), close: line }, body: text.slice(i + line.length) };
    if (nl < 0) break;
    i = nl + 1;
  }
  return { fm: null, body: text };
}

const strictParse = (src: string) => parseDocument(src, { version: "1.2", strict: true, uniqueKeys: true, prettyErrors: false });
function hasForbidden(doc: ReturnType<typeof strictParse>): boolean {
  let bad = false;
  visit(doc, { Node(_k, n) { const x = n as Node & { anchor?: string; tag?: string }; if (isAlias(n) || x.anchor || (x.tag && !x.tag.startsWith("tag:yaml.org,2002:"))) bad = true; } });
  return bad;
}
const lineEnd = (s: string) => (s.endsWith("\r\n") ? "\r\n" : "\n");

/** Writer-side validation of one entry: parses alone as a block mapping with exactly that one key (7.1). */
export function validEntry(key: string, raw: string): boolean {
  if (/^(%|---|\.\.\.)/m.test(raw)) return false;
  const d = strictParse(raw);
  if (d.errors.length || hasForbidden(d)) return false;
  const c = d.contents;
  if (!isMap(c) || c.flow || c.items.length !== 1) return false;
  const k = c.items[0].key;
  return isScalar(k) && String(k.value) === key;
}

/** Parse a frontmatter block into entries; "invalid" if the block is not strict YAML 1.2. */
export function parseFm(open: string, block: string, close: string): FmParsed | "invalid" {
  // the yaml parser recurses: a value nested ~1,000 deep overflows the stack, which is invalid text, not a crash
  try { return parseFmInner(open, block, close); } catch (e) { if (e instanceof RangeError) return "invalid"; throw e; }
}
function parseFmInner(open: string, block: string, close: string): FmParsed | "invalid" {
  const whole = strictParse(block);
  if (whole.errors.length) return "invalid";
  const c = whole.contents;
  if (c !== null && !isMap(c)) return "invalid";
  if ((c && isMap(c) && c.flow) || hasForbidden(whole) || /^\s*[{[]/.test(block)) return { open, close, entries: [], trail: "", opaque: block };
  const lines = block.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const entries: FmEntry[] = [];
  let pending = "";
  let cur: { key: string; raw: string } | null = null;
  for (const ln of lines) {
    const top = /^([^\s#\-][^:]*?|"[^"]*"|'[^']*'):(\s|$)/.exec(ln);
    if (top && !/^\s/.test(ln)) {
      if (cur) entries.push({ key: cur.key, raw: cur.raw });
      let key = top[1].trim(); if (/^["']/.test(key)) key = key.slice(1, -1);
      cur = { key, raw: pending + ln }; pending = "";
    } else if (/^\s*(#.*)?\r?\n?$/.test(ln) && !(cur && /^\s+#/.test(ln))) pending += ln;
    else if (cur) { cur.raw += pending + ln; pending = ""; }
    else return "invalid";
  }
  if (cur) entries.push({ key: cur.key, raw: cur.raw });
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.key) || RESERVED.has(e.key) || !validEntry(e.key, e.raw)) return "invalid";
    seen.add(e.key);
    const d = strictParse(e.raw); const v = (d.contents as { items: Array<{ value: unknown }> }).items[0].value;
    if (isSeq(v as Node)) {
      const seq = v as { flow?: boolean; items: Array<Node & { range?: [number, number, number] }> };
      if (seq.items.every((it) => isScalar(it) && it.range)) { e.items = seq.items.map((it) => e.raw.slice(it.range![0], it.range![1])); e.style = seq.flow ? "flow" : "block"; }
    }
  }
  return { open, close, entries, trail: pending };
}

/** U5: a plain word is its own YAML string value, so set dedup skips the YAML parser for it (20,000 tags: 7.9 s) */
const PLAIN_ITEM = /^[A-Za-z_][A-Za-z0-9_./-]*$/, YAML_WORDS = /^(true|false|null|yes|no|on|off|y|n|nan|inf)$/i;
function itemValue(raw: string): string { if (PLAIN_ITEM.test(raw) && !YAML_WORDS.test(raw)) return JSON.stringify({ k: raw }); const d = strictParse(`k: ${raw}\n`); const c = d.contents; return isMap(c) ? JSON.stringify(c.toJSON()) : raw; }
function renderList(e: { key: string; raw: string; style?: string }, items: string[]): string {
  const eol = lineEnd(e.raw);
  const keyLine = e.raw.split(/\r?\n/).find((l) => !/^\s*(#|$)/.test(l)) ?? `${e.key}:`;
  const lead = e.raw.slice(0, e.raw.indexOf(keyLine));
  const head = keyLine.slice(0, keyLine.indexOf(":") + 1);
  if (e.style === "flow") return `${lead}${head} [${items.join(", ")}]${eol}`;
  const ind = /\n(\s*)- /.exec(e.raw)?.[1] ?? "  ";
  return `${lead}${head}${eol}${items.map((i) => `${ind}- ${i}${eol}`).join("")}`;
}

/** Project the fm map to text (empty string if the file has no frontmatter). */
export function projectFm(doc: LoroDoc): string {
  const fm = doc.getMap("fm");
  const open = fm.get(OPEN) as string | undefined;
  if (!open) return "";
  const close = (fm.get(CLOSE) as string | undefined) ?? "---\n";
  const opaque = fm.get(OPAQUE) as string | undefined;
  if (opaque !== undefined) return open + opaque + close;
  const ents: Array<{ key: string; ord: number; text: string }> = [];
  for (const key of fm.keys()) {
    if (RESERVED.has(key)) continue;
    const m = fm.get(key);
    if (!(m instanceof LoroMap)) continue;
    const raw = String(m.get("raw") ?? ""); const ord = Number(m.get("ord") ?? 0);
    const list = m.get("list");
    let text = raw;
    if (list instanceof LoroMovableList) {
      let items = list.toArray().map(String);
      if (SET_KEYS.has(key)) { const s = new Set<string>(); items = items.filter((i) => { const v = itemValue(i); if (s.has(v)) return false; s.add(v); return true; }); }
      const rendered = renderList({ key, raw, style: String(m.get("style") ?? "block") }, items);
      // U5: raw already renders the list as is: no YAML parse (20,000 items: 1.1 s per projection)
      if (rendered !== raw) {
        const parsed = parseFm("---\n", raw, "---\n");
        const rawItems = parsed !== "invalid" ? parsed.entries[0]?.items : undefined;
        if (!rawItems || rawItems.length !== items.length || rawItems.some((x, i) => x !== items[i])) text = rendered;
      }
    }
    ents.push({ key, ord, text });
  }
  ents.sort((a, b) => a.ord - b.ord || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return open + ents.map((e) => e.text).join("") + String(fm.get(TRAIL) ?? "") + close;
}

/** LCS table cells allowed (Int32, 16 MiB); past it the changed middle is replaced whole (Carbon S3). */
const LCS_CELLS = 4_000_000;
function lcsOps(a: string[], b: string[]): Array<{ op: "del"; i: number } | { op: "ins"; i: number; v: string }> {
  // common prefix and suffix are kept as is; only the middle a[p..a.length-q) vs b[p..b.length-q) is diffed
  let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0; while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  const n = a.length - p - q, m = b.length - p - q, w = m + 1;
  const keptA = new Set<number>(), keptB = new Set<number>();
  if (n > 0 && m > 0 && ((n + 1) * w <= LCS_CELLS || docMutant.dense2dLcs)) {
    const t = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i * w + j] = a[p + i] === b[p + j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    let i = 0, j = 0;
    while (i < n && j < m) { if (a[p + i] === b[p + j]) { keptA.add(p + i); keptB.add(p + j); i++; j++; } else if (t[(i + 1) * w + j]! >= t[i * w + j + 1]!) i++; else j++; }
  }
  const ops: Array<{ op: "del"; i: number } | { op: "ins"; i: number; v: string }> = [];
  for (let x = p + n - 1; x >= p; x--) if (!keptA.has(x)) ops.push({ op: "del", i: x });
  // inserts against the post-delete array, left to right
  for (let y = p; y < p + m; y++) if (!keptB.has(y)) ops.push({ op: "ins", i: y, v: b[y]! });
  return ops;
}

/** Entry-level diff of parsed frontmatter into the fm map of `doc` (02 3.2). */
export function ingestFm(doc: LoroDoc, p: FmParsed | null) {
  const fm = doc.getMap("fm");
  if (!p) { for (const k of fm.keys()) fm.delete(k); return; }
  if (fm.get(OPEN) !== p.open) fm.set(OPEN, p.open);
  if (fm.get(CLOSE) !== p.close) fm.set(CLOSE, p.close);
  if (p.opaque !== undefined) { for (const k of fm.keys()) if (k !== OPEN && k !== CLOSE && k !== OPAQUE) fm.delete(k); if (fm.get(OPAQUE) !== p.opaque) fm.set(OPAQUE, p.opaque); return; }
  if (fm.get(OPAQUE) !== undefined) fm.delete(OPAQUE);
  if ((fm.get(TRAIL) ?? "") !== p.trail) { if (p.trail) fm.set(TRAIL, p.trail); else fm.delete(TRAIL); }
  const want = new Set(p.entries.map((e) => e.key));
  for (const k of fm.keys()) if (!RESERVED.has(k) && !want.has(k)) fm.delete(k);
  const ords = p.entries.map((e) => { const m = fm.get(e.key); return m instanceof LoroMap ? Number(m.get("ord")) : NaN; });
  const known = ords.filter((x) => !Number.isNaN(x));
  const ordered = known.every((x, i) => i === 0 || x > known[i - 1]);
  for (let idx = 0; idx < p.entries.length; idx++) {
    const e = p.entries[idx];
    let m = fm.get(e.key);
    let ord: number;
    if (!ordered) ord = idx;
    else if (!Number.isNaN(ords[idx])) ord = ords[idx];
    else {
      let lo = -1, hi = NaN;
      for (let j = idx - 1; j >= 0; j--) if (!Number.isNaN(ords[j])) { lo = ords[j]; break; }
      for (let j = idx + 1; j < ords.length; j++) if (!Number.isNaN(ords[j])) { hi = ords[j]; break; }
      ord = Number.isNaN(hi) ? lo + 1 : (lo + hi) / 2; ords[idx] = ord;
    }
    if (!(m instanceof LoroMap)) m = fm.setContainer(e.key, new LoroMap());
    const em = m as LoroMap;
    if (em.get("ord") !== ord) em.set("ord", ord);
    if (em.get("raw") !== e.raw) em.set("raw", e.raw);
    const list = em.get("list");
    if (e.items) {
      if (em.get("style") !== e.style) em.set("style", e.style ?? "block");
      const l = list instanceof LoroMovableList ? list : em.setContainer("list", new LoroMovableList());
      for (const op of lcsOps(l.toArray().map(String), e.items)) { if (op.op === "del") l.delete(op.i, 1); else l.insert(op.i, op.v); }
    } else if (list !== undefined) { em.delete("list"); em.delete("style"); }
  }
}
