// Scratch import (UNIFIED-SPEC 2.4, 2.5.1): import an entry into a fork of the accepted state, read every change it
// adds (peer, counter range, commit message), discard the fork. The accepted doc is never touched, so an import rule
// can reject the entry before it commits.
import { LoroDoc, decodeImportBlobMeta } from "loro-crdt";
import { forkHead, scratchDoc, scratchParent, scratchScope } from "./scratch.js";

export interface Span { peer: bigint; counter: number; len: number; message?: string }
export interface Scratch {
  /** every span the entry advances, from the blob header (stateless: needs no accepted state) */
  spans: Array<{ peer: bigint; from: number; to: number }>;
  /** the changes inside those spans, read from the fork; `null` when the fork left the entry pending (deps missing) */
  changes: Span[] | null;
  /** the blob failed to decode (header or body): the decoder's quarantine owns it, not an import rule */
  error?: boolean;
}

/** Pre-import blob bounds (loro#1349, loro#793), measured on honest traffic with loro-crdt 1.19.1:
 *  a doc's peers are its people, agents and devices plus up to ONE_SHOT_BUDGET (5,000, 6.4) one-shot disk peers, so
 *  16,384 is a 3x margin over that; changeNum 1,000,000 is the pre-existing
 *  absolute cap the room already used. The op-span measurements (round-2 receipts; text, map, list, tree and
 *  delete-heavy shapes re-asserted in fuzz-loro-import) peaked at 28.7 ops/byte (a 10,000-counter repeated-text
 *  snapshot); 64 is a 2.2x margin over that measured maximum. Two honest shapes have no ops/byte ceiling at all: a
 *  delete encodes its whole span in a few bytes (7,000 chars in 100 B, 1,000,000 in about 110 B), and a snapshot
 *  compresses repetitive text (100,000 "a" in 1,065 B). So the ratio applies only above `minOpsAllowed` (1 Mi ops):
 *  the loro#1349 bombs claim 2^30. There is no honest bytes-per-change floor: Loro's snapshot encoding
 *  compresses consecutive same-peer changes, so honest snapshots measure 0.36 B/change at 1,000 changes and
 *  0.08 B/change at 5,000, still falling as the snapshot grows (measured for text, list, delete-heavy and map
 *  shapes). The change-count check that survives compression is structural instead: every encoded change
 *  carries at least one counter step, so an honest blob's changeNum never exceeds its op span. Inflating the
 *  count past the span is the loro#1349 shape, and inflating the span with it runs into the ops/byte bound. */
export const IMPORT_BOUNDS = { maxPeers: 16_384, maxChangeNum: 1_000_000, maxOpsPerByte: 64, minOpsAllowed: 1 << 20 } as const;

const rethrowTrap = (e: unknown) => { if (e instanceof WebAssembly.RuntimeError) throw e; };

/** Metadata check every remote blob passes before doc.import: returns null when the blob may be imported,
 *  else the rejection reason. Never throws on bad bytes (the fuzz relies on it); a WASM trap is rethrown. Covers the loro#1349 shape (a tiny blob
 *  whose header claims more changes than its bytes could encode) and version-vector/peer explosions; the
 *  counter-span reuse check needs accepted state and lives in the room's entry validation. */
export function guardImportBlob(update: Uint8Array): string | null {
  try {
    let m: ReturnType<typeof decodeImportBlobMeta>;
    try { m = decodeImportBlobMeta(update, false); } catch (e) { rethrowTrap(e); return "update metadata undecodable"; }
    return guardImportMeta(m, update.length);
  } catch (e) {
    rethrowTrap(e);                 // a WASM trap is never unreadable bytes: it reaches the watched window (C15)
    return "guard decode failure";
  }
}

/** The bounds check on an already decoded header: the room decodes each remote entry exactly once
 *  (KILL-12) and runs this on that decode, so the guard costs no second parse. */
