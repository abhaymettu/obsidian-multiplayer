// Loro document set for one share (SPEC 4.2): file docs plus the index doc (doc id = 16 zero bytes).
import { LoroDoc, LoroTree, UndoManager, decodeImportBlobMeta, type LoroText, type LoroEventBatch } from "loro-crdt";
import { guardImportBlob, guardImportMeta, guardReusedOpIds, headerSpans, metaSpans } from "./inspect.js";
import type { DocId, Frontiers, TextDelta } from "../ports.js";
import { OP_PLAIN_MAX } from "../crypto/obre1.js";
import { cat, hex, unhex, zeros } from "../util/bytes.js";
import { POLICY_DOC_ID } from "./rules.js";
import { vvAt, vvOf, withVV } from "./vv.js";

export const INDEX_DOC_ID = zeros(16);
export const SPLIT_SLICE_BYTES = 512 * 1024;
/** Max Loro update bytes inside one OP_DELTA plaintext: bucket minus u32 length and marker (5.7 B18), minus doc_id and kind. */
export const UPDATE_MAX = OP_PLAIN_MAX - 17;

export const toFrontiers = (f: Array<{ peer: string | bigint; counter: number }>): Frontiers => f.map((x) => ({ peer: BigInt(x.peer), counter: x.counter }));
export const fromFrontiers = (f: Frontiers) => f.map((x) => ({ peer: String(x.peer) as `${number}`, counter: x.counter }));
export const vvPairs = (doc: LoroDoc): Array<[bigint, number]> =>
  [...vvOf(doc)].map(([p, c]) => [BigInt(p), c] as [bigint, number]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

/** Export the local changes between two version vectors as updates each <= UPDATE_MAX (B18). */
export function splitExport(doc: LoroDoc, peer: bigint, fromCounter: number, toCounter: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  let start = fromCounter;
  let len = Math.max(1, Math.min(toCounter - fromCounter, SPLIT_SLICE_BYTES));
  while (start < toCounter) {
    len = Math.min(len, toCounter - start);
    const u = doc.export({ mode: "updates-in-range", spans: [{ id: { peer: String(peer) as `${number}`, counter: start }, len }] });
    if (u.length > SPLIT_SLICE_BYTES && len > 1) { len = Math.max(1, Math.floor(len / 2)); continue; }
    out.push(u); start += len;
  }
  return out;
}

/** Convert a Loro text diff into CM6 changes in pre-change UTF-16 offsets. */
export function diffToDeltas(diff: Array<{ insert?: string; delete?: number; retain?: number }>): TextDelta[] {
  const out: TextDelta[] = [];
  let pos = 0;
  for (const d of diff) {
    if (d.retain !== undefined) pos += d.retain;
    else if (d.delete !== undefined) { const last = out[out.length - 1]; if (last && last.to === pos && last.insert === "" ) last.to += d.delete; else out.push({ from: pos, to: pos + d.delete, insert: "" }); pos += d.delete; }
    else if (d.insert !== undefined) { const last = out[out.length - 1]; if (last && last.to === pos) last.insert += d.insert; else out.push({ from: pos, to: pos, insert: d.insert }); }
  }
  return out;
}
/** Apply CM6 changes (pre-change offsets) to a LoroText, end to start. `body` is the caller's handle on the doc's
 *  "body" text when it holds one (a bound editor: no new WASM handle per keystroke). */
export function applyDeltas(doc: LoroDoc, deltas: TextDelta[], body?: LoroText) {
  const t = body ?? doc.getText("body");
  for (const d of deltas.length === 1 ? deltas : [...deltas].sort((a, b) => b.from - a.from)) {
    if (d.to > d.from) t.delete(d.from, d.to - d.from);
    if (d.insert) t.insert(d.from, d.insert);
  }
}

/** The per-peer counter span of a local update (what decodeImportBlobMeta reads as partial start/end version vectors),
 *  taken from Loro's pre-commit change meta so the ack path does not decode every keystroke's update again. */
export interface LocalUpdateMeta { start: Map<string, number>; end: Map<string, number> }
export interface DocSetHooks {
  /** `meta` is set for a whole local commit (not for a split part or an update imported from a fork). */
  localUpdate(docId: DocId, update: Uint8Array, meta?: LocalUpdateMeta): void; changed(docId: DocId, by: string): void;
  /** A fresh stable peer id (4.2, 02 1.7), persisted by the caller. */
  mintPeer?(old: bigint): bigint;
  /** Runs one deferred import of a sequenced remote entry (a cold doc's pending update, imported at hydration or into a
   *  checkpoint snapshot) under the decode watchdog (SPEC 4.3 item 5); returns false when the entry is quarantined. */
  remoteImport?(opHashHex: string, f: () => void): boolean;
  /** A quarantined checkpoint snapshot was skipped at hydration (plain 13): the doc's state before covers_seq is only
   *  in it, so the share cannot go on with this doc. */
  lostCheckpoint?(id: DocId, opHashHex: string): void;
  /** A cold doc's queued update failed the import guard at hydration (design-gate C21): it was dropped, as the hot
   *  path drops it; the caller quarantines the op (opHashHex null: an entry queued without its op hash). */
  rejectRemote?(id: DocId, opHashHex: string | null, reason: string): void;
}
const trap = (e: unknown) => { if (e instanceof WebAssembly.RuntimeError) throw e; };
/** A cold doc's pending update: flag byte (bit 0 own, bit 1 an op hash follows, bit 2 a checkpoint snapshot),
 *  [32-byte op hash], update bytes. The checkpoint bit is set where the bytes arrive (importSnapshot), so hydration
 *  never decodes remote bytes outside the watched window to ask (4.3 item 5, design-gate C11). */
export function packPend(update: Uint8Array, own: boolean, opHashHex?: string, ckpt = false): Uint8Array {
  const f = (own ? 1 : 0) | (ckpt ? 4 : 0);
  if (!opHashHex || !/^[0-9a-f]{64}$/.test(opHashHex)) return cat(Uint8Array.of(f), update);
  return cat(Uint8Array.of(f | 2), unhex(opHashHex), update);
}
export function unpackPend(raw: Uint8Array): { own: boolean; oh: string | null; u: Uint8Array; ckpt: boolean } {
  const f = raw[0] ?? 0, ckpt = (f & 4) === 4;
  if (f & 2) return { own: (f & 1) === 1, oh: hex(raw.subarray(1, 33)), u: raw.subarray(33), ckpt };
  return { own: (f & 1) === 1, oh: null, u: raw.subarray(1), ckpt };
}
/** Where evicted docs live (StorePort): a snapshot and the remote updates that arrived while the doc was cold. */
export interface DocStoreIO {
  getSnap(k: string): Promise<Uint8Array | null>; putSnap(k: string, v: Uint8Array): Promise<void>;
  getPend(k: string): Promise<Uint8Array[] | null>; putPend(k: string, v: Uint8Array[]): Promise<void>; delPend(k: string): Promise<void>;
}
/** Hydration caps (SPEC 4.3 item 3, ADR-04): LoRo docs live in WASM, so their count is the WASM memory bound. */
export const HYDRATION_CAP = { mobile: 3, desktop: 32, web: 8, node: 32 } as const;
export const SNAPSHOT_CACHE = 32;
/** store writes in flight during a spill of cold docs' pending updates */
export const SPILL_PARALLEL = 16;
/** loro-crdt 1.19.1 keeps 9 to 17 KB inside a doc for every snapshot export that follows new changes, until the doc is
 *  freed (3,000 one-line edits on a 300-line note: 26.3 MiB with a snapshot after each, 0.6 MiB with none). A hot doc
 *  exported by this many persist ticks is rebuilt from its last snapshot (LOAD-01). */
export const RENEW_EXPORTS = 8;
export class ColdDocError extends Error { constructor(k: string) { super(`doc ${k} is cold: await ensure() first`); this.name = "ColdDocError"; } }

interface Hot { id: DocId; doc: LoroDoc; undo?: UndoManager; last: number; pins: number; used: number; unsub?: () => void; /** oplog version at its last snapshot export */ saved?: string; /** snapshot exports since it was built */ exports?: number;
  /** a doc that cannot be rebuilt (pinned, undo, index/policy) past RENEW_EXPORTS persists through this copy: it
   *  takes the doc's new changes as an update and is rebuilt every RENEW_EXPORTS exports instead */ shadow?: LoroDoc; shadowN?: number }
/**
 * A doc not in WASM. `snap` is its encoded snapshot when held in memory (the 32-entry cache); `snapStored` means the
 * store holds one. `pend` are remote updates received while cold and not yet in the store; `pendStored` means the
 * store holds earlier ones (`pendLoaded`: they are also at the head of `pend`).
 */
/** a cold doc, keyed by hex DocId: no id object of its own (2,500 cold docs held ~490 KiB of 16-byte ids, KILL-05) */
interface Cold { snap: Uint8Array | null; snapStored: boolean; pend: Uint8Array[]; pendStored: boolean; pendLoaded: boolean; empty: boolean; used: number }

export class DocSet {
  docs = new Map<string, Hot>();
  cold = new Map<string, Cold>();
  peer: bigint;
  readonly hooks: DocSetHooks;
  /** max hydrated docs, the index doc and pinned docs aside */
  cap = Infinity;
  io: DocStoreIO | null = null;
  stats = { hydrations: 0, evictions: 0, maxHot: 0 };
  /** called after each eviction (WASM memory check cadence, SPEC 4.3 item 4) */
  onEvict?: () => void;
  /** called when a hot doc's LoroDoc is freed or replaced (eviction, snapshot rebuild, rebuildAt, free): the judge
   *  drops that doc's shadow (inspect.ts Shadows) instead of holding it until its LRU cap */
  onDrop?: (k: string) => void;
  /** P0-8: every event batch of a hot doc, before `changed` runs (the engine's tree mirror sees an import before any
   *  view read that the import triggers) */
  onEvents?: (doc: LoroDoc, ev: LoroEventBatch) => void;
  /** called when a cold doc is loaded: it holds only relay-delivered state (no local edit happens while cold) */
  onHydrate?: (id: DocId, doc: LoroDoc) => void;
  private tick = 0;
  private ioChain: Promise<unknown> = Promise.resolve();
  constructor(peer: bigint, hooks: DocSetHooks) { this.peer = peer; this.hooks = hooks; }
  has(id: DocId) { const k = hex(id); return this.docs.has(k) || this.cold.has(k); }
  isHot(id: DocId) { return this.docs.has(hex(id)); }
  ids(): DocId[] { return [...[...this.docs.values()].map((e) => e.id), ...[...this.cold.keys()].map(unhex)]; }
  /** bytes of cold-doc data held in memory (snapshot cache and unspilled updates) */
  heldBytes() { let n = 0; for (const c of this.cold.values()) { n += c.snap?.length ?? 0; for (const u of c.pend) n += u.length; } return n; }
  hotCount() { let n = 0; for (const k of this.docs.keys()) if (!PIN.has(k)) n++; return n; }
  /** A doc known from the store at restore: cold until first use. */
  /** Load a stored snapshot into a doc that is not hot yet: the import runs before subscribe(), so Loro builds no
   *  change event for the whole state (a 2,500-node index imported under a subscription grew WASM by 6.4 MiB,
   *  past ADR-04's 8 MiB after a recycle). One "import" change is reported after. */
  seed(id: DocId, snap: Uint8Array) {
    const k = hex(id);
    if (this.docs.has(k)) { this.importRemote(id, snap, true); return; }
    const c = this.cold.get(k);
    this.cold.set(k, { snap, snapStored: true, pend: c && c.pendLoaded ? c.pend : [], pendStored: c?.pendStored ?? false, pendLoaded: c ? c.pendLoaded : true, empty: false, used: ++this.tick });
    if (c && c.pendStored && !c.pendLoaded) return;   // pending list still in the store: ensure() + get() hydrate it later
    this.get(id); this.stats.hydrations--;
    this.hooks.changed(id, "import");
  }
  register(id: DocId) { const k = hex(id); if (this.docs.has(k) || this.cold.has(k)) return; if (PIN.has(k) || !this.io) return; this.cold.set(k, { snap: null, snapStored: true, pend: [], pendStored: true, pendLoaded: false, empty: false, used: 0 }); }
  /** True when the doc holds no op at all (materialization gate) without loading it. */
  isEmpty(id: DocId): boolean {
    const k = hex(id); const c = this.cold.get(k);
    if (c) return c.empty;
    const e = this.docs.get(k); if (!e) return true;
    return vvOf(e.doc).size === 0;
  }
  private resident(c: Cold) { return (c.snap !== null || !c.snapStored) && (!c.pendStored || c.pendLoaded); }
  /** Load a cold doc's bytes from the store so that get() can hydrate it synchronously. */
  async ensure(id: DocId): Promise<void> {
    const k = hex(id);
    const c = this.cold.get(k); if (!c || this.resident(c) || !this.io) return;
    await this.serial(async () => {
      const cc = this.cold.get(k); if (!cc || this.resident(cc)) return;
      if (cc.snap === null && cc.snapStored) { cc.snap = await this.io!.getSnap(k); if (cc.snap === null) cc.snapStored = false; }
      if (cc.pendStored && !cc.pendLoaded) { const earlier = (await this.io!.getPend(k)) ?? []; cc.pend = [...earlier, ...cc.pend]; cc.pendLoaded = true; }
      if (cc.empty && (cc.snap || cc.pend.length)) cc.empty = false;
    });
  }
  private serial<T>(f: () => Promise<T>): Promise<T> { const p = this.ioChain.then(f, f); this.ioChain = p.catch(() => undefined); return p; }
  /** A deferred import of remote bytes: watched and quarantine-checked when the entry names its op; a WASM trap is
   *  rethrown (the instance is poisoned), any other error means bytes the snapshot already holds. */
  private guarded(oh: string | null, f: () => void, id?: DocId, ckpt = false) {
    const run = () => { try { f(); } catch (e) { if (e instanceof WebAssembly.RuntimeError) throw e; } };
    if (oh && this.hooks.remoteImport) { if (!this.hooks.remoteImport(oh, run) && id && ckpt) this.hooks.lostCheckpoint?.(id, oh); }
    else run();
  }
  /** One queued update of a cold doc into `doc`, behind the reused-OpId guard. A guarded-out update is dropped, as the
   *  hot path drops it (design-gate C21): a throw here left the doc unbuildable while the update stayed queued.
   *  Every drop is reported, from hydration and from allSnapshots alike (design-gate U3 on 93fbc8c: the bundle left the
   *  update out while confirmed_vv kept it); the report quarantines the op, so a later pass skips it unread. */
  private pendImport(doc: LoroDoc, id: DocId, oh: string | null, u: Uint8Array, peerCheck = false, ckpt = false) {
    let bad: string | null = null;
    this.guarded(oh, () => {
      // the peer-id collision check of importRemote, deferred to here: no commit to this doc happened while it was cold
      if (peerCheck && this.hooks.mintPeer) {
        const me = String(this.peer);
        let end = 0; try { end = (decodeImportBlobMeta(u, false).partialEndVersionVector.toJSON() as Map<string, number>).get(me) ?? 0; } catch (e) { trap(e); end = 0; }
        if (end > (vvOf(doc).get(me) ?? 0)) { this.repeer(this.hooks.mintPeer(this.peer)); doc.setPeerId(this.peer); }
      }
      // a non-trap import error (a valid header over broken bytes) drops the update and is reported, as the hot path
      // quarantines it (design-gate C18 on 93fbc8c: swallowed, it stayed in confirmed_vv and a checkpoint hydrated empty)
      try { bad = guardReusedOpIds(doc, u); if (!bad) doc.import(u); } catch (e) { trap(e); bad = `import failed: ${(e as Error)?.message ?? String(e)}`; }
    }, id, ckpt);
    if (!bad) return;
    if (oh && ckpt) this.hooks.lostCheckpoint?.(id, oh);
    else this.hooks.rejectRemote?.(id, oh, bad);
  }
  pin(id: DocId) { const e = this.docs.get(hex(id)); if (e) e.pins++; }
  unpin(id: DocId) { const e = this.docs.get(hex(id)); if (e && e.pins > 0) e.pins--; if (e && e.pins === 0) this.trim(); }
  get(id: DocId): LoroDoc {
    const k = hex(id);
    const e = this.docs.get(k);
    if (e) { e.used = ++this.tick; return e.doc; }
    const c = this.cold.get(k);
    if (c && !this.resident(c)) throw new ColdDocError(k);
    const doc = new LoroDoc();
    doc.setPeerId(this.peer);
    roots(doc, k);
    if (c) {
      try {
        if (c.snap && !guardImportBlob(c.snap)) doc.import(c.snap);
        for (const raw of c.pend) {
          const { own, oh, u, ckpt } = unpackPend(raw);
          // design-gate U2: `own` (a replay of our acked ops) skips only the peer-id check, never the guard; the
          // check's header decode and the guard's scratch decode run in the watched window (4.3 item 5, C18, C14)
          this.pendImport(doc, id, oh, u, !own, ckpt);
        }
      } catch (e) { doc.free(); throw e; }                  // only a WASM trap gets here: the instance is poisoned
      this.cold.delete(k); this.unverified.delete(k); this.stats.hydrations++;
    }
    const entry: Hot = { id, doc, last: vvOf(doc).get(String(this.peer)) ?? 0, pins: 0, used: ++this.tick };
    this.wire(entry);
    this.docs.set(k, entry);
    // the store copy of a cold doc's pending updates is now inside this doc: the next persist writes its snapshot
    if (c && c.pendStored) this.dirtyPend.add(k);
    if (c) this.onHydrate?.(id, doc);
    this.trim(k);
    this.stats.maxHot = Math.max(this.stats.maxHot, this.hotCount());
    return doc;
  }
  /** store keys whose pending list is superseded once the hot snapshot is persisted */
  dirtyPend = new Set<string>();
  /** Evict least recently used unpinned docs beyond the cap (never the index doc or `keep`). */
  trim(keep?: string) {
    if (!this.io || this.hotCount() <= this.cap) return;
    const cands = [...this.docs.entries()].filter(([k, e]) => !PIN.has(k) && k !== keep && e.pins === 0).sort((a, b) => a[1].used - b[1].used);
    for (const [k] of cands) { if (this.hotCount() <= this.cap) break; this.evict(k); }
  }
  private evict(k: string) {
    const e = this.docs.get(k); if (!e) return;
    e.doc.commit();
    const snap = this.taken(k, e.doc.export({ mode: "snapshot" }));
    const empty = vvOf(e.doc).size === 0;
    e.undo?.free(); dropShadow(e); e.doc.free(); this.docs.delete(k); this.onDrop?.(k);
    const c: Cold = { snap, snapStored: false, pend: [], pendStored: false, pendLoaded: false, empty, used: ++this.tick };
    this.cold.set(k, c);
    this.stats.evictions++;
    // plain 11: a doc hydrated again and persisted before this write runs has a newer snapshot in the store already
    void this.serial(async () => {
      if (this.isLatestSnapshot(e.id, snap)) { await this.io!.putSnap(k, snap); if (this.cold.get(k) === c) c.snapStored = true; await this.io!.delPend(k); this.dirtyPend.delete(k); }
      this.capCache();
    }).catch(() => undefined);
    this.onEvict?.();
  }
  /** Keep at most SNAPSHOT_CACHE encoded snapshots in memory; older ones are in the store already. */
  private capCache() {
    const held = [...this.cold.values()].filter((c) => c.snap && c.snapStored).sort((a, b) => a.used - b.used);
    for (let i = 0; i < held.length - SNAPSHOT_CACHE; i++) held[i].snap = null;
  }
  /** Write cold docs' pending updates to the store and drop them from memory (called by the persist debounce). */
  async spill(): Promise<void> {
    if (!this.io) return;
    await this.serial(async () => {
      const one = async (k: string, c: Cold) => {
        const list = c.pendStored && !c.pendLoaded ? [...((await this.io!.getPend(k)) ?? []), ...c.pend] : c.pend;
        const taken = c.pend.length;
        await this.io!.putPend(k, list);
        if (this.cold.get(k) !== c) return;
        c.pend = c.pend.length > taken ? c.pend.slice(taken) : []; c.pendStored = true; c.pendLoaded = false;
        if (c.pend.length) { c.pend = [...list, ...c.pend]; c.pendLoaded = true; }
      };
      // SPILL_PARALLEL writes in flight, each doc's own write in order as before: one store round trip at a time (a
      // Worker-to-UI message each) held 2,500 cold docs' updates in the JS heap for seconds after a cold mount (KILL-05)
      const work = [...this.cold].filter(([, c]) => c.pend.length);
      let next = 0;
      const lane = async () => { while (next < work.length) { const [k, c] = work[next++]!; await one(k, c); } };
      await Promise.all(Array.from({ length: Math.min(SPILL_PARALLEL, work.length) }, lane));
      this.capCache();
    });
  }
  /** Snapshot bytes of every doc for a checkpoint bundle. Hot docs are exported; a cold doc is never hydrated (the cap
   *  of SPEC 4.3 item 3 holds on a committing device): its snapshot is used as is, or merged with its pending updates
   *  in a temporary LoroDoc that is freed after export. Cold state is read, never changed; a dropped update is reported. */
  async allSnapshots(): Promise<Array<[DocId, Uint8Array]>> {
    const out: Array<[DocId, Uint8Array]> = [];
    for (const id of this.ids()) {
      const k = hex(id);
      const e = this.docs.get(k);
      if (e) { out.push([id, e.doc.export({ mode: "snapshot" })]); continue; }
      const s = await this.serial(async () => {
        const c = this.cold.get(k);
        if (!c) { const h = this.docs.get(k); return h ? h.doc.export({ mode: "snapshot" }) : null; }
        return this.withCold(id, c, (d) => d.export({ mode: "snapshot" }));
      });
      if (s) out.push([id, s]);
    }
    return out;
  }
  /** cold docs holding queued remote updates that confirmed_vv counts but no reused-OpId check has seen yet */
  private unverified = new Set<string>();
  /** Run every unverified cold doc's queued updates through the reused-OpId guard in a temporary LoroDoc (freed
   *  after), so confirmed_vv drops what a device with the note open never counted (design-gate C18, C33, U1 on
   *  ea43c53: Bob, note cold, disputed Alice's honest checkpoint). A checkpoint check awaits it first. Read-only. */
  async verifyCold(): Promise<void> {
    for (const k of [...this.unverified]) {
      await this.serial(async () => {
        const c = this.cold.get(k); this.unverified.delete(k); if (!c) return;
        await this.withCold(unhex(k), c, () => null);
      });
    }
  }
  /** `f` over a cold doc's state (snapshot + queued updates; every drop reported) in a temporary LoroDoc; the bare
   *  snapshot when nothing is queued. Inside serial(). */
  private async withCold<T>(id: DocId, c: Cold, f: (d: LoroDoc) => T): Promise<T | Uint8Array | null> {
    const k = hex(id);
    const snap = c.snap ?? (c.snapStored && this.io ? await this.io.getSnap(k) : null);
    const pend = c.pendStored && !c.pendLoaded && this.io ? [...((await this.io.getPend(k)) ?? []), ...c.pend] : c.pend;
    this.unverified.delete(k);
    if (!pend.length) return snap;
    const d = new LoroDoc();
    try {
      if (snap && !guardImportBlob(snap)) d.import(snap);
      for (const raw of pend) { const { oh, u, ckpt } = unpackPend(raw); this.pendImport(d, id, oh, u, false, ckpt); }
      return f(d);
    } finally { d.free(); }
  }
  private localImport = false;
  /** Import an update made locally on a fork (disk ingest, repair, re-delete, agent edit) and send it: parts <= UPDATE_MAX (B18). */
  importLocal(id: DocId, update: Uint8Array) {
    const doc = this.get(id);
    const vv0 = vvOf(doc);
    this.localImport = true;
    try { doc.import(update); } finally { this.localImport = false; }
    const e = this.docs.get(hex(id))!;
    e.last = vvOf(doc).get(String(this.peer)) ?? e.last;
    if (update.length <= UPDATE_MAX) { this.hooks.localUpdate(id, update); return; }
    const end = decodeImportBlobMeta(update, false).partialEndVersionVector.toJSON() as Map<string, number>;
    for (const [p, c] of end) { const from = vv0.get(p) ?? 0; if (c > from) for (const part of splitExport(doc, BigInt(p), from, c)) this.hooks.localUpdate(id, part); }
  }
  /**
   * One Loro update holding the changes of several updates of this doc (outbox coalescing under the op bucket):
   * the union of their per-peer counter spans exported from the oplog. Null when the doc is not loaded, a span is
   * missing, or the result would pass UPDATE_MAX.
   */
  mergeUpdates(id: DocId, updates: Uint8Array[]): Uint8Array | null {
    const e = this.docs.get(hex(id)); if (!e) return null;
    const lo = new Map<string, number>(), hi = new Map<string, number>();
    try {
      for (const u of updates) {
        const m = decodeImportBlobMeta(u, false);
        for (const [p, c] of m.partialStartVersionVector.toJSON() as Map<string, number>) lo.set(p, Math.min(lo.get(p) ?? c, c));
        for (const [p, c] of m.partialEndVersionVector.toJSON() as Map<string, number>) hi.set(p, Math.max(hi.get(p) ?? c, c));
      }
      const have = vvOf(e.doc);
      const spans: Array<{ id: { peer: `${number}`; counter: number }; len: number }> = [];
      for (const [p, end] of hi) { const start = lo.get(p) ?? 0; if ((have.get(p) ?? 0) < end) return null; if (end > start) spans.push({ id: { peer: p as `${number}`, counter: start }, len: end - start }); }
      if (!spans.length) return null;
      const out = e.doc.export({ mode: "updates-in-range", spans });
      return out.length <= UPDATE_MAX ? out : null;
    } catch { return null; }
  }
  undo(id: DocId): UndoManager {
    const e = this.docs.get(hex(id)) ?? (this.get(id), this.docs.get(hex(id))!);
    if (!e.undo) e.undo = new UndoManager(e.doc, { mergeInterval: 500 });
    return e.undo;
  }
  index(): LoroDoc { return this.get(INDEX_DOC_ID); }
  tree(): LoroTree { return this.index().getTree("tree"); }
  /**
   * Import remote bytes. A remote change carrying our peer id above our own counter (a cloned device image, or our
   * own ops from before a crash that the store lost) makes us mint a new peer id before importing, so our next commit
   * never reuses an op id (4.2, 02 1.7). `own` marks our persisted snapshot, which sets our counter instead.
   * A cold doc (hydration cap) keeps the bytes as pending without loading the doc.
   * Returns true when a new peer id was minted.
   */
  /** Catch-up: many remote updates of one hot doc in a single Loro importBatch (500 one-by-one imports cost ~20x
   *  more). The peer-id check runs over the batch (own entries skip it, as in importRemote). Throws like import; the
   *  caller then retries the updates one by one (re-importing what landed is a no-op in Loro). */
  importRemoteBatch(id: DocId, updates: Array<{ update: Uint8Array; own: boolean; endVV?: Map<string, number>; meta?: ReturnType<typeof decodeImportBlobMeta> }>) {
    const e = this.docs.get(hex(id)); if (!e) throw new Error("importRemoteBatch on a cold doc");
    e.used = ++this.tick;
    // the peer-id collision check of importRemote, over the whole batch
    const me = String(this.peer); let end = 0;
    if (this.hooks.mintPeer) for (const u of updates) {
      if (u.own) continue;
      const m = u.endVV ?? (decodeImportBlobMeta(u.update, false).partialEndVersionVector.toJSON() as Map<string, number>);
      end = Math.max(end, m.get(me) ?? 0);
    }
    const clonedSelf = end > (vvOf(e.doc).get(me) ?? 0);
    if (clonedSelf) this.repeer(this.hooks.mintPeer!(this.peer));
    // U1: each entry is checked against the doc before the batch, so two entries that cover the same counters of
    // one peer could reuse an OpId with each other unseen; such a batch goes back to the one-by-one path, where each
    // entry is checked against the doc holding the entries before it
    const seen = new Map<string, Array<[number, number]>>();
    for (const u of updates) {
      for (const sp of u.meta ? metaSpans(u.meta) : headerSpans(u.update)) {
        const k = String(sp.peer), rs = seen.get(k) ?? [];
        if (rs.some(([f, t]) => sp.from < t && f < sp.to)) throw new Error("catch-up batch entries overlap: import one by one");
        rs.push([sp.from, sp.to]); seen.set(k, rs);
      }
      const bad = guardReusedOpIds(e.doc, u.update, u.meta);   // own entries too (U2)
      if (bad) throw new Error(`remote update rejected: ${bad}`);
    }
    e.doc.importBatch(updates.map((u) => u.update));
    e.last = vvOf(e.doc).get(String(this.peer)) ?? 0;
  }
  /** Local-update and change subscriptions of a hot doc. */
  private wire(e: Hot) {
    const doc = e.doc, id = e.id;
    // the change a commit is about to add (peer, first counter, length); the local-update callback that follows it
    // hands the span on when the oplog confirms it ends there
    let pend: { peer: string; counter: number; len: number } | null = null;
    const p = doc.subscribePreCommit((ev) => { const c = ev.changeMeta; pend = { peer: String(c.peer), counter: c.counter, len: c.length }; });
    const a = doc.subscribeLocalUpdates((u) => {
      const vv = vvOf(doc), own = vv.get(String(this.peer)) ?? 0;
      const c = pend; pend = null;
      if (u.length <= UPDATE_MAX) {
        const meta = c && c.len > 0 && vv.get(c.peer) === c.counter + c.len ? { start: new Map([[c.peer, c.counter]]), end: new Map([[c.peer, c.counter + c.len]]) } : undefined;
        this.hooks.localUpdate(id, u, meta);
      } else for (const part of splitExport(doc, this.peer, e.last, own)) this.hooks.localUpdate(id, part);
      e.last = own;
    });
    const b = doc.subscribe((ev) => { this.onEvents?.(doc, ev); if (ev.by !== "local") this.hooks.changed(id, this.localImport ? "localImport" : ev.by); });
    e.unsub = () => { p(); a(); b(); };
  }
  /** A checkpoint snapshot into a hot doc. Loro builds a full-state change event for every import into a doc that has
   *  ever been subscribed, unsubscribing does not stop it (2,550-node index: 0.5 ms fresh, 1,006 ms after subscribe
   *  and unsubscribe, past the 300 ms decode watchdog). So an unpinned doc without an UndoManager (nothing outside
   *  DocSet holds it) is rebuilt: a fresh LoroDoc takes its state and the snapshot, then gets the subscriptions, and one
   *  change notice follows after the watched import has returned. A bound doc keeps the subscribed import. */
  importSnapshot(id: DocId, snap: Uint8Array, keyHex?: string): boolean {
    const k = hex(id), e = this.docs.get(k);
    if (!e || e.pins > 0 || e.undo) return this.importRemote(id, snap, false, keyHex, undefined, undefined, true);
    const old = e.doc; old.commit();
    const fresh = new LoroDoc(); fresh.setPeerId(this.peer);
    if (vvOf(old).size > 0) fresh.import(old.export({ mode: "snapshot" }));
    e.unsub?.(); e.unsub = undefined; e.doc = fresh; dropShadow(e); this.onDrop?.(k);
    try { return this.importRemote(id, snap, false, keyHex, undefined, undefined, true); }
    finally {
      roots(fresh, k);
      this.wire(e);
      old.free();                                           // reader 15: the replaced doc's WASM memory goes back
      queueMicrotask(() => this.hooks.changed(id, "import"));
    }
  }
  /** Rebuild a hot, unbound doc at version `vv` (a fork that keeps every change inside it): the drop of redundant
   *  never-sent offline batches (SPEC 6.6). False when the doc is cold or has an UndoManager; the caller checks that no
   *  editor is bound (DiskPeer's own pin holds the entry, not the LoroDoc). */
  rebuildAt(id: DocId, vv: Map<string, number>): boolean {
    const k = hex(id), e = this.docs.get(k);
    if (!e || e.undo) return false;
    const old = e.doc; old.commit();
    const V = (old.oplogVersion().constructor as unknown as { parseJSON(m: Map<string, number>): unknown }).parseJSON(vv);
    const fresh = old.forkAt(old.vvToFrontiers(V as never)); fresh.setPeerId(this.peer);
    roots(fresh, k);
    e.unsub?.(); e.unsub = undefined; e.doc = fresh; dropShadow(e); old.free(); this.onDrop?.(k);
    e.last = vvOf(fresh).get(String(this.peer)) ?? 0;
    this.wire(e);
    queueMicrotask(() => this.hooks.changed(id, "import"));
    return true;
  }
  importRemote(id: DocId, update: Uint8Array, own = false, opHashHex?: string, endVV?: Map<string, number>, meta?: ReturnType<typeof decodeImportBlobMeta>, ckpt = false) {
    const k = hex(id);
    const isNew = !this.docs.has(k) && !this.cold.has(k);
    // a doc first seen from remote starts cold: nothing reads it until disk, an editor or an agent asks (ADR-04)
    if (isNew && !PIN.has(k) && this.io) this.cold.set(k, { snap: null, snapStored: false, pend: [], pendStored: false, pendLoaded: false, empty: true, used: ++this.tick });
    const c = this.cold.get(k);
    if (c) {
      // a cold doc imports nothing: bound the bytes by their header, keep them (flag byte: own) for hydration
      if (!endVV) {
        const m = decodeImportBlobMeta(update, false);
        const bad = guardImportMeta(m, update.length);
        if (bad) throw new Error(`remote update rejected: ${bad}`);
      }
      c.pend.push(packPend(update, own, opHashHex, ckpt)); c.empty = false; c.used = ++this.tick;
      if (opHashHex && !ckpt) this.unverified.add(k);         // counted in confirmed_vv already: checked by verifyCold
      this.hooks.changed(id, "import");
      return false;
    }
    const me = String(this.peer);
    let end = 0, mine = false;
    if (!own && this.hooks.mintPeer) {
      try { const m = endVV ?? (decodeImportBlobMeta(update, false).partialEndVersionVector.toJSON() as Map<string, number>); mine = m.has(me); end = m.get(me) ?? 0; } catch (e) { trap(e); end = 0; }
    }
    const doc = this.get(id);
    const before = vvOf(doc).get(me) ?? 0;
    let minted = false;
    const clonedSelf = end > before;
    if (clonedSelf) { this.repeer(this.hooks.mintPeer!(this.peer)); minted = true; }
    try {
      const bad = guardReusedOpIds(doc, update, meta);   // the room's decode (KILL-12); own entries too (U2)
      if (bad) throw new Error(`remote update rejected: ${bad}`);
      doc.import(update);
    }
    catch (err) {
      // the same op ids with other content (a clone at the same counter): those ops cannot merge; leave the id behind
      if (mine && !minted && this.hooks.mintPeer && this.peer === BigInt(me)) this.repeer(this.hooks.mintPeer(this.peer));
      throw err;
    }
    const e = this.docs.get(k)!;
    e.last = vvOf(doc).get(String(this.peer)) ?? 0;
    return minted;
  }
  /** Switch every doc of this share to a new peer id (after a collision). */
  repeer(peer: bigint) {
    this.peer = peer;
    for (const e of this.docs.values()) { e.doc.commit(); e.doc.setPeerId(peer); e.last = vvOf(e.doc).get(String(peer)) ?? 0; }
  }
  /** Snapshots of the hydrated docs (cold docs are in the store or spilled by spill()). */
  snapshots(tag = ""): Array<[DocId, Uint8Array]> {
    this.freeRetired();
    // only docs whose oplog moved since their last export (or whose pending store copy must be replaced): a share with
    // thousands of hot docs would otherwise re-export every one on every persist tick
    const out: Array<[DocId, Uint8Array]> = [];
    for (const [k, e] of this.docs) {
      const v = tag + JSON.stringify([...vvOf(e.doc)]);
      if (v === e.saved && !this.dirtyPend.has(k)) continue;
      const snap = this.taken(k, this.exportSnap(k, e));
      out.push([e.id, snap]); e.saved = v;
    }
    return out;
  }
  private snapGen = 0;
  private latestGen = new Map<string, number>();
  private genOf = new WeakMap<Uint8Array, number>();
  private taken(k: string, snap: Uint8Array): Uint8Array { const g = ++this.snapGen; this.latestGen.set(k, g); this.genOf.set(snap, g); return snap; }
  /** True when `snap` (from snapshots() or an eviction) is the newest one taken of this doc: a store write of an older
   *  one, still queued, must not land over a newer one (plain 11). */
  isLatestSnapshot(id: DocId, snap: Uint8Array): boolean { const g = this.genOf.get(snap); return g !== undefined && this.latestGen.get(hex(id)) === g; }
  /** Rebuild a hot doc from a snapshot of itself, which returns what Loro kept per export. Only a doc nothing outside
   *  DocSet holds: not the index or policy doc (the engine keeps their containers), not pinned (a bound editor or the
   *  disk peer), no UndoManager. Same oplog, same peer, same counter: no change notice. */
  private exportSnap(k: string, e: Hot): Uint8Array {
    if (!e.shadow) {
      const snap = e.doc.export({ mode: "snapshot" });
      e.exports = (e.exports ?? 0) + 1;
      if (e.exports >= RENEW_EXPORTS && !this.renew(k, e, snap)) { e.shadow = fromSnap(snap); e.shadowN = 0; }
      return snap;
    }
    // the shadow holds a prefix of the doc's oplog (dropped whenever the doc is replaced): the rest goes over as an update
    const sh = e.shadow;
    sh.import(withVV(sh, (from) => e.doc.export({ mode: "update", from })));
    const snap = sh.export({ mode: "snapshot" });
    if (this.renew(k, e, snap)) dropShadow(e);              // unbound since: the doc itself is rebuilt, the shadow goes
    else if (++e.shadowN! >= RENEW_EXPORTS) { sh.free(); e.shadow = fromSnap(snap); e.shadowN = 0; }
    return snap;
  }
  private renew(k: string, e: Hot, snap: Uint8Array): boolean {
    if (PIN.has(k) || e.pins > 0 || e.undo) return false;
    const old = e.doc;
    const fresh = new LoroDoc(); fresh.setPeerId(this.peer);
    fresh.import(snap);
    roots(fresh, k);
    e.unsub?.(); e.unsub = undefined; e.doc = fresh; e.exports = 0;
    this.wire(e);
    this.retired.push(old);
    return true;
  }
  /** Docs replaced by renew(), freed at the next persist pass rather than at once: freeing the old doc inside the pass
   *  that replaced it made Loro panic "counter should be continuous" in a later import (AKILL-04 25,000 agentEdit arm,
   *  2026-11-30: panic with the free at once; 3 runs without it, or deferred to the next pass, all pass). */
  private retired: LoroDoc[] = [];
  private freeRetired() { for (const d of this.retired.splice(0)) d.free(); }
  text(id: DocId): string { return this.get(id).getText("body").toString(); }
  frontiers(id: DocId): Frontiers { return toFrontiers(this.get(id).frontiers()); }
  free() { this.freeRetired(); for (const [k, e] of this.docs) { e.undo?.free(); dropShadow(e); e.doc.free(); this.onDrop?.(k); } this.docs.clear(); this.cold.clear(); }
}
function fromSnap(snap: Uint8Array): LoroDoc { const d = new LoroDoc(); d.import(snap); return d; }
function dropShadow(e: Hot) { e.shadow?.free(); e.shadow = undefined; e.exports = 0; }
const IDX = hex(INDEX_DOC_ID);
/** the policy doc (UNIFIED-SPEC 2.6) is pinned like the index doc: never cold, never evicted */
const POL = hex(POLICY_DOC_ID);
const PIN = new Set([IDX, POL]);
/** Create a doc's root containers. The handles are freed here: a container handle keeps its LoroDoc's WASM memory
 *  after doc.free() until the JS GC finalizes the handle, so a replaced or evicted doc stayed resident. */
function roots(doc: LoroDoc, k: string) {
  const hs = k === IDX ? [doc.getTree("tree"), doc.getMap("roster"), doc.getMap("blobs"), doc.getMap("meta")]
    : k === POL ? [doc.getMap("agents"), doc.getMap("conf")]
    : [doc.getText("body"), doc.getMap("fm"), doc.getMap("meta"), doc.getMap("proposals")];
  for (const h of hs) (h as { free?: () => void }).free?.();
}
