// Redundant-ingest repair and mapped re-delete (SPEC 6.6, 02 2.9, KA13).
// repair(B1, F_s): fork at V = frontiers(B1) joined with F_s under the repair peer, revertTo(F_s), commit with the
// restored spans [(orig_peer, orig_counter_start, len, copy_peer, copy_counter_start)].
// Mapped re-delete: a delete (by anyone but B1 and R) that covers original ids inside a restored span yields one
// derived delete of the mapped copy ids under the redelete peer, forked at frontiers(R) joined with frontiers(D),
// so every device derives the same batch.
import type { LoroDoc } from "loro-crdt";
import * as C from "../crypto/index.js";
import { scratchDoc, scratchScope } from "../doc/scratch.js";
import { vvAt, vvOf } from "../doc/vv.js";

export type Fr = Array<[bigint, number]>;
export const toLoroFr = (f: Fr) => f.map(([p, c]) => ({ peer: String(p) as `${number}`, counter: c }));
export const fromLoroFr = (f: Array<{ peer: string; counter: number }>): Fr => f.map((x) => [BigInt(x.peer), x.counter] as [bigint, number]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));

export interface DiskBatch { peer: bigint; start: number; len: number; base: Fr; result: string; fr: Fr }
export interface RepairRec { peer: bigint; start: number; len: number; of: Fr; to: Fr; spans: Array<[string, number, number, string, number]>; fr: Fr }

interface ChangeLike { peer: string; counter: number; length: number; message?: string }
function changes(doc: LoroDoc): ChangeLike[] {
  const out: ChangeLike[] = [];
  for (const [peer, list] of doc.getAllChanges() as Map<string, Array<{ counter: number; length: number; message?: string }>>) for (const c of list) out.push({ peer, counter: c.counter, length: c.length, message: c.message });
  return out;
}
const parseMsg = (m?: string): Record<string, unknown> | null => { if (!m || m[0] !== "{") return null; try { return JSON.parse(m) as Record<string, unknown>; } catch { return null; } };
const frFromJson = (x: unknown): Fr => (Array.isArray(x) ? (x as Array<[string, number]>).map(([p, c]) => [BigInt(p), c] as [bigint, number]) : []);
export const frToJson = (f: Fr) => f.map(([p, c]) => [String(p), c]);

export function diskBatches(doc: LoroDoc): DiskBatch[] {
  const out: DiskBatch[] = [];
  for (const c of changes(doc)) { const m = parseMsg(c.message); if (m?.kind === "disk") out.push({ peer: BigInt(c.peer), start: c.counter, len: c.length, base: frFromJson(m.base), result: String(m.result), fr: [[BigInt(c.peer), c.counter + c.length - 1]] }); }
  return out;
}
export function repairs(doc: LoroDoc): RepairRec[] {
  const out: RepairRec[] = [];
  for (const c of changes(doc)) { const m = parseMsg(c.message); if (m?.kind === "repair") out.push({ peer: BigInt(c.peer), start: c.counter, len: c.length, of: frFromJson(m.of), to: frFromJson(m.to), spans: (m.spans as RepairRec["spans"]) ?? [], fr: [[BigInt(c.peer), c.counter + c.length - 1]] }); }
  return out;
}

/** Version vector containment: every frontier id of `f` is inside `doc`'s version `vv` (or the oplog when omitted). */
export function contains(doc: LoroDoc, f: Fr, within?: Fr): boolean {
  const vv = within ? vvAt(doc, toLoroFr(within)) : vvOf(doc);
  return f.every(([p, c]) => (vv.get(String(p)) ?? 0) > c);
}
export function join(doc: LoroDoc, a: Fr, b: Fr): Fr {
  const va = doc.frontiersToVV(toLoroFr(a)), vb = doc.frontiersToVV(toLoroFr(b));
  const m = new Map<string, number>(va.toJSON() as Map<string, number>);
  for (const [p, c] of vb.toJSON() as Map<string, number>) m.set(p, Math.max(m.get(p) ?? 0, c));
  const vv = (doc.oplogVersion().constructor as unknown as { parseJSON(m: Map<string, number>): unknown }).parseJSON(m);
  return fromLoroFr(doc.vvToFrontiers(vv as never));
}

/** Op id per UTF-16 index; the low half of a surrogate pair belongs to the char at i - 1 and gets the empty id, so a
 *  delete at a pair's index removes both halves (design-gate R8). */
function ids(doc: LoroDoc): Array<{ peer: string; counter: number }> {
  const t = doc.getText("body"); const n = t.length; const s = t.toString(); const out: Array<{ peer: string; counter: number }> = [];
  for (let i = 0; i < n; i++) {
    if (i > 0 && isLow(s.charCodeAt(i)) && isHigh(s.charCodeAt(i - 1))) { out.push({ peer: "", counter: -1 }); continue; }
    const p = t.getCursor(i)?.pos(); out.push(p ? { peer: String(p.peer), counter: p.counter } : { peer: "", counter: -1 });
  }
  return out;
}
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff, isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/** UTF-16 width of the char starting at i */
const w16 = (s: string, i: number) => (isHigh(s.charCodeAt(i)) && i + 1 < s.length && isLow(s.charCodeAt(i + 1)) ? 2 : 1);