export function guardImportMeta(m: ReturnType<typeof decodeImportBlobMeta>, byteLen: number): string | null {
  if (m.changeNum > IMPORT_BOUNDS.maxChangeNum) return `changeNum ${m.changeNum}`;
  let ops = 0;
  for (const vv of [m.partialStartVersionVector, m.partialEndVersionVector]) {
    const j = vv.toJSON() as Map<string, number>;
    const n = j instanceof Map ? j.size : Object.keys(j as object).length;
    if (n > IMPORT_BOUNDS.maxPeers) return `version vector peers ${n}`;
  }
  const st = m.partialStartVersionVector.toJSON() as Map<string, number>, en = m.partialEndVersionVector.toJSON() as Map<string, number>;
  for (const [p, e] of en) ops += Math.max(0, e - (st.get(p) ?? 0));
  if (m.changeNum > ops) return `changeNum ${m.changeNum} over op span ${ops}`;
  if (ops > Math.max(IMPORT_BOUNDS.minOpsAllowed, byteLen * IMPORT_BOUNDS.maxOpsPerByte)) return `op span ${ops} in ${byteLen} B`;
  return null;
}

/** The spans an update advances, from its header alone: per peer [start, end) of the partial version vectors. */
export function headerSpans(update: Uint8Array): Array<{ peer: bigint; from: number; to: number }> {
  return metaSpans(decodeImportBlobMeta(update, false));
}

