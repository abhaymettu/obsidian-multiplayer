// The five `Edit` forms of UNIFIED-SPEC 1.2, applied to the base text. Both backends call this; the backend then
// merges the result into head (Obre through the CRDT, Native through merge/text.ts).
import { err } from "../errors.js";
import type { Edit } from "../backend/types.js";
import { csvUpsert, guardCsvText } from "./csv.js";
import { recordLine } from "./jsonsafe.js";
import YAML from "yaml";

export type Kind = "md" | "text" | "json" | "yaml" | "csv" | "records" | "canvas" | "base" | "blob";
export function kindOf(path: string): Kind {
  const ext = (/\.([^./]+)$/.exec(path)?.[1] ?? "").toLowerCase();
  if (ext === "md") return "md";
  if (ext === "json") return "json";
  if (ext === "yaml" || ext === "yml") return "yaml";
  if (ext === "csv" || ext === "tsv") return "csv";
  if (ext === "jsonl" || ext === "ndjson" || ext === "log") return "records";
  if (ext === "canvas") return "canvas";
  if (ext === "base") return "base";
  if (["txt", "toml", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "sh", "css", "html", "xml", "sql", "rb", "java", "c", "h", "cpp", "swift", "kt", "lua", "r", "tex", "bib", "ini", "cfg", "conf", ""].includes(ext)) return "text";
  return "blob";
}
const td = new TextDecoder("utf-8", { fatal: true });
export function decodeText(b: Uint8Array): string {
  try { return td.decode(b); } catch { throw err("INVALID_CONTENT", "file is not UTF-8 text"); }
}

function findHeading(lines: string[], heading: string): { start: number; level: number }[] {
  const want = heading.replace(/^#+\s*/, "").trim();
  const wantLevel = /^(#+)\s/.exec(heading)?.[1].length;
  const hits: { start: number; level: number }[] = [];
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fence = !fence;
    if (fence) continue;
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(lines[i].replace(/\r?\n$/, ""));
    if (m && m[2].trim() === want && (wantLevel === undefined || wantLevel === m[1].length)) hits.push({ start: i, level: m[1].length });
  }
  return hits;
}

export interface EditCtx { path: string; allowCsvFormulas: boolean; noCsvFormulaGuard?: boolean }
export function applyEdit(base: string, edit: Edit, ctx: EditCtx): string {
  const out = applyEditRaw(base, edit, ctx);
  if (("full" in edit || "replace" in edit) && kindOf(ctx.path) === "csv" && !ctx.allowCsvFormulas && !ctx.noCsvFormulaGuard) return guardCsvText(base, out, ctx.path);
  return out;
}
function applyEditRaw(base: string, edit: Edit, ctx: EditCtx): string {
  if ("full" in edit) return typeof edit.full === "string" ? edit.full : decodeText(edit.full);
  if ("replace" in edit) {
    let s = base;
    for (const r of edit.replace) {
      if (r.old === "") throw err("NOT_FOUND", "empty old string");
      const first = s.indexOf(r.old);
      if (first < 0) throw err("NOT_FOUND", "old string not found");
      if (r.all) s = s.split(r.old).join(r.new);
      else {
        if (s.indexOf(r.old, first + 1) >= 0) throw err("NOT_UNIQUE", "old string appears more than once; pass all or more context");
        s = s.slice(0, first) + r.new + s.slice(first + r.old.length);
      }
    }
    return s;
  }
  if ("section" in edit) {
    const { heading, op, body = "" } = edit.section;
    const lines = base.match(/[^\n]*\n|[^\n]+/g) ?? [""];
    const hits = findHeading(lines, heading);
    if (hits.length === 0) throw err("NOT_FOUND", `heading not found: ${heading}`);
    if (hits.length > 1) throw err("AMBIGUOUS", `heading appears ${hits.length} times: ${heading}`);
    const { start, level } = hits[0];
    let end = lines.length;
    let fence = false;
    for (let i = start + 1; i < lines.length; i++) {
      if (/^\s*(```|~~~)/.test(lines[i])) fence = !fence;
      if (fence) continue;
      const m = /^(#{1,6})\s/.exec(lines[i]);
      if (m && m[1].length <= level) { end = i; break; }
    }
    const b = body === "" || body.endsWith("\n") ? body : body + "\n";
    const head = lines.slice(0, start + 1), sec = lines.slice(start + 1, end), tail = lines.slice(end);
    if (head.length && !head[head.length - 1].endsWith("\n")) head[head.length - 1] += "\n";
    let next: string[];
    if (op === "replace") next = [b];
    else if (op === "append") { const s = sec.join(""); const sep = s === "" || s.endsWith("\n") ? "" : "\n"; next = [s + sep + b]; }
    else if (op === "prepend") next = [b, ...sec];
    else if (op === "delete") return [...lines.slice(0, start), ...tail].join("");
    else throw err("USAGE", `unknown section op ${op as string}`);
    return [...head, ...next, ...tail].join("");
  }
  if ("appendRecords" in edit) {
    const lines = edit.appendRecords.map(recordLine);   // every record validated before any write
    const sep = base === "" || base.endsWith("\n") ? "" : "\n";
    return base + sep + lines.join("");
  }
  if ("csvUpsert" in edit) return csvUpsert(base, ctx.path, edit.csvUpsert.key, edit.csvUpsert.row, ctx.allowCsvFormulas, ctx.noCsvFormulaGuard);
  throw err("USAGE", "unknown edit form");
}

/** 3.4 validate gate: bytes of `.json`/`.yaml` that fail to parse never land. */
export function validatesAs(kind: Kind, text: string): boolean {
  try {
    if (kind === "json") { if (text.trim() !== "") JSON.parse(text); }
    else if (kind === "yaml") YAML.parse(text);
    return true;
  } catch { return false; }
}