/** Build the repair update for redundant batch b1 against stamp version fs; returns null if nothing to repair. */
export function buildRepair(doc: LoroDoc, docId: Uint8Array, b1: DiskBatch, fs: Fr): Uint8Array | null {
  return scratchScope(() => buildRepairIn(doc, docId, b1, fs));   // forks and their handles freed (doc/scratch.ts)
}
function buildRepairIn(doc: LoroDoc, docId: Uint8Array, b1: DiskBatch, fs: Fr): Uint8Array | null {
  if (!contains(doc, b1.base, fs) || contains(doc, b1.fr, fs)) return null;
  const rp = C.repairPeer(docId, b1.fr, fs);
  if (repairs(doc).some((r) => r.peer === rp)) return null;
  const V = join(doc, b1.fr, fs);
  const atFs = scratchDoc(doc.forkAt(toLoroFr(fs))); const origIds = ids(atFs); atFs.free();
  const fork = scratchDoc(doc.forkAt(toLoroFr(V))); fork.setPeerId(rp);
  const vvV = fork.oplogVersion();
  fork.revertTo(toLoroFr(fs));
  const after = ids(fork);
  const spans: RepairRec["spans"] = [];
  for (let i = 0; i < after.length; i++) {
    if (after[i].peer !== String(rp) || !origIds[i] || origIds[i].peer === String(rp)) continue;
    const last = spans[spans.length - 1];
    if (last && last[0] === origIds[i].peer && last[1] + last[2] === origIds[i].counter && last[4] + last[2] === after[i].counter) last[2]++;
    else spans.push([origIds[i].peer, origIds[i].counter, 1, after[i].peer, after[i].counter]);
  }
  fork.commit({ message: JSON.stringify({ kind: "repair", of: frToJson(b1.fr), to: frToJson(fs), spans }) });
  const u = fork.export({ mode: "update", from: vvV }); fork.free();
  return u;
}

interface DelOp { peer: bigint; counter: number; ids: Array<[string, number]> }
function deleteOps(doc: LoroDoc): DelOp[] {
  const j = doc.exportJsonUpdates() as { peers?: string[]; changes: Array<{ id: string; ops: Array<{ counter: number; content: { type: string; start_id?: string; len?: number } }> }> };
  const peers = j.peers ?? [];
  const pid = (s: string): [string, number] => { const [c, p] = s.split("@"); return [peers[Number(p)] ?? p, Number(c)]; };
  const out: DelOp[] = [];
  for (const ch of j.changes) {
    const [cp] = pid(ch.id);
    for (const op of ch.ops) {
      if (op.content.type !== "delete" || !op.content.start_id) continue;
      const [tp, tc] = pid(op.content.start_id); const len = op.content.len ?? 0; const n = Math.abs(len);
      const list: Array<[string, number]> = [];
      for (let k = 0; k < n; k++) list.push([tp, len >= 0 ? tc + k : tc - k]);
      out.push({ peer: BigInt(cp), counter: op.counter, ids: list });
    }
  }
  return out;
}

/** Derived deletes for every (repair, concurrent delete) pair whose mapped copies are still visible. */
export function buildRedeletes(doc: LoroDoc, docId: Uint8Array): Uint8Array[] {
  return scratchScope(() => buildRedeletesIn(doc, docId));   // forks and their handles freed (doc/scratch.ts)
}
function buildRedeletesIn(doc: LoroDoc, docId: Uint8Array): Uint8Array[] {
  const reps = repairs(doc); if (!reps.length) return [];
  const dels = deleteOps(doc);
  const batches = new Set(diskBatches(doc).map((b) => String(b.peer)));
  const derived = new Set(changes(doc).filter((c) => parseMsg(c.message)?.kind === "redelete").map((c) => c.peer));
  const out: Uint8Array[] = [];
  for (const r of reps) {
    const b1peer = r.of[0] ? String(r.of[0][0]) : "";
    const map = new Map<string, [string, number]>();
    for (const [op, oc, len, cpp, cc] of r.spans) for (let k = 0; k < len; k++) map.set(`${op}:${oc + k}`, [cpp, cc + k]);
    for (const d of dels) {
      const dp = String(d.peer);
      if (dp === b1peer || dp === String(r.peer) || batches.has(dp) && dp === b1peer) continue;
      const copies = d.ids.map(([p, c]) => map.get(`${p}:${c}`)).filter((x): x is [string, number] => !!x);
      if (!copies.length) continue;
      const peer = C.redeletePeer(docId, r.peer, r.start, d.peer, d.counter);
      if (derived.has(String(peer))) continue;
      const at = join(doc, r.fr, [[d.peer, d.counter]]);
      const fork = scratchDoc(doc.forkAt(toLoroFr(at))); fork.setPeerId(peer);
      const vv0 = fork.oplogVersion();
      const want = new Set(copies.map(([p, c]) => `${p}:${c}`));
      const cur = ids(fork); const t = fork.getText("body");
      let any = false;
      const str = t.toString();
      for (let i = cur.length - 1; i >= 0; i--) if (want.has(`${cur[i].peer}:${cur[i].counter}`)) { t.delete(i, w16(str, i)); any = true; }
      if (any) { fork.commit({ message: JSON.stringify({ kind: "redelete", repair: [String(r.peer), r.start], del: [dp, d.counter] }) }); out.push(fork.export({ mode: "update", from: vv0 })); derived.add(String(peer)); }
      fork.free();
    }
  }
  return out;
}