/** headerSpans of an already decoded header (the room decodes each remote entry's header once) */
export function metaSpans(m: ReturnType<typeof decodeImportBlobMeta>): Array<{ peer: bigint; from: number; to: number }> {
  const st = m.partialStartVersionVector.toJSON() as Map<string, number>, en = m.partialEndVersionVector.toJSON() as Map<string, number>;
  const out: Array<{ peer: bigint; from: number; to: number }> = [];
  for (const [p, e] of en) { const s = st.get(p) ?? 0; if (e > s) out.push({ peer: BigInt(p), from: s, to: e }); }
  return out;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
/** One peer's counter span as one record per counter: counter, container, the unit of content, lamport and deps.
 *  Loro groups a peer's consecutive ops by how they arrived (local commits, live updates, batches): it merges changes,
 *  and merges adjacent ops inside them (a typing run becomes one insert, a backspace run one delete with a negative
 *  len). Two devices holding the same ops can therefore export them in different groupings. Split per counter, an
 *  insert gives one record per character or value at pos + i, a delete one record per deleted element id (forward:
 *  pos, start_id + i; backward: pos - i, the highest id first), and a unit inside a change depends on the counter
 *  before it with the change's lamport plus its offset, which is what it was on its own. Other op kinds stay one
 *  record. Change timestamps and messages are grouping, not op identity, and are left out. */
type JsonOp = { counter: number; container: string; content: { type?: string; pos?: number; len?: number; start_id?: string; text?: string; value?: unknown[] } };
type JsonChange = { id: string; deps: string[]; lamport: number; ops: JsonOp[] };
const jsonSpan = (doc: LoroDoc, peer: bigint, counter: number, len: number) => {
  const changes = doc.exportJsonInIdSpan({ peer: String(peer) as `${number}`, counter, length: len }) as unknown as JsonChange[];
  const out: unknown[] = [];
  for (const ch of changes) {
    const start = Number(ch.id.slice(0, ch.id.indexOf("@")));
    const unit = (c: number, body: unknown) => out.push([c, body, ch.lamport + (c - start), c === start ? ch.deps : [`${c - 1}@${peer}`]]);
    for (const op of ch.ops) {
      const k = op.content, pos = k.pos ?? 0;
      if (k.type === "insert" && typeof k.text === "string") Array.from(k.text).forEach((t, i) => unit(op.counter + i, [op.container, "i", pos + i, t]));
      else if (k.type === "insert" && Array.isArray(k.value)) k.value.forEach((v, i) => unit(op.counter + i, [op.container, "i", pos + i, v]));
      else if (k.type === "delete" && typeof k.len === "number" && typeof k.start_id === "string") {
        const at = k.start_id.indexOf("@"), sc = Number(k.start_id.slice(0, at)), sp = k.start_id.slice(at + 1), n = Math.abs(k.len);
        for (let i = 0; i < n; i++) unit(op.counter + i, [op.container, "d", k.len < 0 ? pos - i : pos, `${k.len < 0 ? sc + n - 1 - i : sc + i}@${sp}`]);
      } else unit(op.counter, [op.container, k]);
    }
  }
  return JSON.stringify(out);
};

/** A WASM trap poisons the Loro instance: it is never read as "unreadable bytes" here, it reaches the engine's watched
 *  window, which quarantines the op and replaces the Worker (4.3 item 5, design-gate C19). */

/** loro#793: when an incoming blob overlaps counter spans the accepted doc already holds, the overlapping
 *  changes must be the same changes. Exact redelivery is a byte comparison fast path. Otherwise the incoming
 *  blob is decoded in a throwaway doc, after the size guard. Its causal base is the accepted doc's whole oplog with
 *  each peer the blob carries cut back to where the blob starts it, so ops that depend on other peers apply; the
 *  overlap is then compared through Loro's deterministic JSON export. No peer is exempt, the device's own id
 *  included: a cloned image that wrote other ops at held counters is the loro#793 case itself. An incoming span
 *  that stays pending or is unreadable fails closed: accepting it would let two different operations share one OpId. */
export function guardReusedOpIds(doc: LoroDoc, update: Uint8Array, decoded?: ReturnType<typeof decodeImportBlobMeta>): string | null {
  let m: ReturnType<typeof decodeImportBlobMeta>;
  try { m = decoded ?? decodeImportBlobMeta(update, false); } catch (e) { rethrowTrap(e); return "update metadata undecodable"; }
  const sized = guardImportMeta(m, update.length);
  if (sized) return sized;
  const spans = metaSpans(m);
  const have = doc.oplogVersion().toJSON() as Map<string, number>;
  const overlaps: Array<{ peer: bigint; from: number; to: number }> = [];
  for (const sp of spans) {
    const end = Math.min(sp.to, have.get(String(sp.peer)) ?? 0);
    if (sp.from < end) overlaps.push({ peer: sp.peer, from: sp.from, to: end });
  }
  if (!overlaps.length) return null;
  try {
    if (m.mode === "update") {
      const ranges = spans.map((sp) => ({ id: { peer: String(sp.peer) as `${number}`, counter: sp.from }, len: sp.to - sp.from }));
      const again = doc.export({ mode: "updates-in-range", spans: ranges });
      if (sameBytes(again, update)) return null;
    }
  } catch (e) { rethrowTrap(e); /* fall through to the decoded comparison */ }
  const scratch = new LoroDoc();
  try {
    const cut = new Map(spans.map((sp) => [String(sp.peer), sp.from]));
    const base: Array<{ id: { peer: `${number}`; counter: number }; len: number }> = [];
    for (const [p, c] of have) { const len = Math.min(c, cut.get(p) ?? c); if (len > 0) base.push({ id: { peer: p as `${number}`, counter: 0 }, len }); }
    if (base.length) {
      try { scratch.import(doc.export({ mode: "updates-in-range", spans: base })); }
      catch (e) { rethrowTrap(e); return `reused OpId overlap on peer ${overlaps[0]!.peer}: causal base unreadable`; }
    }
    try { scratch.import(update); } catch (e) { rethrowTrap(e); return `reused OpId overlap on peer ${overlaps[0]!.peer}: incoming span unreadable`; }
    for (const ov of overlaps) {
      const len = ov.to - ov.from;
      let before: string, incoming: string;
      if (((scratch.oplogVersion().toJSON() as Map<string, number>).get(String(ov.peer)) ?? 0) < ov.to) return `reused OpId overlap on peer ${ov.peer}: incoming span pending`;
      try {
        // same grouping is the common case and equal change JSON is equal ops: split per counter only when it differs
        const id = { peer: String(ov.peer) as `${number}`, counter: ov.from, length: len };
        if (JSON.stringify(doc.exportJsonInIdSpan(id)) === JSON.stringify(scratch.exportJsonInIdSpan(id))) continue;
        before = jsonSpan(doc, ov.peer, ov.from, len); incoming = jsonSpan(scratch, ov.peer, ov.from, len);
      }
      catch (e) { rethrowTrap(e); return `reused OpId overlap on peer ${ov.peer}: comparison unreadable`; }
      if (before !== incoming) return `reused OpId on peer ${ov.peer} at counter ${ov.from}`;
    }
    return null;
  } finally { scratch.free(); }
}

/** Read the changes `updates` add on top of `base` (a fork; `base` itself is unchanged). One fork for the whole list:
 *  catch-up batches are judged in sequence order, each entry against the accepted state plus the entries before it.
 *  `keep(i, s)` decides entry i after reading it; a rejected entry is not left in the fork (the fork is rebuilt from
 *  the accepted entries so far), so later entries are judged without it. */
export function scratchJudge(base: LoroDoc, updates: Uint8Array[], keep: (i: number, s: Scratch, fork: LoroDoc) => boolean): boolean[] {
  // the fork and every handle `keep` takes from it are freed at the end (doc/scratch.ts: a live handle holds its fork)
  return scratchScope(() => judgeIn(base, updates, keep));
}
/** Import `u` into `fork` and read the changes it adds (the entry's spans past what `fork` already had). */
function readEntry(fork: LoroDoc, u: Uint8Array): Scratch & { pending: boolean } {
  let spans: Scratch["spans"] = [], error = false, pending = false;
  // loro#793 (PKT-2): an entry that reuses held OpIds with other content is an error, on a fork and a shadow alike
  try { spans = headerSpans(u); if (guardReusedOpIds(fork, u)) error = true; } catch (e) { rethrowTrap(e); error = true; }
  const before = fork.oplogVersion().toJSON() as Map<string, number>;   // the VersionVector is adopted with the fork
  let changes: Span[] | null = error ? null : [];
  if (!error) try {
    const st = fork.import(u);
    if (st.pending) { changes = null; pending = true; }
  } catch (e) { rethrowTrap(e); changes = null; error = true; }
  if (changes) {
    for (const sp of spans) {
      let c = Math.max(sp.from, before.get(String(sp.peer)) ?? 0);
      while (c < sp.to) {
        const ch = fork.getChangeAt({ peer: String(sp.peer) as `${number}`, counter: c });
        if (!ch) { changes = null; break; }
        const start = Math.max(ch.counter, c), end = Math.min(ch.counter + ch.length, sp.to);
        changes.push({ peer: sp.peer, counter: start, len: end - start, message: ch.message ?? undefined });
        c = end;
      }
      if (!changes) break;
    }
  }
  return { spans, changes, error, pending };
}
function judgeIn(base: LoroDoc, updates: Uint8Array[], keep: (i: number, s: Scratch, fork: LoroDoc) => boolean): boolean[] {
  let fork = scratchDoc(forkHead(base));
  const accepted: Uint8Array[] = [];
  const out: boolean[] = [];
  try {
    for (let i = 0; i < updates.length; i++) {
      const u = updates[i]!;
      const { spans, changes, error } = readEntry(fork, u);
      const ok = keep(i, { spans, changes, error }, fork);
      out.push(ok);
      if (ok) accepted.push(u);
      else { fork.free(); fork = scratchDoc(forkHead(base)); if (accepted.length) fork.importBatch(accepted); }
    }
  } finally { fork.free(); }
  return out;
}

/**
 * Persistent verified shadows (P0-2): one shadow LoroDoc per hot doc that mirrors the accepted state, so a live entry
 * is judged by importing it into the shadow instead of forking the accepted doc (`forkAt` costs O(history): at 50,000
 * ops a fork per entry was most of an entry's CPU). Before each judge the shadow catches up with the accepted doc by
 * an update export from its own version (O(new ops)). It is rebuilt from a fork only when it cannot be a prefix of
 * the accepted doc any more: the accepted doc object changed (evicted and reloaded, checkpoint or epoch jump), or the
 * shadow holds an op the accepted doc never took (a rejected entry, an entry left pending). An accepted entry leaves
 * the shadow equal to the accepted doc after the caller imports it, so steady state is 0 forks per entry.
 * Handles `keep` takes from the shadow are freed at the end of each judge; the shadow itself lives on.
 */
export class Shadows {
  private m = new Map<string, { src: LoroDoc; doc: LoroDoc }>();
  /** shadows built from a fork (first judge of a doc, or a rebuild); the bench and tests read it */
  forks = 0;
  private readonly cap: number;
  constructor(cap = 32) { this.cap = cap; }
  private build(key: string, src: LoroDoc) {
    const doc = forkHead(src); scratchParent(doc); this.forks++;
    const e = { src, doc }; this.m.set(key, e); return e;
  }
  private evict() {
    while (this.m.size > this.cap) { const [k, e] = this.m.entries().next().value!; this.m.delete(k); try { e.doc.free(); } catch { /* gone */ } }
  }
  drop(key: string) { const e = this.m.get(key); if (!e) return; this.m.delete(key); try { e.doc.free(); } catch { /* gone */ } }
  clear() { for (const k of [...this.m.keys()]) this.drop(k); }
  get size() { return this.m.size; }
  /** the shadow of `src`, caught up with it (a fork only when the old shadow cannot catch up) */
  private sync(key: string, src: LoroDoc) {
    let e = this.m.get(key);
    // DocSet.renew() swaps in a doc rebuilt from a snapshot of itself (same oplog, same peer, no onDrop): the shadow
    // stays a prefix of it, so it rebinds and the version compare below decides. Replacements that change history
    // (evict, importSnapshot, rebuildAt, free) call onDrop, which drops the shadow before this runs.
    if (e && e.src !== src) e.src = src;
    if (e) {
      const sv = e.doc.oplogVersion(), av = src.oplogVersion();
      const c = sv.compare(av);
      if (c === 0) { /* equal */ }
      else if (c === -1) {
        try { e.doc.import(src.export({ mode: "update", from: sv })); } catch { this.drop(key); e = undefined; }
        if (e && e.doc.oplogVersion().compare(av) !== 0) { this.drop(key); e = undefined; }
      } else { this.drop(key); e = undefined; }       // shadow ahead or concurrent: it took an op the doc never did
      try { sv.free(); av.free(); } catch { /* freed */ }
    }
    if (e) { this.m.delete(key); this.m.set(key, e); }  // LRU order
    else { e = this.build(key, src); this.evict(); }
    return e;
  }
  /** Judge one entry for `src` (accepted state) on its shadow; same contract as `scratchJudge(src, [u], keep)`.
   *  A rejected or pending entry drops the shadow (it is rebuilt on the next judge). */
  judge(key: string, src: LoroDoc, u: Uint8Array, keep: (i: number, s: Scratch, fork: LoroDoc) => boolean): boolean {
    const e = this.sync(key, src);
    let ok = false, pending = false;
    try {
      scratchScope(() => { const r = readEntry(e.doc, u); pending = r.pending; ok = keep(0, { spans: r.spans, changes: r.changes, error: r.error }, e.doc); });
    } catch (err) { this.drop(key); throw err; }
    if (!ok || pending) this.drop(key);
    return ok;
  }
  /** Judge a run of entries for `src` in sequence order on its shadow; same contract as `scratchJudge(src, updates,
   *  keep)`: each entry is read against `src` plus the entries accepted before it in the run. A rejected or pending
   *  entry drops the shadow; the next entry rebuilds it from `src` plus the accepted ones (design-gate C12). */
  judgeMany(key: string, src: LoroDoc, updates: Uint8Array[], keep: (i: number, s: Scratch, fork: LoroDoc) => boolean): boolean[] {
    const out: boolean[] = [], accepted: Uint8Array[] = [];
    let e: { src: LoroDoc; doc: LoroDoc } | null = this.sync(key, src);
    for (let i = 0; i < updates.length; i++) {
      if (!e) { e = this.build(key, src); this.evict(); if (accepted.length) e.doc.importBatch(accepted); }
      const d = e.doc;
      let ok = false, pending = false;
      try {
        scratchScope(() => { const r = readEntry(d, updates[i]!); pending = r.pending; ok = keep(i, { spans: r.spans, changes: r.changes, error: r.error }, d); });
      } catch (err) { this.drop(key); throw err; }
      out.push(ok);
      if (ok) accepted.push(updates[i]!);
      if (!ok || pending) { this.drop(key); e = null; }
    }
    return out;
  }
}

/** One entry: `scratchJudge` of a single update. */
export function scratchInspect(base: LoroDoc, update: Uint8Array): Scratch {
  let r: Scratch = { spans: [], changes: null };
  scratchJudge(base, [update], (_i, s) => { r = s; return true; });
  return r;
}
