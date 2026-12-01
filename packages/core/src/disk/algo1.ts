// Diff ALGO = 1 (SPEC 6.4): line histogram anchors, then Myers on Unicode scalar values per hunk (D_MAX = 4096),
// ties to the earliest position, equal runs shorter than 3 scalars absorbed, no wall-clock timeouts.
// Output: splices in UTF-16 offsets of `base`, sorted end to start (apply in that order in one commit).
import type { Splice } from "../ports.js";

export const ALGO = 1, D_MAX = 4096, ABSORB = 3;

interface Edit { a0: number; a1: number; b0: number; b1: number }   // scalar index ranges: replace a[a0,a1) with b[b0,b1)

function lines(s: string[]): Array<[number, number]> {
  const out: Array<[number, number]> = []; let st = 0;
  for (let i = 0; i < s.length; i++) if (s[i] === "\n") { out.push([st, i + 1]); st = i + 1; }
  if (st < s.length) out.push([st, s.length]);
  return out;
}
/** Anchors: lines unique in both sides, kept in an increasing order (longest increasing subsequence on b index). */
function anchors(a: string[], b: string[]): Array<[number, number, number, number]> {
  const la = lines(a), lb = lines(b);
  const key = (s: string[], r: [number, number]) => s.slice(r[0], r[1]).join("");
  const ca = new Map<string, number[]>(), cb = new Map<string, number[]>();
  la.forEach((r, i) => { const k = key(a, r); (ca.get(k) ?? ca.set(k, []).get(k)!).push(i); });
  lb.forEach((r, i) => { const k = key(b, r); (cb.get(k) ?? cb.set(k, []).get(k)!).push(i); });
  const pairs: Array<[number, number]> = [];
  for (const [k, ia] of ca) { const ib = cb.get(k); if (ia.length === 1 && ib?.length === 1) pairs.push([ia[0], ib[0]]); }
  pairs.sort((x, y) => x[0] - y[0]);
  // LIS on b index, ties broken toward earliest a (stable patience)
  const tails: number[] = [], prev: number[] = new Array(pairs.length).fill(-1);
  for (let i = 0; i < pairs.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (pairs[tails[m]][1] < pairs[i][1]) lo = m + 1; else hi = m; }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const seq: number[] = []; for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) seq.push(i);
  return seq.reverse().map((i) => { const [x, y] = pairs[i]; return [la[x][0], la[x][1], lb[y][0], lb[y][1]]; });
}
/** Myers O(ND) on scalar arrays; returns edits or null if D exceeds D_MAX. Prefers deletions first on ties. */
function myers(a: string[], a0: number, a1: number, b: string[], b0: number, b1: number): Edit[] | null {
  // a one-sided hunk has exactly one edit script (and the D_MAX fallback is the same edit): skip the O(D^2) walk
  if (a0 === a1 || b0 === b1) return [{ a0, a1, b0, b1 }];
  const n = a1 - a0, m = b1 - b0, max = Math.min(n + m, D_MAX);
  const off = max + 1, v = new Int32Array(2 * max + 3), trace: Int32Array[] = [];
  v[off + 1] = 0;
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, off, d, n, m, a0, b0);
    }
  }
  return null;
}
function backtrack(trace: Int32Array[], off: number, d: number, n: number, m: number, a0: number, b0: number): Edit[] {
  const ops: Array<"d" | "i" | "e"> = [];
  let x = n, y = m;
  for (let dd = d; dd > 0; dd--) {
    const v = trace[dd], k = x - y;
    const down = k === -dd || (k !== dd && v[off + k - 1] < v[off + k + 1]);
    const pk = down ? k + 1 : k - 1, px = v[off + pk], py = px - pk;
    while (x > px + (down ? 0 : 1) && y > py + (down ? 1 : 0)) { ops.push("e"); x--; y--; }
    if (down) { ops.push("i"); y--; } else { ops.push("d"); x--; }
  }
  while (x > 0 && y > 0) { ops.push("e"); x--; y--; }
  ops.reverse();
  const edits: Edit[] = []; let ia = a0, ib = b0;
  for (const op of ops) {
    if (op === "e") { ia++; ib++; continue; }
    const last = edits[edits.length - 1];
    const cur = last && last.a1 === ia && last.b1 === ib ? last : (edits.push({ a0: ia, a1: ia, b0: ib, b1: ib }), edits[edits.length - 1]);
    if (op === "d") { ia++; cur.a1 = ia; } else { ib++; cur.b1 = ib; }
  }
  return edits;
}
/** Slide pure inserts and pure deletes to the earliest equivalent position. */
function slideLeft(e: Edit, a: string[], b: string[], floorA: number) {
  if (e.a0 === e.a1) { while (e.a0 > floorA && e.b1 > e.b0 && a[e.a0 - 1] === b[e.b1 - 1]) { e.a0--; e.a1--; e.b0--; e.b1--; } }
  else if (e.b0 === e.b1) { while (e.a0 > floorA && a[e.a0 - 1] === a[e.a1 - 1]) { e.a0--; e.a1--; e.b0--; e.b1--; } }
}

export function diffAlgo1(base: string, disk: string): Splice[] {
  const a = Array.from(base), b = Array.from(disk);
  // common prefix and suffix first
  let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let sa = a.length, sb = b.length; while (sa > p && sb > p && a[sa - 1] === b[sb - 1]) { sa--; sb--; }
  const hunks: Array<[number, number, number, number]> = [];
  let ca = p, cb = p;
  for (const [x0, x1, y0, y1] of anchors(a.slice(0, sa), b.slice(0, sb))) {
    if (x0 < ca || y0 < cb) continue;
    hunks.push([ca, x0, cb, y0]); ca = x1; cb = y1;
  }
  hunks.push([ca, sa, cb, sb]);
  let edits: Edit[] = [];
  for (const [x0, x1, y0, y1] of hunks) {
    if (x0 === x1 && y0 === y1) continue;
    const e = myers(a, x0, x1, b, y0, y1) ?? [{ a0: x0, a1: x1, b0: y0, b1: y1 }];
    edits.push(...e);
  }
  // absorb equal runs shorter than ABSORB scalars between edits
  edits.sort((x, y) => x.a0 - y.a0);
  { let floor = 0; for (const ed of edits) { slideLeft(ed, a, b, floor); floor = ed.a1; } }
  const merged: Edit[] = [];
  for (const e of edits) {
    const last = merged[merged.length - 1];
    if (last && e.a0 - last.a1 < ABSORB && e.a0 - last.a1 === e.b0 - last.b1) { last.a1 = e.a1; last.b1 = e.b1; }
    else merged.push({ ...e });
  }
  edits = merged;
  // scalar -> UTF-16 offsets of base
  const u16 = new Int32Array(a.length + 1); for (let i = 0; i < a.length; i++) u16[i + 1] = u16[i] + a[i].length;
  return edits.map((e) => ({ pos: u16[e.a0], del: u16[e.a1] - u16[e.a0], insert: b.slice(e.b0, e.b1).join("") })).sort((x, y) => y.pos - x.pos);
}
export function applySplices(base: string, splices: Splice[]): string {
  let s = base; for (const sp of [...splices].sort((x, y) => y.pos - x.pos)) s = s.slice(0, sp.pos) + sp.insert + s.slice(sp.pos + sp.del); return s;
}
