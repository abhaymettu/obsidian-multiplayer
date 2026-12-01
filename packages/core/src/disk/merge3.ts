// Three-way text merge for the disk-peer rejoin after a trim epoch (SPEC 4.6, 02 1.6): base = last synced text,
// ours = local text, theirs = the relay's state. Both sides diff against base with ALGO = 1; non-overlapping
// splices combine, identical splices count once; any overlap returns null (the caller writes a conflict file).
import { diffAlgo1 } from "./algo1.js";
import type { Splice } from "../ports.js";

export function merge3(base: string, ours: string, theirs: string): string | null {
  if (ours === base) return theirs;
  if (theirs === base || theirs === ours) return ours;
  const a = diffAlgo1(base, ours), b = diffAlgo1(base, theirs);
  const key = (s: Splice) => `${s.pos}:${s.del}:${s.insert}`;
  const bk = new Set(b.map(key));
  const aOnly = a.filter((s) => !bk.has(key(s)));
  for (const x of aOnly) for (const y of b) {
    const xEnd = x.pos + x.del, yEnd = y.pos + y.del;
    if (x.pos < yEnd && y.pos < xEnd) return null;                       // overlapping ranges
    if (x.pos === y.pos && (x.del === 0 || y.del === 0)) return null;    // two edits at one point: order unknown
    if ((x.del === 0 && x.pos > y.pos && x.pos < yEnd) || (y.del === 0 && y.pos > x.pos && y.pos < xEnd)) return null;
  }
  const all = [...b, ...aOnly].sort((p, q) => q.pos - p.pos);
  let out = base;
  for (const s of all) out = out.slice(0, s.pos) + s.insert + out.slice(s.pos + s.del);
  return out;
}
