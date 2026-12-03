// Canvas (.canvas, 02 3.3, SPEC 7.2) and Bases (.base, 02 3.4, SPEC 7.3): maps keyed by stable ids, per-field
// last writer wins, the file always emitted from the model (never merged as text), so no merge can produce invalid
// JSON or YAML, a duplicate id, or an edge to a missing node. Invalid disk text never enters the CRDT (draft).
import { LoroMap, LoroText, type LoroDoc } from "loro-crdt";
import { isLoroMap, keysOf } from "./loro-keys.js";
import YAML from "yaml";
import { diffAlgo1 } from "../disk/algo1.js";

type J = null | boolean | number | string | J[] | { [k: string]: J };
type Obj = { [k: string]: J };
/** Test-only null arms for the doc layer (UNIFIED-SPEC 6.2 `akill-mutants`): never set outside the kill suite. */
export const docMutant: { dense2dLcs?: boolean; noDepthCap?: boolean; noCst?: boolean } = {};   // noCst: bases projected by YAML.stringify (pre-P0-8)
export const isStructured = (path: string) => /\.(canvas|base)$/i.test(path);
const isCanvas = (path: string) => /\.canvas$/i.test(path);
const SEEN = "\u0000seen";
const F = "f:";                                   // a JSON field stored as one last-writer-wins value
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
/** Nesting a structured value may have. Deeper text is unparseable (DRAFT): a value 10,000 deep breaks the Loro
 * WASM instance on set, and recursion over it overflows the stack (Carbon S3). Real Canvas and Bases files are < 10. */
export const MAX_DEPTH = 128;
/** True when `v` nests deeper than MAX_DEPTH (iterative, so any input is safe). */
export function tooDeep(v: unknown): boolean {
  if (docMutant.noDepthCap) return false;
  const stack: Array<[unknown, number]> = [[v, 0]];
  while (stack.length) {
    const [x, d] = stack.pop()!;
    if (typeof x !== "object" || x === null) continue;
    if (d >= MAX_DEPTH) return true;
    for (const c of Array.isArray(x) ? x : Object.values(x)) stack.push([c, d + 1]);
  }
  return false;
}
/** AINV-07: nesting of raw JSON or YAML text before any parser runs (brackets outside quotes, or block indentation
 * past MAX_DEPTH levels of 2 spaces); linear, so a 5,000-deep file is refused in microseconds instead of parsed. */
export function textTooDeep(t: string): boolean {
  if (docMutant.noDepthCap) return false;
  let d = 0, q = "", lineStart = true, ind = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === "\\" && q === '"') i++; else if (c === q) q = ""; else if (c === "\n") { lineStart = true; ind = 0; } continue; }
    if (lineStart) { if (c === " ") { if (++ind > 2 * MAX_DEPTH) return true; continue; } lineStart = false; }
    if (c === "\n") { lineStart = true; ind = 0; } else if (c === '"' || c === "'") q = c;
    else if (c === "[" || c === "{") { if (++d > MAX_DEPTH) return true; }
    else if (c === "]" || c === "}") d = Math.max(0, d - 1);
  }
  return false;
}
/** 3.1 canvas caps: 5,000 nodes, 10,000 edges, coordinates finite with abs(v) <= 1e7 */
export const CANVAS_MAX_NODES = 5000, CANVAS_MAX_EDGES = 10000, CANVAS_MAX_COORD = 1e7;
const badCoord = (v: unknown) => v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > CANVAS_MAX_COORD);
/** Key-order-free JSON: the semantic form two texts are compared in (D8). Past MAX_DEPTH the plain JSON is used. */
const stable = (v: unknown, d = 0): string => d > MAX_DEPTH ? String(JSON.stringify(v)) : Array.isArray(v) ? `[${v.map((x) => stable(x, d + 1)).join(",")}]` : isObj(v) ? `{${Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k], d + 1)).join(",")}}` : JSON.stringify(v);
const same = (a: unknown, b: unknown) => stable(a) === stable(b);
const setIf = (m: LoroMap, k: string, v: J) => { if (!same(m.get(k), v)) m.set(k, v as never); };
function syncText(t: LoroText, want: string) {
  for (const sp of diffAlgo1(t.toString(), want)) { if (sp.del) t.delete(sp.pos, sp.del); if (sp.insert) t.insert(sp.pos, sp.insert); }
}
/** Field keys of a child map, in insertion-independent order. */
const fieldKeys = (m: LoroMap) => keysOf(m).filter((k) => k.startsWith(F)).map((k) => k.slice(F.length));
function syncFields(m: LoroMap, want: Obj, skip: Set<string>) {
  for (const k of fieldKeys(m)) if (!(k in want) || skip.has(k)) m.delete(F + k);
  for (const [k, v] of Object.entries(want)) if (!skip.has(k)) setIf(m, F + k, v);
}
const child = (parent: LoroMap, k: string): LoroMap => { const c: unknown = parent.get(k); return isLoroMap(c) ? c : parent.setContainer(k, new LoroMap()); };

