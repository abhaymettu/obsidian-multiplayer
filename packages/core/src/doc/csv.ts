// CSV kind (UNIFIED-SPEC 3.1 `csv`, invariants I-CSV-1..4 in 3.2). Flat roots:
//   cols    LoroMovableList<colId>                     column order
//   order   LoroMovableList<rowId>                     row order (deleted rows stay, filtered at projection)
//   cells   LoroMap  `rowId U+001F colId` -> raw field text exactly as written (quotes kept); rowId "h" is the header
//   rowmeta LoroMap  `rowId` -> touch token (set on insert and every edit); `rowId U+001F del` -> the token a delete saw
//   meta    LoroMap  "csv" -> JSON {delim, eol, final, key?}
// Keyed mode (01 3.2): `key` is set at first ingest iff every first-column value is non-empty and unique; rowId is then
// "k:" + the unquoted key, so two writers adding one key converge to one row with cell-level LWW. A later raw write that
// repeats a key keeps the line as `k:<value> U+001F <n>` (n = occurrence, from 2) and counts CSV_DUP_KEY (csvDupKeys).
// A row is deleted iff its del token equals its current touch token, so an edit concurrent with a delete wins (edit
// beats delete). Different cells always land; one cell is one LWW value on every peer. Fields are stored and projected
// byte-exact, so every projected field is a value some writer wrote (I-CSV-3) and core never parses formulas (3.3).
import type { LoroDoc, LoroMap } from "loro-crdt";
import { vvAt, vvOf } from "./vv.js";

export const CSV_MAX_BYTES = 2 * 1024 * 1024, CSV_MAX_CELLS = 200_000, MAX_COLS = 512;
export const isCsv = (path: string) => /\.(csv|tsv)$/i.test(path);
const US = "\u001f", HDR = "h";
interface CsvMeta { delim: string; eol: string; final: boolean; key?: true }

/** RFC 4180 reader returning raw field text; null on an unclosed quote. */
export function readRaw(t: string, delim: string): string[][] | null {
  const rows: string[][] = []; let row: string[] = []; let start = 0, q = false;
  const n = t.length;
  for (let i = 0; i <= n; i++) {
    const c = i < n ? t[i] : undefined;
    if (q) { if (c === undefined) return null; if (c === '"') { if (t[i + 1] === '"') i++; else q = false; } continue; }
    if (c === '"' && i === start) { q = true; continue; }
    if (c === delim) { row.push(t.slice(start, i)); start = i + 1; continue; }
    if (c === "\n" || c === "\r" || c === undefined) {
      row.push(t.slice(start, i)); rows.push(row); row = [];
      if (c === "\r" && t[i + 1] === "\n") i++;
      start = i + 1;
    }
  }
  return rows;
}

const roots = (doc: LoroDoc) => ({ cols: doc.getMovableList("cols"), order: doc.getMovableList("order"), cells: doc.getMap("cells"), rowmeta: doc.getMap("rowmeta"), meta: doc.getMap("meta") });
const seqs = new WeakMap<LoroDoc, number>();
function idGen(doc: LoroDoc) {
  const vv = vvOf(doc).get(doc.peerIdStr) ?? 0;
  let s = seqs.get(doc) ?? 0;
  return (p: string) => { s++; seqs.set(doc, s); return `${p}${doc.peerIdStr}.${vv}.${s}`; };
}
const dupKeys = new WeakMap<LoroDoc, number>();
/** Keys repeated by the last ingest on this doc (keyed mode); the caller raises CSV_DUP_KEY when > 0. */
export const csvDupKeys = (doc: LoroDoc) => dupKeys.get(doc) ?? 0;
const unquote = (f: string) => (f.length >= 2 && f.startsWith('"') && f.endsWith('"') ? f.slice(1, -1).replace(/""/g, '"') : f);
const uniq = (ids: string[]) => { const seen = new Set<string>(); return ids.filter((id) => (seen.has(id) ? false : (seen.add(id), true))); };
const live = (rowmeta: LoroMap, id: string) => { const d = rowmeta.get(id + US + "del"); return d === undefined || d !== rowmeta.get(id); };

function metaOf(doc: LoroDoc): CsvMeta | null { const m = roots(doc).meta.get("csv"); try { return typeof m === "string" ? (JSON.parse(m) as CsvMeta) : null; } catch { return null; } }

export function projectCsv(doc: LoroDoc): string {
  const { cols, order, cells, rowmeta } = roots(doc);
  const meta = metaOf(doc) ?? { delim: ",", eol: "\n", final: true };
  const cs = cols.toArray() as string[];
  const lines: string[] = [];
  const line = (rid: string) => cs.map((c) => String(cells.get(rid + US + c) ?? "")).join(meta.delim);
  if (cs.length) lines.push(line(HDR));
  for (const rid of uniq(order.toArray() as string[])) if (live(rowmeta, rid)) lines.push(line(rid));
  if (!lines.length) return "";
  return lines.join(meta.eol) + (meta.final ? meta.eol : "");
}

