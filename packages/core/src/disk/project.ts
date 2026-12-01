// Projection and ingest of one file document (SPEC 6.3, 6.4, 7.1 to 7.3). project(ingest(base, D)) = D (02 2.5).
import type { LoroDoc } from "loro-crdt";
import { diffAlgo1, ALGO } from "./algo1.js";
import { ingestFm, parseFm, projectFm, splitFm, type FmParsed } from "../doc/fm.js";
import { docMutant, ingestStructured, isStructured, projectStructured } from "../doc/structured.js";
import { ingestCsv, isCsv, projectCsv } from "../doc/csv.js";
import { ingestRecords, isRecords, projectRecords, splitRecords } from "../doc/records.js";
import YAML from "yaml";
import type { Splice } from "../ports.js";
export { ALGO };

/** G0 (UNIFIED-SPEC 2.4, 3): kinds this build projects and the highest `meta.schema` it reads */
export const KINDS = new Set(["md", "text", "canvas", "base", "csv", "records"]), SCHEMA_MAX = 1;
/** kind chosen from the path extension at creation (3.1) */
export function kindFor(path: string): string {
  if (/\.md$/i.test(path)) return "md";
  if (/\.canvas$/i.test(path)) return "canvas";
  if (/\.base$/i.test(path)) return "base";
  if (isCsv(path)) return "csv";
  if (isRecords(path)) return "records";
  return "text";
}
/** G0: a doc written by a newer app (schema above ours, or a kind we do not know) is opaque: no project, no ingest */
export function opaqueReason(doc: LoroDoc): string | null {
  const meta = doc.getMap("meta"), sc = meta.get("schema"), k = meta.get("kind");
  if (typeof sc === "number" && sc > SCHEMA_MAX) return `doc schema ${sc} is newer than this app (${SCHEMA_MAX})`;
  if (k !== undefined && !KINDS.has(String(k))) return `doc kind ${JSON.stringify(k)} is unknown to this app`;
  return null;
}
/** 3.4: `.json`, `.yaml`, `.yml` bytes that fail to parse are DRAFT (whitespace-only counts as valid: a new empty file) */
export function parsesAs(path: string, text: string): boolean {
  if (!/\.(json|ya?ml)$/i.test(path) || !text.trim()) return true;
  try { if (/\.json$/i.test(path)) JSON.parse(text.replace(/^\uFEFF/, "")); else YAML.parse(text.replace(/^\uFEFF/, "")); return true; } catch { return false; }
}

const dec = new TextDecoder("utf-8", { fatal: true });
export function utf8Strict(b: Uint8Array): string | null { try { return dec.decode(b); } catch { return null; } }

/** Projection text of a file doc (frontmatter + body for Markdown; canonical model emit for .canvas / .base). */
export function projectText(doc: LoroDoc, path: string): string {
  const bom = doc.getMap("meta").get("bom") === true ? "\uFEFF" : "";   // D-4: restored on projection
  if (isStructured(path)) return bom + projectStructured(doc, path);
  const k = doc.getMap("meta").get("kind");
  if (k === "records" || (k === undefined && isRecords(path))) return bom + projectRecords(doc);
  if (isCsv(path) && k !== "text") return bom + projectCsv(doc);
  return bom + projectFm(doc) + doc.getText("body").toString();
}

/** For a doc whose projection is `prefix + body text` (Markdown and plain text: BOM + frontmatter, then the body),
 *  that prefix; `null` for the kinds projected from a model (canvas, base, csv, records). An editor bound to the doc
 *  shows the whole projection (R6): the body offsets are the editor's minus the prefix length. */
export function bodyPrefix(doc: LoroDoc, path: string): string | null {
  if (isStructured(path)) return null;
  const k = doc.getMap("meta").get("kind");
  if (k === "records" || (k === undefined && isRecords(path))) return null;
  if (isCsv(path) && k !== "text") return null;
  return (doc.getMap("meta").get("bom") === true ? "\uFEFF" : "") + projectFm(doc);
}

/** 3.1 md caps (AINV-07, I-FM-1): past either the frontmatter block is one opaque LWW register in `fm` */
export const MAX_FM_BYTES = 65536, MAX_FM_LIST_ITEMS = 1024;
const isMd = (path: string) => /\.md$/i.test(path);

export type IngestResult = { ok: true; draft: false } | { ok: true; draft: true };

/** Apply `text` onto `doc` (a fork at the chosen base): text diff ALGO = 1 for the body, entry diff for frontmatter. */
export function ingestText(doc: LoroDoc, path: string, text: string, dropHunks?: (s: Splice) => boolean): IngestResult {
  // D-4: a leading BOM is stripped and recorded, so a BOM-only change is one meta flip, not a text edit
  if (!parsesAs(path, text)) return { ok: true, draft: true };        // 3.4: nothing is written, nothing syncs
  const meta = doc.getMap("meta");
  // G0: the first content commit names the doc's kind and schema; a doc keeps its kind for life
  if (meta.get("kind") === undefined) { meta.set("kind", kindFor(path)); meta.set("schema", 1); }
  if (text.startsWith("\uFEFF")) { text = text.slice(1); if (meta.get("bom") !== true) meta.set("bom", true); }
  else if (meta.get("bom") !== undefined) meta.delete("bom");
  if (isStructured(path)) return ingestStructured(doc, path, text) ? { ok: true, draft: false } : { ok: true, draft: true };
  if (isCsv(path) && meta.get("kind") === "csv") {
    const r = ingestCsv(doc, text, /\.tsv$/i.test(path) ? "\t" : ",");
    if (r === "draft") return { ok: true, draft: true };
    if (r === "ok") return { ok: true, draft: false };
    // over a CSV cap on a doc that holds no rows yet: `records` under 8 MiB, else `text`, for life (3.1)
    meta.set("kind", splitRecords(text) ? "records" : "text");
  }
  if (meta.get("kind") === "records") {
    if (ingestRecords(doc, text)) return { ok: true, draft: false };
    if (doc.getList("lines").length) return { ok: true, draft: true };
    meta.set("kind", "text");   // over a records cap with no lines yet: text for life
  }
  // D-2: frontmatter is split only for .md
  const { fm, body } = isMd(path) ? splitFm(text) : { fm: null, body: text };
  let parsed: FmParsed | "invalid" | null = null;
  // over a cap the block is one opaque register (no parse, no list LCS): ALGO = 1 on a 64 KiB+ block would cost O(D_MAX^2)
  const opaque = (f: { open: string; block: string; close: string }): FmParsed => ({ open: f.open, close: f.close, entries: [], trail: "", opaque: f.block });
  if (fm && fm.block.length > MAX_FM_BYTES && !docMutant.dense2dLcs) parsed = opaque(fm);
  else if (fm) parsed = parseFm(fm.open, fm.block, fm.close);
  if (fm && parsed && parsed !== "invalid" && !docMutant.dense2dLcs && parsed.entries.some((e) => (e.items?.length ?? 0) > MAX_FM_LIST_ITEMS)) parsed = opaque(fm);
  const t = doc.getText("body");
  for (const sp of diffAlgo1(t.toString(), body)) {
    if (dropHunks?.(sp)) continue;
    if (sp.del) t.delete(sp.pos, sp.del);
    if (sp.insert) t.insert(sp.pos, sp.insert);
  }
  if (parsed === "invalid") return { ok: true, draft: true };
  ingestFm(doc, parsed);
  return { ok: true, draft: false };
}