// ---------------------------------------------------------------- Canvas ----------------------------------------------------------------
const NODE_ORDER = ["id", "type", "text", "file", "subpath", "url", "label", "x", "y", "width", "height", "color"];
const EDGE_ORDER = ["id", "fromNode", "fromSide", "fromEnd", "toNode", "toSide", "toEnd", "color", "label"];
const ordered = (o: Obj, order: string[]): Obj => { const out: Obj = {}; for (const k of order) if (k in o) out[k] = o[k]!; for (const k of Object.keys(o).sort()) if (!(k in out)) out[k] = o[k]!; return out; };
const NODE_SKIP = new Set(["id", "x", "y", "width", "height", "text"]);
const EDGE_SKIP = new Set(["id"]);

function canvasModel(doc: LoroDoc) {
  return { nodes: doc.getMap("cv_nodes"), edges: doc.getMap("cv_edges"), top: doc.getMap("cv_top") };
}
interface PNode { id: string; z: number; obj: Obj }
function canvasNodes(doc: LoroDoc): PNode[] {
  const { nodes } = canvasModel(doc);
  const out: PNode[] = [];
  for (const id of keysOf(nodes)) {
    const m: unknown = nodes.get(id); if (!isLoroMap(m)) continue;
    const o: Obj = { id };
    for (const k of fieldKeys(m)) o[k] = m.get(F + k) as J;
    const t = m.get("text"); if (t instanceof LoroText) o.text = t.toString();
    const pos = m.get("pos") as J; if (Array.isArray(pos)) { o.x = pos[0] ?? 0; o.y = pos[1] ?? 0; }
    const size = m.get("size") as J; if (Array.isArray(size)) { o.width = size[0] ?? 0; o.height = size[1] ?? 0; }
    out.push({ id, z: Number(m.get("z") ?? 0), obj: ordered(o, NODE_ORDER) });
  }
  return out.sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
/** Edges whose endpoints both exist (I8: a dangling edge stays in the CRDT and is not projected). */
function canvasEdges(doc: LoroDoc, live: Set<string>): Obj[] {
  const { edges } = canvasModel(doc);
  const out: Obj[] = [];
  for (const id of [...keysOf(edges)].sort()) {
    const m: unknown = edges.get(id); if (!isLoroMap(m)) continue;
    const o: Obj = { id };
    for (const k of fieldKeys(m)) o[k] = m.get(F + k) as J;
    if (!live.has(String(o.fromNode)) || !live.has(String(o.toNode))) continue;
    out.push(ordered(o, EDGE_ORDER));
  }
  return out;
}
function projectCanvas(doc: LoroDoc): string {
  const { top } = canvasModel(doc);
  if (!top.get(SEEN)) return "";
  const nodes = canvasNodes(doc);
  const out: Obj = { nodes: nodes.map((n) => n.obj), edges: canvasEdges(doc, new Set(nodes.map((n) => n.id))) };
  for (const k of keysOf(top).filter((x) => x.startsWith(F)).sort()) out[k.slice(F.length)] = top.get(k) as J;
  return JSON.stringify(out, null, "\t");
}
/** Positions a node may keep: the longest run of existing nodes, in disk order, whose z already increases. */
function keepByLis(zs: Array<number | null>): Set<number> {
  const tails: number[] = []; const prev = new Array<number>(zs.length).fill(-1);
  zs.forEach((z, i) => {
    if (z === null) return;
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (zs[tails[mid]]! < z) lo = mid + 1; else hi = mid; }
    if (lo > 0) prev[i] = tails[lo - 1]!;
    tails[lo] = i;
  });
  const keep = new Set<number>();
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]!) keep.add(i);
  return keep;
}
function ingestCanvas(doc: LoroDoc, text: string): boolean {
  const { nodes, edges, top } = canvasModel(doc);
  let data: unknown;
  if (text.trim() === "") { if (!top.get(SEEN)) return true; return false; }
  if (textTooDeep(text)) return false;
  try { data = JSON.parse(text); } catch { return false; }
  if (!isObj(data) || tooDeep(data)) return false;
  const dn = data.nodes ?? [], de = data.edges ?? [];
  if (!Array.isArray(dn) || !Array.isArray(de) || !dn.every((n) => isObj(n) && typeof n.id === "string") || !de.every((e) => isObj(e) && typeof e.id === "string")) return false;
  if (dn.length > CANVAS_MAX_NODES || de.length > CANVAS_MAX_EDGES || (dn as Obj[]).some((n) => badCoord(n.x) || badCoord(n.y) || badCoord(n.width) || badCoord(n.height))) return false;
  const nodeIds = (dn as Obj[]).map((n) => n.id as string), edgeIds = (de as Obj[]).map((e) => e.id as string);
  if (new Set(nodeIds).size !== nodeIds.length || new Set(edgeIds).size !== edgeIds.length) return false;
  if (!top.get(SEEN)) top.set(SEEN, true);
  // edges the base projected (both endpoints present) may be deleted by their absence; dangling ones may not (I8)
  const before = new Set(keysOf(nodes));
  const projected = new Set(canvasEdges(doc, before).map((e) => e.id as string));
  // ---- nodes ----
  const want = new Set(nodeIds);
  for (const id of before) if (!want.has(id)) nodes.delete(id);
  const zs = nodeIds.map((id) => { const m = nodes.get(id); return isLoroMap(m) && typeof m.get("z") === "number" ? (m.get("z") as number) : null; });
  const keep = keepByLis(zs);
  let lo = -Infinity;
  (dn as Obj[]).forEach((n, i) => {
    const id = n.id as string;
    const m = child(nodes, id);
    if (keep.has(i)) lo = zs[i]!;
    else {
      let hi = Infinity; for (let j = i + 1; j < nodeIds.length; j++) if (keep.has(j)) { hi = zs[j]!; break; }
      const z = lo === -Infinity ? (hi === Infinity ? 0 : hi - 1) : hi === Infinity ? lo + 1 : (lo + hi) / 2;
      m.set("z", z); lo = z;
    }
    syncFields(m, n, NODE_SKIP);
    if ("x" in n || "y" in n) setIf(m, "pos", [n.x ?? 0, n.y ?? 0]); else if (m.get("pos") !== undefined) m.delete("pos");
    if ("width" in n || "height" in n) setIf(m, "size", [n.width ?? 0, n.height ?? 0]); else if (m.get("size") !== undefined) m.delete("size");
    if (typeof n.text === "string") { const t = m.get("text"); syncText(t instanceof LoroText ? t : m.setContainer("text", new LoroText()), n.text); }
    else if (m.get("text") !== undefined) m.delete("text");
  });
  // ---- edges ----
  const wantE = new Set(edgeIds);
  for (const id of keysOf(edges)) if (!wantE.has(id) && projected.has(id)) edges.delete(id);
  for (const e of de as Obj[]) syncFields(child(edges, e.id as string), e, EDGE_SKIP);
  // ---- unknown top-level keys: opaque, last writer wins ----
  for (const k of keysOf(top)) if (k.startsWith(F) && !(k.slice(F.length) in data)) top.delete(k);
  for (const [k, v] of Object.entries(data)) if (k !== "nodes" && k !== "edges") setIf(top, F + k, v);
  return true;
}

