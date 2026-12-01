// `records` kind (UNIFIED-SPEC 3.1, F 2.5): `.jsonl`, `.ndjson`, `.log`. The doc holds a `lines` LoroList of exact line
// strings and `meta.records {eol, finalNewline}`. A line is never split or merged by a merge (I-REC-1): concurrent
// appends land as contiguous runs, a changed line is a delete plus an insert. Core never parses the lines.
import { LoroList, type LoroDoc } from "loro-crdt";

export const RECORDS_MAX_BYTES = 8 * 1024 * 1024, MAX_LINE_BYTES = 262_144;
export const isRecords = (path: string) => /\.(jsonl|ndjson|log)$/i.test(path);

const enc = new TextEncoder();
/** split into lines; null when over a records cap */
export function splitRecords(text: string): { lines: string[]; eol: "\n" | "\r\n"; finalNewline: boolean } | null {
  if (enc.encode(text).length > RECORDS_MAX_BYTES) return null;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const finalNewline = text.endsWith(eol);
  const body = finalNewline ? text.slice(0, -eol.length) : text;
  const lines = body.length || finalNewline ? body.split(eol) : [];
  for (const l of lines) if (l.length * 3 > MAX_LINE_BYTES && enc.encode(l).length > MAX_LINE_BYTES) return null;
  return { lines, eol, finalNewline };
}

export function projectRecords(doc: LoroDoc): string {
  const m = doc.getMap("meta").get("records") as { eol?: string; finalNewline?: boolean } | undefined;
  const eol = m?.eol === "\r\n" ? "\r\n" : "\n";
  const lines = doc.getList("lines").toArray().map((v) => String(v));
  return lines.join(eol) + (m?.finalNewline && lines.length ? eol : "");
}

/** whole-line diff: common prefix and suffix kept, the middle replaced (an append is a pure insert at the end) */
export function ingestRecords(doc: LoroDoc, text: string): boolean {
  const r = splitRecords(text); if (!r) return false;
  const list: LoroList = doc.getList("lines");
  const cur = list.toArray().map((v) => String(v));
  let p = 0; while (p < cur.length && p < r.lines.length && cur[p] === r.lines[p]) p++;
  let s = 0; while (s < cur.length - p && s < r.lines.length - p && cur[cur.length - 1 - s] === r.lines[r.lines.length - 1 - s]) s++;
  const del = cur.length - p - s;
  if (del) list.delete(p, del);
  for (let i = p; i < r.lines.length - s; i++) list.insert(i, r.lines[i]!);
  const meta = doc.getMap("meta"), m = meta.get("records") as { eol?: string; finalNewline?: boolean } | undefined;
  if (m?.eol !== r.eol || m?.finalNewline !== r.finalNewline) meta.set("records", { eol: r.eol, finalNewline: r.finalNewline });
  return true;
}