/** ERR_DOUBLE_IMPORT (SPEC 6.6): an insert concurrent with repair R whose left and right neighbours, in the view it
 *  was made on, are both original ids of one restored span of R. Its text sits among the tombstones B1 left, not
 *  inside the restored copy. Returns one entry per (repair, change). */
export function findDoubleImports(doc: LoroDoc): Array<{ repair: [string, number]; change: [string, number] }> {
  return scratchScope(() => findDoubleImportsIn(doc));   // forks and their handles freed (doc/scratch.ts)
}
function findDoubleImportsIn(doc: LoroDoc): Array<{ repair: [string, number]; change: [string, number] }> {
  const reps = repairs(doc); if (!reps.length) return [];
  const j = doc.exportJsonUpdates() as { peers?: string[]; changes: Array<{ id: string; deps: string[]; msg: string | null; ops: Array<{ container: string; content: { type: string; pos?: number; text?: string; len?: number } }> }> };
  const peers = j.peers ?? [];
  const pid = (s: string): [string, number] => { const [c, p] = s.split("@"); return [peers[Number(p)] ?? p, Number(c)]; };
  const derived = new Set(changes(doc).filter((c) => { const k = parseMsg(c.message)?.kind; return k === "repair" || k === "redelete"; }).map((c) => c.peer));
  const out: Array<{ repair: [string, number]; change: [string, number] }> = [];
  for (const r of reps) {
    const orig = new Set<string>();
    for (const [op, oc, len] of r.spans) for (let k = 0; k < len; k++) orig.add(`${op}:${oc + k}`);
    if (!orig.size) continue;
    const b1peer = r.of[0] ? String(r.of[0][0]) : "";
    const vvR = vvAt(doc, toLoroFr(r.fr));
    for (const ch of j.changes) {
      const [cp, cc] = pid(ch.id);
      if (cp === b1peer || derived.has(cp) || (vvR.get(cp) ?? 0) > cc) continue;      // B1, repairs, or before R
      if (!ch.ops.some((o) => o.container === "cid:root-body:Text" && o.content.type === "insert")) continue;
      const deps: Fr = ch.deps.map((d) => { const [p, c] = pid(d); return [BigInt(p), c] as [bigint, number]; });
      if (contains(doc, r.fr, deps)) continue;                                           // made after R: sees the copy
      const fork = scratchDoc(doc.forkAt(toLoroFr(deps))); fork.setPeerId(0xffffn);
      const t = fork.getText("body");
      const u16 = (cp: number) => { const s = t.toString(); let i = 0, n = 0; while (n < cp && i < s.length) { i += s.codePointAt(i)! > 0xffff ? 2 : 1; n++; } return i; };
      let hit = false;
      for (const o of ch.ops) {
        if (o.container !== "cid:root-body:Text") continue;
        if (o.content.type === "insert") {
          const p = u16(o.content.pos ?? 0); const cur = ids(fork);
          const l = p >= 2 && cur[p - 1]?.counter === -1 ? cur[p - 2] : cur[p - 1], rt = cur[p];   // left of a pair: its high half
          if (l && rt && orig.has(`${l.peer}:${l.counter}`) && orig.has(`${rt.peer}:${rt.counter}`)) { hit = true; break; }
          t.insert(p, o.content.text ?? "");
        } else if (o.content.type === "delete") {
          const len = o.content.len ?? 0, pos = o.content.pos ?? 0;
          const s = len > 0 ? pos : pos + 1 + len; const a = u16(s), b = u16(s + Math.abs(len));
          if (b > a) t.delete(a, b - a);
        }
      }
      fork.free();
      if (hit) out.push({ repair: [String(r.peer), r.start], change: [cp, cc] });
    }
  }
  return out;
}

/** Every change of `peer` at or past counter `from` is a disk batch (SPEC 6.6 drop of never-sent offline batches). */
export function diskOnlyFrom(doc: LoroDoc, peer: string, from: number): boolean {
  const list = (doc.getAllChanges() as Map<string, Array<{ counter: number; length: number; message?: string }>>).get(peer) ?? [];
  return list.every((c) => c.counter + c.length <= from || parseMsg(c.message)?.kind === "disk");
}