// ---------------------------------------------------------------- Bases ----------------------------------------------------------------
const BASE_ORDER = ["filters", "formulas", "properties", "summaries", "views"];
function baseModel(doc: LoroDoc) {
  return { top: doc.getMap("bs_top"), formulas: doc.getMap("bs_formulas"), properties: doc.getMap("bs_properties"), summaries: doc.getMap("bs_summaries"), views: doc.getMovableList("bs_views") };
}
const mapFields = (m: LoroMap): Obj => { const o: Obj = {}; for (const k of fieldKeys(m)) o[k] = m.get(F + k) as J; return o; };
function baseObject(doc: LoroDoc): Obj | null {
  const b = baseModel(doc);
  if (!b.top.get(SEEN)) return null;
  const has = (k: string) => b.top.get("\u0000has:" + k) === true;
  const o: Obj = {};
  if (b.top.get(F + "filters") !== undefined) o.filters = b.top.get(F + "filters") as J;
  if (has("formulas")) o.formulas = mapFields(b.formulas);
  if (has("properties")) { const p: Obj = {}; for (const id of keysOf(b.properties)) { const m: unknown = b.properties.get(id); if (isLoroMap(m)) p[id] = mapFields(m); } o.properties = p; }
  if (has("summaries")) o.summaries = mapFields(b.summaries);
  if (has("views")) {
    const vs: J[] = [];
    for (let i = 0; i < b.views.length; i++) { const m: unknown = b.views.get(i); if (isLoroMap(m)) vs.push(ordered(mapFields(m), ["type", "name", "limit", "groupBy", "filters", "order", "sort"])); }
    o.views = vs;
  }
  for (const k of keysOf(b.top).filter((x) => x.startsWith(F) && x !== F + "filters").sort()) o[k.slice(F.length)] = b.top.get(k) as J;
  return ordered(o, BASE_ORDER);
}
/** P0-8 trap 6: the last disk text of the base (any peer's), kept as the template the model is written back into, so
 * comments, key order, quoting and block style survive an edit (a plain YAML.stringify dropped every comment and
 * sorted the keys). One last-writer-wins value: the values still merge per field, only the layout is one side's. */
