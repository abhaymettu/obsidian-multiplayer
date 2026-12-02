// Three-way text merge for the disk-peer rejoin after a trim epoch (SPEC 4.6, 02 1.6): base = last synced text,
// ours = local text, theirs = the relay's state. Both sides diff against base with the ingest diff (algo1.ts);
// non-overlapping splices combine, identical splices count once; any overlap returns null (the caller writes a
// conflict file). Two passes: the ingest diff (equal runs under ABSORB merged into one splice) first, then the raw
// edit script, so a side that already holds the other side's edit ("- [ ] a" -> ours "- [x] a", theirs "- [x] b")
// shares that splice exactly instead of overlapping it. Two whole-line inserts at one line start (concurrent list
// appends) both land, theirs first: the relay's order is the one other devices already show.
import { diffAlgo1, ABSORB } from "./algo1.js";
import type { Splice } from "../ports.js";

const key = (s: Splice) => `${s.pos}:${s.del}:${s.insert}`;
const atLineStart = (base: string, pos: number) => pos === 0 || base[pos - 1] === "\n";
const wholeLines = (base: string, s: Splice) => s.del === 0 && atLineStart(base, s.pos) && s.insert.endsWith("\n");

function combine(base: string, a: Splice[], b: Splice[]): string | null {
  const bk = new Set(b.map(key));
  const aOnly = a.filter((s) => !bk.has(key(s)));
  const after = new Set<Splice>();   // ours inserted after theirs at one line start
  for (const x of aOnly) for (const y of b) {
    const xEnd = x.pos + x.del, yEnd = y.pos + y.del;
    if (x.pos < yEnd && y.pos < xEnd) return null;                       // overlapping ranges
    if (x.pos === y.pos && (x.del === 0 || y.del === 0)) {
      if (wholeLines(base, x) && wholeLines(base, y)) { after.add(x); continue; }
      return null;                                                       // two edits at one point: order unknown
    }
    if ((x.del === 0 && x.pos > y.pos && x.pos < yEnd) || (y.del === 0 && y.pos > x.pos && y.pos < xEnd)) return null;
  }
  // end to start; at one position a delete-free insert of ours goes after theirs, so it is applied first
  const all = [...b, ...aOnly].sort((p, q) => q.pos - p.pos || (after.has(p) ? -1 : 0) - (after.has(q) ? -1 : 0));
  let out = base;
  for (const s of all) out = out.slice(0, s.pos) + s.insert + out.slice(s.pos + s.del);
  return out;
}

export function merge3(base: string, ours: string, theirs: string): string | null {
  if (ours === base) return theirs;
  if (theirs === base || theirs === ours) return ours;
  return combine(base, diffAlgo1(base, ours, ABSORB), diffAlgo1(base, theirs, ABSORB))
    ?? combine(base, diffAlgo1(base, ours, 0), diffAlgo1(base, theirs, 0));
}
