// Prototype-safe JSON for `.jsonl` records written through agent-peer (UNIFIED-SPEC 3.4, AINV-07).
import { err } from "../errors.js";

const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_LINE_BYTES = 262144;
const te = new TextEncoder();

export function safeParse(text: string): unknown {
  let v: unknown;
  try { v = JSON.parse(text, function (k, val: unknown) { if (BAD_KEYS.has(k)) throw new Error(`refused key ${k}`); return val; }); }
  catch (e) { throw err("INVALID_CONTENT", `not one JSON value: ${(e as Error).message}`); }
  return v;
}
/** Validate one record and serialize it on one line with its trailing newline. A torn or multi-value line is refused. */
export function recordLine(raw: string): string {
  const v = safeParse(raw);
  const line = JSON.stringify(v) + "\n";
  if (te.encode(line).length > MAX_LINE_BYTES) throw err("INVALID_CONTENT", "record over 262144 bytes");
  return line;
}