/** Apply disk text: "ok", "draft" (does not parse: nothing enters the CRDT), or "text" (over a cap or ragged on a doc
 * with no rows yet: the caller makes it a text doc for life). */
export function ingestCsv(doc: LoroDoc, text: string, delim0?: string): "ok" | "draft" | "text" {
  const { cols, order, cells, rowmeta, meta } = roots(doc);
  const prev = metaOf(doc);
  const delim = delim0 ?? prev?.delim ?? ",";
  const empty = order.length === 0 && cols.length === 0;
  const refuse = () => (empty ? "text" : "draft");
  if (text.length > CSV_MAX_BYTES) return refuse();
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const final = text.endsWith("\n");
  const body = final ? text.slice(0, text.length - (text.endsWith("\r\n") ? 2 : 1)) : text;
  const rows = body === "" && final ? [[""]] : body === "" ? [] : readRaw(body, delim);
  if (rows === null) return "draft";
  const width = rows[0]?.length ?? 0;
  if (width > MAX_COLS || rows.length * width > CSV_MAX_CELLS || rows.some((r) => r.length !== width)) return refuse();
  const firstCol = rows.slice(1).map((r) => unquote(r[0] ?? ""));
  const key = prev ? prev.key === true : empty && firstCol.length > 0 && firstCol.every((k) => k !== "") && new Set(firstCol).size === firstCol.length;
  const m: CsvMeta = key ? { delim, eol, final, key: true } : { delim, eol, final };
  if (!prev || prev.delim !== m.delim || prev.eol !== m.eol || prev.final !== m.final || prev.key !== m.key) meta.set("csv", JSON.stringify(m));
  dupKeys.set(doc, 0);
  const gen = idGen(doc);
  const token = gen("t");
  // ---- header: match names to existing column ids in order, new names get new ids ----
  const header = rows[0] ?? [];
  const curCols = cols.toArray() as string[];
  const used = new Set<string>();
  const want = header.map((name) => { const c = curCols.find((id) => !used.has(id) && String(cells.get(HDR + US + id) ?? "") === name); if (c) used.add(c); return c ?? null; });
  for (let i = curCols.length - 1; i >= 0; i--) if (!used.has(curCols[i]!)) cols.delete(i, 1);
  want.forEach((id, i) => {
    if (id === null) { const nid = gen("c"); cols.insert(i, nid); cells.set(HDR + US + nid, header[i]!); want[i] = nid; return; }
    const arr = cols.toArray() as string[]; const j = arr.indexOf(id);
    if (j !== i) cols.move(j, i);
  });
  const colIds = want as string[];
  if (key) { ingestKeyed(doc, rows.slice(1), colIds, token); return "ok"; }
  // ---- rows: prefix/suffix trim, monotone content match in the middle, then edits pair within gaps ----
  const cur = (order.toArray() as string[]).filter((rid) => live(rowmeta, rid));
  const ser = (rid: string) => colIds.map((c) => String(cells.get(rid + US + c) ?? "")).join(US);
  const oldS = cur.map(ser), next = rows.slice(1), newS = next.map((r) => r.join(US));
  let p = 0; while (p < oldS.length && p < newS.length && oldS[p] === newS[p]) p++;
  let s = 0; while (s < oldS.length - p && s < newS.length - p && oldS[oldS.length - 1 - s] === newS[newS.length - 1 - s]) s++;
  const match = new Array<number>(newS.length).fill(-1);     // new index -> old index
  for (let i = 0; i < p; i++) match[i] = i;
  for (let i = 0; i < s; i++) match[newS.length - 1 - i] = oldS.length - 1 - i;
  const pos = new Map<string, number[]>();
  for (let i = p; i < oldS.length - s; i++) { const a = pos.get(oldS[i]!); if (a) a.push(i); else pos.set(oldS[i]!, [i]); }
  let last = p - 1;
  for (let j = p; j < newS.length - s; j++) {
    const a = pos.get(newS[j]!); if (!a) continue;
    while (a.length && a[0]! <= last) a.shift();
    if (a.length) { match[j] = a.shift()!; last = match[j]!; }
  }
  // gaps: runs of unmatched new rows between matched anchors; unmatched old rows in the same gap become edits, then deletes
  const setRow = (rid: string, fields: string[]) => {
    fields.forEach((f, i) => { const k = rid + US + colIds[i]!; const was = cells.get(k); if (f === "" ? was !== undefined : was !== f) { if (f === "") cells.delete(k); else cells.set(k, f); } });
    rowmeta.set(rid, token);
  };
  type Gap = { afterOld: number; news: number[]; olds: number[] };
  const gaps: Gap[] = [];
  let prevOld = -1, curGap: Gap = { afterOld: -1, news: [], olds: [] };
  const close = (nextOld: number) => { for (let i = prevOld + 1; i < nextOld; i++) curGap.olds.push(i); if (curGap.news.length || curGap.olds.length) gaps.push(curGap); };
  for (let j = 0; j < newS.length; j++) {
    if (match[j]! < 0) { curGap.news.push(j); continue; }
    close(match[j]!); prevOld = match[j]!; curGap = { afterOld: prevOld, news: [], olds: [] };
  }
  close(oldS.length);
  const orderIdx = () => { const mp = new Map<string, number>(); (order.toArray() as string[]).forEach((rid, i) => mp.set(rid, i)); return mp; };
  // edits and deletes first (no index shifts), then inserts gap by gap from the end
  const inserts: Array<{ after: string | null; rows: number[] }> = [];
  for (const g of gaps) {
    const k = Math.min(g.news.length, g.olds.length);
    for (let i = 0; i < k; i++) setRow(cur[g.olds[i]!]!, next[g.news[i]!]!);
    for (let i = k; i < g.olds.length; i++) { const rid = cur[g.olds[i]!]!; if (rowmeta.get(rid) === undefined) rowmeta.set(rid, token); rowmeta.set(rid + US + "del", rowmeta.get(rid)!); }
    if (g.news.length > k) {
      const anchor = k > 0 ? cur[g.olds[k - 1]!]! : g.afterOld >= 0 ? cur[g.afterOld]! : null;
      inserts.push({ after: anchor, rows: g.news.slice(k) });
    }
  }
  if (inserts.length) {
    const idx = orderIdx();
    inserts.sort((a, b) => (b.after === null ? -1 : idx.get(b.after)!) - (a.after === null ? -1 : idx.get(a.after)!));
    for (const ins of inserts) {
      const at = ins.after === null ? 0 : idx.get(ins.after)! + 1;
      for (let i = ins.rows.length - 1; i >= 0; i--) { const rid = gen("r"); order.insert(at, rid); setRow(rid, next[ins.rows[i]!]!); }
    }
  }
  return "ok";
}