const SRC = "\u0000src";
/** Patch YAML node `n` toward value `want` in place, keeping every node (and its comments) whose value survives. */
function patchYaml(d: YAML.Document, n: unknown, want: J): unknown {
  if (isObj(want) && YAML.isMap(n)) {
    const seen = new Set<string>();
    for (let i = n.items.length - 1; i >= 0; i--) {
      const p = n.items[i]; const k = String(YAML.isScalar(p.key) ? p.key.value : p.key);
      if (!(k in want) || seen.has(k)) n.items.splice(i, 1);
      else { seen.add(k); p.value = patchYaml(d, p.value, want[k]); }
    }
    for (const [k, v] of Object.entries(want)) if (!seen.has(k)) n.items.push(d.createPair(k, v));
    return n;
  }
  if (Array.isArray(want) && YAML.isSeq(n)) {
    if (n.items.length > want.length) n.items.splice(want.length);
    want.forEach((v, i) => { if (i < n.items.length) n.items[i] = patchYaml(d, n.items[i], v); else n.items.push(d.createNode(v)); });
    return n;
  }
  if (YAML.isScalar(n) && (want === null || typeof want !== "object") && typeof n.value === typeof want) {
    if (!same(n.value, want)) n.value = want;
    return n;
  }
  const fresh = d.createNode(want);
  if (YAML.isNode(n)) { fresh.commentBefore = n.commentBefore; fresh.comment = n.comment; }
  return fresh;
}
function projectBase(doc: LoroDoc): string {
  const o = baseObject(doc);
  if (o === null) return "";
  if (!Object.keys(o).length) return "";
  const src = baseModel(doc).top.get(SRC);
  if (typeof src === "string" && !docMutant.noCst) {
    try {
      const d = YAML.parseDocument(src, { uniqueKeys: true, strict: true, prettyErrors: false });
      if (!d.errors.length && YAML.isMap(d.contents)) {
        d.contents = patchYaml(d, d.contents, o) as typeof d.contents;
        const out = d.toString({ lineWidth: 0 });
        const back = parseBase(out);
        if (back !== null && same(back, o)) return out;
      }
    } catch { /* fall through to the plain form */ }
  }
  return YAML.stringify(o, { lineWidth: 0 });
}
function parseBase(text: string): Obj | null {
  if (textTooDeep(text)) return null;
  try {
    const d = YAML.parseDocument(text, { uniqueKeys: true, strict: true, prettyErrors: false });
    if (d.errors.length) return null;
    const v = d.toJS({ maxAliasCount: 0 }) as unknown;
    if (v === null || v === undefined) return {};
    return isObj(v) && !tooDeep(v) ? v : null;
  } catch { return null; }
}
function ingestBase(doc: LoroDoc, text: string): boolean {
  const b = baseModel(doc);
  const data = parseBase(text);
  if (data === null) return false;
  if (text.trim() === "" && b.top.get(SEEN)) return false;      // a truncated file never clears a base
  if (!b.top.get(SEEN)) b.top.set(SEEN, true);
  if (text.trim() !== "" && b.top.get(SRC) !== text) b.top.set(SRC, text);
  for (const k of ["formulas", "properties", "summaries", "views"]) { const h = "\u0000has:" + k; if ((k in data) !== (b.top.get(h) === true)) b.top.set(h, k in data); }
  const asObj = (v: J | undefined): Obj => (isObj(v) ? v : {});
  syncFields(b.formulas, asObj(data.formulas), new Set());
  syncFields(b.summaries, asObj(data.summaries), new Set());
  const props = asObj(data.properties);
  for (const id of keysOf(b.properties)) if (!(id in props)) b.properties.delete(id);
  for (const [id, cfg] of Object.entries(props)) syncFields(child(b.properties, id), isObj(cfg) ? cfg : { value: cfg }, new Set());
  // views: disk views matched to CRDT views by (name, type), then by position; reorder is a list move
  const dv = (Array.isArray(data.views) ? data.views : []).map((v) => (isObj(v) ? v : {}));
  const cur: Array<{ vid: string; name: J; type: J }> = [];
  for (let i = 0; i < b.views.length; i++) { const m = b.views.get(i) as LoroMap; cur.push({ vid: String(m.get("vid")), name: (m.get(F + "name") ?? null) as J, type: (m.get(F + "type") ?? null) as J }); }
  const match: Array<string | null> = dv.map(() => null); const used = new Set<string>();
  dv.forEach((v, i) => { const c = cur.find((c0) => !used.has(c0.vid) && same(c0.name, v.name ?? null) && same(c0.type, v.type ?? null)); if (c) { match[i] = c.vid; used.add(c.vid); } });
  const free = cur.filter((c) => !used.has(c.vid));
  dv.forEach((_, i) => { if (match[i] === null && free.length) { const c = free.shift()!; match[i] = c.vid; used.add(c.vid); } });
  for (let i = b.views.length - 1; i >= 0; i--) if (!used.has(String((b.views.get(i) as LoroMap).get("vid")))) b.views.delete(i, 1);
  dv.forEach((v, i) => {
    let m: LoroMap;
    const vid = match[i];
    if (vid !== null) {
      let j = -1; for (let k = 0; k < b.views.length; k++) if (String((b.views.get(k) as LoroMap).get("vid")) === vid) { j = k; break; }
      if (j !== i) b.views.move(j, i);
      m = b.views.get(i) as LoroMap;
    } else { m = b.views.insertContainer(i, new LoroMap()); m.set("vid", String(m.id)); }
    syncFields(m, v, new Set());
  });
  // filters: ONE atomic value; unknown top-level keys opaque
  for (const k of keysOf(b.top)) if (k.startsWith(F) && !(k.slice(F.length) in data)) b.top.delete(k);
  for (const [k, v] of Object.entries(data)) if (!["formulas", "properties", "summaries", "views"].includes(k)) setIf(b.top, F + k, v);
  return true;
}

// ---------------------------------------------------------------- shared ----------------------------------------------------------------
export function projectStructured(doc: LoroDoc, path: string): string { return isCanvas(path) ? projectCanvas(doc) : projectBase(doc); }
/** Apply disk text to the model; false = the text does not parse (DRAFT, nothing enters the CRDT). */
export function ingestStructured(doc: LoroDoc, path: string, text: string): boolean {
  if (isCanvas(path)) return ingestCanvas(doc, text);
  return ingestBase(doc, text);
}
/** D8: two texts of one structured file mean the same model (key order and formatting aside). */
export function sameStructured(path: string, a: string, b: string): boolean {
  if (a === b) return true;
  try {
    if (isCanvas(path)) { const ja: unknown = JSON.parse(a), jb: unknown = JSON.parse(b); return !tooDeep(ja) && !tooDeep(jb) && same(ja, jb); }
    const pa = parseBase(a), pb = parseBase(b);
    return pa !== null && pb !== null && same(pa, pb);
  } catch { return false; }
}
