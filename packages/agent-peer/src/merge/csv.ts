// CSV helpers for agent writes (UNIFIED-SPEC 3.1 csv kind, 3.3 formula escape). Rows that the edit does not touch keep
// their exact bytes; only the upserted row is re-serialized.
import { err } from "../errors.js";
import { splitLines } from "./text.js";

const NUMERIC = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
/** 3.3: a cell starting with = + - @ TAB or CR that is not a number gets a leading apostrophe. */
export function escapeFormula(cell: string): string {
  if (cell.length === 0) return cell;
  const c = cell[0];
  if ((c === "=" || c === "+" || c === "-" || c === "@" || c === "\t" || c === "\r") && !NUMERIC.test(cell)) return "'" + cell;
  return cell;
}

/** Split CSV text into records (a quoted field may span lines). Each record keeps its raw text including the newline. */
export function splitRecords(text: string): string[] {
  const out: string[] = []; let st = 0, q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') q = !q;
    else if (c === "\n" && !q) { out.push(text.slice(st, i + 1)); st = i + 1; }
  }
  if (st < text.length) out.push(text.slice(st));
  return out;
}
export function parseRecord(raw: string, sep: string): string[] {
  const s = raw.replace(/\r?\n$/, "");
  const out: string[] = []; let cur = "", q = false, i = 0;
  while (i < s.length) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i += 2; continue; } q = false; i++; continue; } cur += c; i++; continue; }
    if (c === '"' && cur === "") { q = true; i++; continue; }
    if (c === sep) { out.push(cur); cur = ""; i++; continue; }
    cur += c; i++;
  }
  out.push(cur);
  return out;
}
export function serializeField(v: string, sep: string): string {
  return /[",\r\n]/.test(v) || v.includes(sep) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** 3.3 for whole-file and replace writes: records of `next` that are not in `base` (multiset of raw records) get each
 *  cell formula-escaped; every record already in base keeps its exact bytes. */
export function guardCsvText(base: string, next: string, path: string): string {
  const sep = /\.tsv$/i.test(path) ? "\t" : ",";
  const have = new Map<string, number>();
  for (const r of splitRecords(base)) have.set(r, (have.get(r) ?? 0) + 1);
  return splitRecords(next).map((r) => {
    const n = have.get(r) ?? 0;
    if (n > 0) { have.set(r, n - 1); return r; }
    const cells = parseRecord(r, sep);
    const esc = cells.map(escapeFormula);
    if (esc.every((c, i) => c === cells[i])) return r;
    const eol = /\r\n$/.test(r) ? "\r\n" : /\n$/.test(r) ? "\n" : "";
    return esc.map((c) => serializeField(c, sep)).join(sep) + eol;
  }).join("");
}

export function csvUpsert(text: string, path: string, key: string, row: Record<string, string> | string[], allowFormulas: boolean, noGuard = false): string {
  const sep = /\.tsv$/i.test(path) ? "\t" : ",";
  const recs = splitRecords(text);
  if (recs.length === 0) throw err("NOT_FOUND", "CSV has no header row");
  const eol = recs[0].endsWith("\r\n") ? "\r\n" : "\n";
  const cols = parseRecord(recs[0], sep);
  const kc = cols.indexOf(key);
  if (kc < 0) throw err("INVALID_CONTENT", `key column ${key} is not in the header`);
  let cells: string[];
  if (Array.isArray(row)) {
    if (row.length !== cols.length) throw err("INVALID_CONTENT", `row has ${row.length} fields, header has ${cols.length}`);
    cells = row.map(String);
  } else {
    for (const k of Object.keys(row)) if (!cols.includes(k)) throw err("INVALID_CONTENT", `unknown column ${k}`);
    cells = [];
  }
  const guard = (v: string) => (allowFormulas || noGuard ? v : escapeFormula(v));
  const rawKey = Array.isArray(row) ? row[kc] : Object.hasOwn(row, key) ? row[key] : undefined;
  if (typeof rawKey !== "string" || rawKey === "") throw err("INVALID_CONTENT", `row has no value for key column ${key}`);
  const keyVal = guard(rawKey);
  let hit = -1;
  for (let i = 1; i < recs.length; i++) if (parseRecord(recs[i], sep)[kc] === keyVal) { if (hit >= 0) throw err("NOT_UNIQUE", `key ${keyVal} appears twice`); hit = i; }
  if (!Array.isArray(row)) {
    const prev = hit >= 0 ? parseRecord(recs[hit], sep) : cols.map(() => "");
    cells = cols.map((c, j) => (Object.hasOwn(row, c) ? String(row[c]) : prev[j] ?? ""));
  }
  cells = cells.map((v, j) => (j === kc ? keyVal : guard(v)));
  const line = cells.map((v) => serializeField(v, sep)).join(sep) + eol;
  if (hit >= 0) recs[hit] = recs[hit].endsWith("\n") ? line : line.slice(0, -eol.length);
  else {
    const last = recs.length - 1;
    if (!recs[last].endsWith("\n")) recs[last] += eol;
    recs.push(line);
  }
  return recs.join("");
}
export { splitLines };