/** Keyed-mode rows: ids from the key, cells set where they differ, absent keys deleted (edit beats delete through touch
 *  tokens), order fixed by moving only out-of-order rows and inserting new ids after their predecessor. */
function ingestKeyed(doc: LoroDoc, next: string[][], colIds: string[], token: string): void {
  const { order, cells, rowmeta } = roots(doc);
  const seen = new Map<string, number>(); let dups = 0;
  const ids = next.map((r) => {
    const k = "k:" + unquote(r[0] ?? ""); const n = (seen.get(k) ?? 0) + 1; seen.set(k, n);
    if (n === 1) return k;
    dups++; return k + US + n;
  });
  dupKeys.set(doc, dups);
  const want = new Set(ids);
  const ser = (rid: string) => colIds.map((c) => String(cells.get(rid + US + c) ?? "")).join(US);
  const cur = uniq(order.toArray() as string[]).filter((rid) => live(rowmeta, rid));
  const curSet = new Set(cur);
  for (const rid of cur) if (!want.has(rid)) { if (rowmeta.get(rid) === undefined) rowmeta.set(rid, token); rowmeta.set(rid + US + "del", rowmeta.get(rid)!); }
  ids.forEach((rid, j) => {
    const fields = next[j]!;
    if (curSet.has(rid) && ser(rid) === fields.join(US)) return;
    fields.forEach((f, i) => { const k = rid + US + colIds[i]!; const was = cells.get(k); if (f === "" ? was !== undefined : was !== f) { if (f === "") cells.delete(k); else cells.set(k, f); } });
    rowmeta.set(rid, token);
  });
  const firstIdx = () => { const mp = new Map<string, number>(); (order.toArray() as string[]).forEach((rid, i) => { if (!mp.has(rid)) mp.set(rid, i); }); return mp; };
  let idx = firstIdx(), last = -1;
  for (const rid of ids) {
    const at = idx.get(rid); if (at === undefined) continue;
    if (at > last) { last = at; continue; }
    order.move(at, last); idx = firstIdx(); last = idx.get(rid)!;
  }
  // new ids: runs after their nearest existing predecessor, inserted from the end so earlier indices stay valid
  const runs: Array<{ after: string | null; ids: string[] }> = [];
  let prevId: string | null = null;
  for (const rid of ids) {
    if (idx.has(rid)) { prevId = rid; continue; }
    const r = runs[runs.length - 1];
    if (r && r.after === prevId) r.ids.push(rid); else runs.push({ after: prevId, ids: [rid] });
  }
  runs.sort((a, b) => (b.after === null ? -1 : idx.get(b.after)!) - (a.after === null ? -1 : idx.get(a.after)!));
  for (const r of runs) {
    const at = r.after === null ? 0 : idx.get(r.after)! + 1;
    for (let i = r.ids.length - 1; i >= 0; i--) order.insert(at, r.ids[i]!);
  }
}
