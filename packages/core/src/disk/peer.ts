// Disk-as-a-Peer (SPEC 6.1 to 6.10, 02 2.4 to 2.14): one state machine per (device, file).
// Classification is by content hash only. Every write is a compare-and-swap through DiskPort.process with a
// write-ahead stamp and a crash intent; every byte replaced that is not a known projection goes to the attic.
import { decodeImportBlobMeta, type LoroDoc } from "loro-crdt";
import type { ClockPort, DiskPort, DocId, FileSyncState, StorePort } from "../ports.js";
import * as C from "../crypto/index.js";
import { A, hasC0OrDel, hex, unhex, utf8 } from "../util/bytes.js";
import { diffAlgo1 } from "./algo1.js";
import { ALGO, ingestText, opaqueReason, parsesAs, projectText, utf8Strict } from "./project.js";
import { isStructured, sameStructured } from "../doc/structured.js";
import { csvDupKeys } from "../doc/csv.js";
import { ScratchBag, withFork } from "../doc/scratch.js";
import { buildRedeletes, buildRepair, contains, diskBatches, diskOnlyFrom, findDoubleImports, frToJson, fromLoroFr, toLoroFr, type Fr } from "./repair.js";
import { vvAt, vvOf } from "../doc/vv.js";
import { artifactName, ignoredByDefault } from "../doc/ignore.js";

/** projections of past versions kept per disk peer (LRU) */
export const PROJ_CACHE = 32;
/** P0-8: a rename onto an editor artifact name holds the old path this long for the file to come back (safe-write) */
export const SAFE_WRITE_MS = 1000;
export const SETTLE_MS = 300, HOLD_MAX = 10_000, HOLD_MAX_DUAL = 60_000, FLUSH_MS = 1000, FLUSH_MAX = 5000, RING = 16, ONE_SHOT_BUDGET = 5000;
export const BATCH_MS = 2000, GOV_BASE = 2000, GOV_MAX = 300_000, GOV_TRIPS = 6, GOV_RESET = 600_000;
export const ATTIC_CAP = 256 * 1024 * 1024, ATTIC_DAYS = 30;
/** AINV-04 inbound breaker window and limits (UNIFIED-SPEC 6.1) */
export const WIPE_MS = 60_000, WIPE_ZERO = 5;
export const CANARY_RE = /(^|\/)\.obmp-canary-[0-9a-f]{16}\.md$/;
/** P0-8: the middle name of a case-only rename on a case-insensitive volume (Note.md -> .obmp-case-<hex>-note.md ->
 *  note.md). Its events are this device's own; a scan that finds one (a crash between the two hops) ends the hop. */
/** P0-8: text files synced whole, like attachments: Excalidraw drawings keep their scene in one compressed-json line */
export const WHOLE_FILE_RE = /\.excalidraw\.md$/i;
export const CASE_TMP_RE = /(^|\/)\.obmp-case-[0-9a-f]{8}-([^/]+)$/;

export interface Shadow { path: string; F_w: Fr; H_w: string; size: number; mtimeNs: string; gen: number; ring: Array<[string, Fr]>; draft?: string; oneShotPeers: number; blob?: string; stale?: boolean }
/** An attachment: tree node meta `blob` = dedup key hex into index `blobs` (SPEC 4.2, 5.12). */
export interface BlobRef { key: string; blobId: Uint8Array; cek: Uint8Array; size: number; chunkCount: number; rootHash: Uint8Array; mime: string }
export const BLOB_RETRY_MS = 2000, BLOB_RETRY_MAX = 300_000;
export interface StampSeen { h: string; fr: Fr; device: string; own: boolean }

export interface DiskHost {
  disk: DiskPort; clock: ClockPort; store: StorePort; room: string; deviceName: string; kind: "note" | "folder"; rootPath: string;
  doc(id: DocId): LoroDoc;
  /** hydration cap (ADR-04): load a cold doc's bytes, pin it while in use, check emptiness without loading */
  ensure?(id: DocId): Promise<void>; pin?(id: DocId): void; unpin?(id: DocId): void; isEmpty?(id: DocId): boolean;
  /** how many docs disk work may hold loaded at once */
  readonly slots?: number;
  /** share-relative path -> doc id; create a tree node (file) when `create` */
  resolve(rel: string, create: boolean): DocId | null;
  /** projected share-relative path of a doc, or undefined if not in the live tree */
  relOf(id: DocId): string | undefined;
  /** every live file of the tree: share-relative projected path and doc id */
  treeFiles(): Array<{ rel: string; id: DocId }>;
  treeMove(id: DocId, rel: string): void;
  /** A folder renamed or moved on disk; false when oldRel names no folder of the share. */
  treeMoveFolder?(oldRel: string, rel: string): boolean;
  treeTrash(id: DocId): void;
  /** P0-1: the share root itself (or a folder above it) was renamed or moved on disk; `rootPath` reads the new root after */
  rootMoved?(newRoot: string): void;
  isBound(id: DocId): boolean;
  reachable(): boolean; caughtUp(): boolean;
  publishStamp(id: DocId, h128: Uint8Array, fr: Fr): void;
  /** import an update produced locally from a fork (ingest, repair, re-delete) and send it to the relay */
  importLocal(id: DocId, update: Uint8Array): void;
  /** never-sent kind-1 outbox ops of a doc in order; drop some; rebuild a doc at a version (SPEC 6.6 offline drop) */
  unsentFor?(id: DocId): Array<{ opId: Uint8Array; update: Uint8Array }>;
  dropUnsent?(opIds: Uint8Array[]): Promise<void>;
  rebuildAt?(id: DocId, vv: Map<string, number>): boolean;
  alert(code: string, detail: string, path?: string): void;
  stablePeer: bigint;
  /** this device's cap is an agent cap (agents never use derived peers, 2.5.1) */
  agentCap?: boolean;
  /** a peer bound to this cap that is safe to write with on `fork` (fork rule: its counter is current at `head`) */
  forkPeer(fork: LoroDoc, head: LoroDoc): Promise<bigint>;
  blobRef(id: DocId): BlobRef | null;
  /** keyed BLAKE3 dedup key hex of plaintext, null before the index doc carries K_dedup */
  blobKey(bytes: Uint8Array): string | null;
  /** encrypt, upload, record the manifest in index `blobs` and the ref on the node; resolves to the dedup key */
  uploadBlob(id: DocId, rel: string, bytes: Uint8Array): Promise<string>;
  /** fetch and verify; throws with no side effect on any failed check */
  downloadBlob(ref: BlobRef, unverified?: boolean): Promise<Uint8Array>;
  /** test hook (null arms in mutants.test.ts): disable parts of the defence */
  mutant?: Partial<Record<"headDiff" | "randomPeer" | "noStamps" | "noCas" | "noRedelete" | "deleteCreateRename" | "noMassGuard" | "noIntent" | "noMatGate" | "noBlobVerify" | "noPathJail" | "noInboundWipeGuard" | "directCaseRename" | "noSafeWrite" | "noEvictGuard", boolean>>;
}

interface FileRt { state: FileSyncState; settleT: unknown; flushT: unknown; flushFirst: number; holdT: unknown; gen: number; gov: { hist: Array<{ h: string; remoteBefore: number }>; delay: number; trips: number; last: number }; remoteSeq: number; blobFails?: number; echo?: boolean }

const H = (b: Uint8Array) => hex(C.H128(b));
const enc = (x: unknown) => A(JSON.stringify(x, (_k, v: unknown) => (typeof v === "bigint" ? `${v}n` : v)));
const decJ = <T>(b: Uint8Array): T => JSON.parse(utf8(b), (_k, v: unknown) => (typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)) as T;
const frKey = (f: Fr) => f.map(([p, c]) => `${p}:${c}`).join(",");
const eqBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const vvSum = (d: LoroDoc, f: Fr) => { let s = 0; for (const [, c] of vvAt(d, toLoroFr(f))) s += c; return s; };

export class DiskPeer {
  h: DiskHost;
  shadows = new Map<string, Shadow>();
  rt = new Map<string, FileRt>();
  stamps = new Map<string, StampSeen[]>();
  detached: string | null = null;
  dual = false;
  canary = "";
  stats = { writes: 0, ingests: 0, conflicts: 0, treeDeletes: 0, dropped: 0, held: 0 };
  /** docs whose remote trash or truncation the inbound breaker kept off the disk (AINV-04) */
  wipeHeld = new Set<string>();
  /** P0-4: local deletes past the mass-delete guard, held unsent until shareDeletes() or undoDeletes() (relative paths) */
  heldDel = new Set<string>();
  private wipe = { at: [] as Array<{ t: number; kind: "trash" | "zero" | "shrink"; bytes: number }>, trippedAt: 0 };
  private delBatch: { t: unknown; paths: Set<string>; creates: Set<string> } | null = null;
  private ownWrites = new Set<string>();
  private scanning = false;
  private stopWatch: (() => void) | null = null;
  constructor(h: DiskHost) { this.h = h; }

  /** Every disk path stays under the share root: a relative path whose segment is empty, ".", "..", or holds "\\",
   *  NUL or a control character is refused (the projection never makes one; this is the last guard). */
  abs(rel: string) {
    if (this.h.kind === "note") return this.h.rootPath;
    if (!this.h.mutant?.noPathJail && rel.split("/").some((g) => g === "" || g === "." || g === ".." || g.includes("\\") || hasC0OrDel(g))) throw new Error(`refused path outside the share root: ${JSON.stringify(rel)}`);
    if (this.hidden(rel)) throw new Error(`refused default-ignored path: ${JSON.stringify(rel)}`);
    return `${this.h.rootPath}/${rel}`;
  }
  /** C32: a default-ignored path (.git/, .obsidian/, keys, .env*) in a folder share never reaches this disk: honest
   *  clients never share one, so it came from a dishonest peer (a planted .git/hooks script runs on the next git call) */
  hidden(rel: string): boolean {
    return this.h.kind === "folder" && !this.h.mutant?.noPathJail && ignoredByDefault(rel);
  }
  rel(abs: string): string | null {
    if (this.h.kind === "note") return abs === this.h.rootPath ? abs.slice(abs.lastIndexOf("/") + 1) : null;
    return abs.startsWith(this.h.rootPath + "/") ? abs.slice(this.h.rootPath.length + 1) : null;
  }
  private r(id: DocId): FileRt {
    const k = hex(id); let x = this.rt.get(k);
    if (!x) { x = { state: "CLEAN", settleT: null, flushT: null, flushFirst: 0, holdT: null, gen: 0, gov: { hist: [], delay: 0, trips: 0, last: 0 }, remoteSeq: 0 }; this.rt.set(k, x); }
    return x;
  }
  /** 6.8 item 2: a file whose doc is not hydrated (empty version vector) and never reached disk is never "Synced". */
  state(id: DocId): FileSyncState {
    if (this.detached) return "DETACHED";
    const st = this.r(id).state;
    if (st === "CLEAN" && !this.shadows.has(hex(id)) && !this.h.blobRef(id) && this.vvEmpty(id)) return "BEHIND";
    return st;
  }

  // ---------- persistence ----------
  private async sput(store: string, key: string, v: Uint8Array) { try { await this.h.store.put(store, key, v); } catch (e) { if ((e as Error).name !== "InvalidStateError") throw e; await this.h.store.reopen(); await this.h.store.put(store, key, v); } }
  private async sget(store: string, key: string) { try { return await this.h.store.get(store, key); } catch (e) { if ((e as Error).name !== "InvalidStateError") throw e; await this.h.store.reopen(); return this.h.store.get(store, key); } }
  private async sdel(store: string, key: string) { try { await this.h.store.del(store, key); } catch (e) { if ((e as Error).name !== "InvalidStateError") throw e; await this.h.store.reopen(); await this.h.store.del(store, key); } }
  private skey(id: DocId) { return `${this.h.room}:${hex(id)}`; }
  async saveShadow(id: DocId) { const s = this.shadows.get(hex(id)); if (s) await this.sput("shadow", this.skey(id), enc(s)); }
  async loadShadows(ids: DocId[]) {
    for (const id of ids) { const b = await this.sget("shadow", this.skey(id)).catch(() => null); if (b) this.shadows.set(hex(id), decJ<Shadow>(b)); }
    const ix = await this.sget("shadow", `${this.h.room}:index`).catch(() => null);
    if (ix) for (const k of decJ<string[]>(ix)) if (!this.shadows.has(k)) { const b = await this.sget("shadow", `${this.h.room}:${k}`).catch(() => null); if (b) this.shadows.set(k, decJ<Shadow>(b)); }
  }
  private async saveIndex() { await this.sput("shadow", `${this.h.room}:index`, enc([...this.shadows.keys()])).catch(() => undefined); }
  async attic(bytes: Uint8Array) {
    const k = hex(C.blake3(bytes));
    const ixB = await this.sget("attic", `${this.h.room}:index`).catch(() => null);
    let ix = ixB ? decJ<Array<[string, number, number]>>(ixB) : [];
    if (ix.some((e) => e[0] === k)) return;
    const now = this.h.clock.now();
    ix.push([k, bytes.length, now]);
    ix = ix.filter((e) => now - e[2] < ATTIC_DAYS * 86_400_000);
    let total = ix.reduce((s, e) => s + e[1], 0);
    while (total > ATTIC_CAP && ix.length > 1) { const old = ix.shift()!; total -= old[1]; await this.sdel("attic", `${this.h.room}:${old[0]}`).catch(() => undefined); }
    await this.sput("attic", `${this.h.room}:${k}`, bytes); await this.sput("attic", `${this.h.room}:index`, enc(ix));
  }

  // ---------- projection helpers ----------
  head(id: DocId): Fr { return fromLoroFr(this.h.doc(id).frontiers()); }
  projectAt(id: DocId, rel: string, fr: Fr | null): string {
    const d = this.h.doc(id);
    if (!fr) return projectText(d, rel);
    // a version's projection never changes: stamp checks re-projected the same few versions about 6 times per edit,
    // each a fork of the doc that Loro keeps part of (LOAD-01)
    const ck = `${hex(id)}|${rel}|${frKey(fr)}`;
    const hit = this.projCache.get(ck);
    if (hit !== undefined) { this.projCache.delete(ck); this.projCache.set(ck, hit); return hit; }
    const t = withFork(d, toLoroFr(fr), (f) => projectText(f, rel));
    this.projCache.set(ck, t);
    if (this.projCache.size > PROJ_CACHE) this.projCache.delete(this.projCache.keys().next().value!);
    return t;
  }
  private projCache = new Map<string, string>();
  private vvEmpty(id: DocId) { return this.h.isEmpty ? this.h.isEmpty(id) : (this.h.doc(id).oplogVersion().toJSON() as Map<string, number>).size === 0; }
  // hydration cap: disk work on a doc holds it loaded and pinned; at most `slots` docs at once (ADR-04)
  private held = new Map<string, number>(); private slotsUsed = 0; private slotWait: Array<() => void> = [];
  private async withDoc<T>(id: DocId, f: () => Promise<T>): Promise<T> {
    const k = hex(id);
    if (!this.held.has(k)) { const lim = this.h.slots ?? Infinity; while (this.slotsUsed >= lim && !this.held.has(k)) await new Promise<void>((r) => this.slotWait.push(r)); }
    const n = this.held.get(k) ?? 0;
    if (n === 0) this.slotsUsed++;
    this.held.set(k, n + 1);
    let pinned = false;
    try {
      if (this.h.ensure) { await this.h.ensure(id); this.h.doc(id); this.h.pin?.(id); pinned = true; }
      return await f();
    } finally {
      if (pinned) this.h.unpin?.(id);
      const m = (this.held.get(k) ?? 1) - 1;
      if (m) this.held.set(k, m); else { this.held.delete(k); this.slotsUsed--; this.slotWait.shift()?.(); }
    }
  }

  // ---------- stamps (6.5, ADR-13) ----------
  onStamp(docId: DocId, h128: Uint8Array, fr: Fr, deviceTag: Uint8Array, own: boolean) {
    if (this.h.mutant?.noStamps) return;
    const k = hex(docId); const list = this.stamps.get(k) ?? [];
    const dev = hex(deviceTag);
    list.push({ h: hex(h128), fr, device: dev, own });
    const mine = list.filter((s) => s.device === dev);
    if (mine.length > 4) list.splice(list.indexOf(mine[0]), 1);
    this.stamps.set(k, list);
    if (!own) void this.withDoc(docId, async () => this.detectRedundant(docId)).catch((e) => this.h.alert("DISK_REPAIR_FAILED", String((e as Error)?.message ?? e)));
  }
  /** Stamps are self-verifying: accept (h, v) only if v is in the head and H128(project(v)) == h. */
  private stampMatch(id: DocId, rel: string, h: string): StampSeen | null {
    for (const s of [...(this.stamps.get(hex(id)) ?? [])].reverse()) if (s.h === h && contains(this.h.doc(id), s.fr) && H(A(this.projectAt(id, rel, s.fr))) === h) return s;
    return null;
  }
  /** ADR-13 self-verification on every path that acts on a stamp: H128(project(fr)) == h (design-gate R5, plain 2) */
  private stampTrue(id: DocId, s: StampSeen): boolean {
    const rel = this.h.relOf(id); if (!rel) return false;
    try { return H(A(this.projectAt(id, rel, s.fr))) === s.h; } catch { return false; }
  }
  private publish(id: DocId, h: string, fr: Fr) {
    if (this.h.mutant?.noStamps) return;
    this.h.publishStamp(id, unhex(h), fr);
  }

  // ---------- disk events ----------
  start() {
    if (this.stopWatch) return;
    this.stopWatch = this.h.disk.watch((ev) => { try { this.onEvent(ev); } catch (e) { this.h.alert("DISK_EVENT_FAILED", String((e as Error)?.message ?? e)); } });
  }
  stop() { this.stopWatch?.(); this.stopWatch = null; for (const t of this.repairT.values()) this.h.clock.clearTimeout(t); this.repairT.clear(); for (const x of this.rt.values()) for (const t of [x.settleT, x.flushT, x.holdT]) if (t) this.h.clock.clearTimeout(t); }

  /** the last root move: the per-file renames Obsidian fires after a folder rename are that move, already applied */
  private moved: { from: string; to: string } | null = null;
  onEvent(ev: { kind: "create" | "modify" | "delete" | "rename"; path: string; oldPath?: string }) {
    if (ev.kind === "rename" && ev.oldPath && this.h.rootMoved) {
      const root = this.h.rootPath, old = ev.oldPath;
      if (old === root || root.startsWith(old + "/")) {
        const to = ev.path + root.slice(old.length);
        this.moved = { from: root, to };
        this.h.rootMoved(to);
        // a note share's one shadow is named by the note's file name, which a rename changes
        if (this.h.kind === "note") { const nm = to.slice(to.lastIndexOf("/") + 1); for (const [k, sh] of this.shadows) if (sh.path !== nm) { sh.path = nm; void this.saveShadow(unhex(k)); } }
        return;
      }
      const m = this.moved;
      if (m && (old === m.from || old.startsWith(m.from + "/")) && ev.path === m.to + old.slice(m.from.length)) return;
    }
    if (this.h.kind === "folder" && ev.path === this.h.rootPath && ev.kind === "delete") { this.trip("share root is missing"); return; }
    const rel = this.rel(ev.path);
    if (rel === null && !(ev.kind === "rename" && ev.oldPath && this.rel(ev.oldPath) !== null)) return;
    if (rel !== null && CANARY_RE.test(rel)) { if (ev.kind !== "delete") this.foreignCanary(rel); return; }
    if ((rel !== null && CASE_TMP_RE.test(rel)) || (ev.oldPath && CASE_TMP_RE.test(ev.oldPath))) return;   // P0-8: own case hop
    if (!this.h.mutant?.noEvictGuard && this.h.kind === "folder" && rel !== null) {
      // P0-8 iCloud eviction: ".Name.md.icloud" appearing (created, or Name.md renamed onto it) means Name.md was
      // evicted, not deleted; the placeholder going away with Name.md back is a download
      const of = this.placeholderOf(rel);
      if (of !== null && ev.kind !== "delete") { if (this.h.resolve(of, false)) this.evict(of); return; }
      if (of !== null) return;
      if ((ev.kind === "create" || ev.kind === "modify" || ev.kind === "rename") && this.evicted.has(rel)) this.evicted.delete(rel);
    }
    if (!this.h.mutant?.noSafeWrite && this.h.kind === "folder") {
      // P0-8 safe-write: a rename onto an artifact name (a.md -> a.md~, b.md -> b.md___jb_old___) holds the old path;
      // a file back there within SAFE_WRITE_MS is an edit of the same doc, otherwise the delete goes through
      const oldRel = ev.oldPath ? this.rel(ev.oldPath) : null;
      if (ev.kind === "rename" && oldRel !== null && rel !== null && artifactName(rel) && !artifactName(oldRel)) {
        if (!this.h.resolve(oldRel, false)) return;
        const t0 = this.safeWrite.get(oldRel); if (t0) this.h.clock.clearTimeout(t0);
        this.safeWrite.set(oldRel, this.h.clock.setTimeout(() => {
          this.safeWrite.delete(oldRel);
          void this.h.disk.read(this.abs(oldRel)).then((b) => { if (b === null && !this.detached) this.queueDelete(oldRel); }).catch(() => undefined);
        }, SAFE_WRITE_MS));
        return;
      }
      if (rel !== null && artifactName(rel)) return;                          // an artifact itself: never shared
      if (ev.kind === "rename" && oldRel !== null && artifactName(oldRel)) {  // a temp renamed onto the name
        if (rel === null) return;
        this.endSafeWrite(rel); this.settle(rel); return;
      }
      if (rel !== null && (ev.kind === "create" || ev.kind === "modify")) this.endSafeWrite(rel);
    }
    if (this.detached) return;
    if (ev.kind === "delete") { if (!this.h.resolve(rel!, false)) return; return this.queueDelete(rel!); }   // no live node: our own remote trash
    if (ev.kind === "rename" && ev.oldPath) {
      const oldRel = this.rel(ev.oldPath); if (oldRel === null) { if (rel) this.settle(rel); return; }
      if (rel !== null && this.h.treeMoveFolder?.(oldRel, rel)) {
        // the files under it moved with it on disk: their shadows follow, so a later remote move is applied from here
        for (const [k, sh] of this.shadows) if (sh.path.startsWith(oldRel + "/")) { sh.path = rel + sh.path.slice(oldRel.length); void this.saveShadow(unhex(k)); }
        return;
      }
      const id = this.h.resolve(oldRel, false);
      if (!id) { if (rel) this.settle(rel); return; }
      if (rel === null) { this.queueDelete(oldRel); return; }
      const sh = this.shadows.get(hex(id)); if (sh) { sh.path = rel; void this.saveShadow(id); }
      if (this.h.relOf(id) !== rel) { this.h.treeMove(id, rel); void this.toProjected(id, rel).then((p) => { if (sh && p !== rel) { sh.path = p; void this.saveShadow(id); } }); }
      return;
    }
    if (ev.kind === "create" && this.delBatch) this.delBatch.creates.add(rel!);
    this.settle(rel!);
  }
  /** A local create or move whose name collides on this device (or holds an illegal character) projects under
   *  another name (SPEC 7.4): the file is renamed on disk at once, so disk and projection agree. */
  private async toProjected(id: DocId, rel: string): Promise<string> {
    const p = this.h.relOf(id);
    if (p === undefined || p === rel || CANARY_RE.test(rel)) return rel;
    if (await this.h.disk.read(this.abs(p))) return rel;
    try { await this.renameDisk(rel, p); return p; } catch { return rel; }
  }
  /** DiskPort.rename, and on a case-insensitive volume a rename that changes only case (or NFC/NFD spelling) takes a
   *  hop through a temp name: the volume holds one slot for both names, so a direct rename meets "destination
   *  exists" (Obsidian's Vault.rename) or is a no-op that keeps the old spelling. */
  /** P0-8: notes whose bytes iCloud (or another provider) evicted on this device: nothing sent, nothing written */
  evicted = new Set<string>();
  /** "Notes/.n0.md.icloud" -> "Notes/n0.md"; null for any other name */
  placeholderOf(rel: string): string | null {
    const i = rel.lastIndexOf("/") + 1, m = /^\.(.+)\.icloud$/.exec(rel.slice(i));
    return m ? rel.slice(0, i) + m[1] : null;
  }
  placeholder(rel: string) { const i = rel.lastIndexOf("/") + 1; return `${rel.slice(0, i)}.${rel.slice(i)}.icloud`; }
  private evict(rel: string) {
    this.evicted.add(rel);
    this.delBatch?.paths.delete(rel); this.heldDel.delete(rel); this.endSafeWrite(rel);
    const id = this.h.resolve(rel, false); if (!id) return;
    const x = this.r(id); for (const k of ["settleT", "flushT"] as const) if (x[k]) { this.h.clock.clearTimeout(x[k]); x[k] = null; }
  }
  /** a missing note whose placeholder is on disk is evicted, not deleted */
  private async isEvicted(rel: string): Promise<boolean> {
    if (this.evicted.has(rel)) return true;
    if (this.h.mutant?.noEvictGuard || this.h.kind !== "folder") return false;
    if (await this.h.disk.read(this.abs(this.placeholder(rel))).catch(() => null)) { this.evict(rel); return true; }
    return false;
  }
  private safeWrite = new Map<string, unknown>();
  private endSafeWrite(rel: string) { const t = this.safeWrite.get(rel); if (t !== undefined) { this.h.clock.clearTimeout(t); this.safeWrite.delete(rel); } }
  /** two spellings of one file on this volume (case or NFC/NFD apart on a case-insensitive volume) */
  sameSlot(a: string, b: string) { return a !== b && !!this.h.disk.caseInsensitive && a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase(); }
  async renameDisk(fromRel: string, toRel: string) {
    if (!this.sameSlot(fromRel, toRel) || this.h.mutant?.directCaseRename) return this.h.disk.rename(this.abs(fromRel), this.abs(toRel));
    const i = toRel.lastIndexOf("/");
    const tmp = `${toRel.slice(0, i + 1)}.obmp-case-${hex(C.H128(A(`${fromRel}\u0000${this.h.clock.now()}`)).slice(0, 4))}-${toRel.slice(i + 1)}`;
    await this.h.disk.rename(this.abs(fromRel), this.abs(tmp));
    try { await this.h.disk.rename(this.abs(tmp), this.abs(toRel)); } catch (e) { await this.h.disk.rename(this.abs(tmp), this.abs(fromRel)).catch(() => undefined); throw e; }
  }
  private settle(rel: string) {
    const id = this.h.resolve(rel, false);
    const key = id ? hex(id) : `new:${rel}`;
    const x = id ? this.r(id) : (this.rt.get(key) ?? (this.rt.set(key, { state: "SETTLING", settleT: null, flushT: null, flushFirst: 0, holdT: null, gen: 0, gov: { hist: [], delay: 0, trips: 0, last: 0 }, remoteSeq: 0 }), this.rt.get(key)!));
    if (x.state === "DETACHED") return;
    if (id && this.h.isBound(id)) x.echo = true;               // Obsidian's own save of an open file (SPEC 6.3)
    if (x.settleT) this.h.clock.clearTimeout(x.settleT);
    if (x.flushT) { this.h.clock.clearTimeout(x.flushT); x.flushT = null; }
    x.state = x.state === "DRAFT" ? "DRAFT" : "SETTLING";
    const now = this.h.clock.now(); if (x.gov.delay && now - x.gov.last > GOV_RESET) { x.gov.delay = 0; x.gov.trips = 0; }
    x.settleT = this.h.clock.setTimeout(() => { x.settleT = null; void this.classify(rel).catch((e) => this.h.alert("DISK_INGEST_FAILED", String((e as Error)?.message ?? e), this.abs(rel))); }, Math.max(SETTLE_MS, x.gov.delay));
  }

  // ---------- classification (02 2.4 table) ----------
  async classify(rel: string, forced = false): Promise<void> {
    if (this.detached) return;
    const bytes = await this.h.disk.read(this.abs(rel));
    if (bytes === null) return;
    // a held delete whose file is back at its own path (editor restore): out of the quarantine, remote edits flush to it
    if (this.heldDel.delete(rel)) { const hid = this.h.resolve(rel, false); if (hid) this.scheduleFlush(hid); }
    const h = H(bytes);
    let id = this.h.resolve(rel, false);
    if (!id) {
      // new file: an external move (delete + create with the last written hash in one batch) keeps identity
      for (const set of [this.delBatch?.paths, this.heldDel]) if (set) for (const p of set) { const pid = this.h.resolve(p, false); const sh = pid && this.shadows.get(hex(pid)); if (pid && sh && sh.H_w === h) { set.delete(p); this.h.treeMove(pid, rel); sh.path = rel; await this.saveShadow(pid); return; } }
      if (this.ownWrites.has(`${rel}:${h}`)) return;
      id = this.h.resolve(rel, true)!;
      this.rt.delete(`new:${rel}`);
      rel = await this.toProjected(id, rel);
      return this.ingest(id, rel, bytes, h, []);
    }
    const known = id;
    return this.withDoc(known, () => this.classifyKnown(known, rel, bytes, h, forced));
  }
  private async classifyKnown(id: DocId, rel: string, bytes: Uint8Array, h: string, forced: boolean): Promise<void> {
    const x = this.r(id);
    const sh = this.shadows.get(hex(id));
    if ((this.h.isBound(id) || x.echo) && !this.h.blobRef(id)) return this.echoSave(id, rel, bytes, h);
    if (!sh) return this.unknownBase(id, rel, bytes, h);
    if (bytes.length === 0 && sh.size > 0 && this.h.kind === "folder" && !this.h.mutant?.noEvictGuard) { this.evict(rel); return; }   // P0-8: an evicted stub, not an edit
    if (h === sh.H_w && sh.stale) { x.state = "BEHIND"; this.scheduleFlush(id); return; }
    if (h === sh.H_w) { x.state = frKey(sh.F_w) === frKey(this.head(id)) ? "CLEAN" : "BEHIND"; if (x.state === "BEHIND") this.scheduleFlush(id); return; }
    // known version: own ring or a verified stamp
    const ringHit = [...sh.ring].reverse().find((e) => e[0] === h);
    const stamp = ringHit ? null : this.stampMatch(id, rel, h);
    const v = ringHit ? ringHit[1] : stamp?.fr;
    if (v && contains(this.h.doc(id), v)) {
      const d = this.h.doc(id);
      const backward = contains(d, v, sh.F_w) && frKey(v) !== frKey(sh.F_w);
      const staleChannel = backward && ((stamp && !stamp.own) || this.dual || (ringHit && this.dual));
      if (!backward || staleChannel) {
        sh.F_w = v; sh.H_w = h; await this.saveShadow(id);
        x.state = frKey(v) === frKey(this.head(id)) ? "CLEAN" : "BEHIND";
        if (x.state === "BEHIND") this.scheduleFlush(id);
        return;
      }
      // backward exact match on our own version, no other channel: an intentional restore, ingest from F_w
      return this.ingest(id, rel, bytes, h, sh.F_w, true);
    }
    if (!forced && this.h.reachable() && !this.h.caughtUp()) {
      x.state = "HOLD";
      if (x.holdT) this.h.clock.clearTimeout(x.holdT);
      x.holdT = this.h.clock.setTimeout(() => { x.holdT = null; void this.classify(rel, true).catch(() => undefined); }, this.dual ? HOLD_MAX_DUAL : HOLD_MAX);
      return;
    }
    return this.ingest(id, rel, bytes, h);
  }
  /** SPEC 6.3: an open file is persisted by Obsidian's save, which writes the view's text. A view that lags the engine
   *  (held fence, rAF batch) saves stale text: that is an echo of the editor, never a disk edit. The shadow takes its
   *  hash (so the next CAS write expects it) and is marked stale; the first flush after unbind writes engine text. */
  private async echoSave(id: DocId, rel: string, bytes: Uint8Array, h: string): Promise<void> {
    const x = this.r(id);
    let sh = this.shadows.get(hex(id));
    if (!sh) { sh = { path: rel, F_w: this.head(id), H_w: h, size: bytes.length, mtimeNs: "0", gen: 0, ring: [], oneShotPeers: 0 }; this.shadows.set(hex(id), sh); await this.saveIndex(); }
    const same = H(A(this.projectAt(id, rel, null))) === h;
    sh.path = rel; sh.H_w = h; sh.size = bytes.length; sh.stale = same ? undefined : true;
    if (same) sh.F_w = this.head(id);
    await this.saveShadow(id);
    if (this.h.isBound(id)) { x.state = same ? "CLEAN" : "BEHIND"; return; }
    if (same) { x.echo = false; x.state = "CLEAN"; return; }
    x.state = "BEHIND"; this.scheduleFlush(id);
  }
  /** The view closed: disk holds Obsidian's last save of it, which may be stale. Saves landing before the first flush
   *  are echoes too; that flush writes engine text over them. */
  unbound(id: DocId) {
    const x = this.r(id); x.echo = true;
    if (x.state === "SETTLING" || x.state === "DETACHED" || x.state === "DRAFT" || x.state === "HOLD") return;
    x.state = "BEHIND"; this.scheduleFlush(id);
  }
  /** Called when the room is caught up (SYNC_DONE): re-run HOLD files once. */
  onCaughtUp() {
    for (const [k, x] of this.rt) if (x.state === "HOLD") {
      if (x.holdT) { this.h.clock.clearTimeout(x.holdT); x.holdT = null; }
      const rel = this.h.relOf(unhex(k)); if (rel) void this.classify(rel, true).catch(() => undefined);
    }
  }

  // ---------- ingest (02 2.6, 2.8) ----------
  private selectBase(id: DocId, rel: string, text: string, sh: Shadow | undefined): Fr {
    const d = this.h.doc(id);
    if (this.h.mutant?.headDiff) return this.head(id);
    // structured files are diffed by id, not by text distance: an older candidate where a node still existed would
    // turn a re-added node into edits of a deleted container. Exact stale-channel bytes were matched in classify.
    if (isStructured(rel)) return sh?.F_w && contains(d, sh.F_w) ? sh.F_w : this.head(id);
    const cands = new Map<string, Fr>();
    // Without dual-channel mode only this device writes the file (6.10, 02 2.14), so bytes on disk derive from F_w or
    // later: a version strictly older than F_w is never the writer's base. Kept, it can be cheaper than F_w by
    // accident ("v1" -> "v10" beats "v9" -> "v10") and the merge resurrects text the writer deleted (base-tie test).
    const fw = sh?.F_w && contains(d, sh.F_w) ? sh.F_w : undefined;
    // Dual-channel mode (a sync tool also writes the vault) keeps an older version only when another device projected
    // it: this device's own older versions are the lone writer's past, and "v9" -> "v10" from its own "v1" wrote "v90".
    const add = (f: Fr | undefined, other = false) => { if (f && contains(d, f) && ((this.dual && other) || !fw || !contains(d, f, fw) || frKey(f) === frKey(fw))) cands.set(frKey(f), f); };
    add(sh?.F_w); add(this.head(id));
    for (const s of this.stamps.get(hex(id)) ?? []) add(s.fr, !s.own);
    for (const [, f] of sh?.ring ?? []) add(f);
    let best: Fr = sh?.F_w ?? [], bestCost = Infinity, bestAge = Infinity;
    const fwKey = fw ? frKey(fw) : null;
    for (const f of cands.values()) {
      const cost = diffAlgo1(this.projectAt(id, rel, f), text).reduce((s, sp) => s + sp.del + sp.insert.length, 0);
      const age = vvSum(d, f);
      // ties: F_w (what the disk held) first, then toward the older version (02 2.8)
      const tieWins = cost === bestCost && frKey(best) !== fwKey && (frKey(f) === fwKey || age < bestAge);
      if (cost < bestCost || tieWins) { best = f; bestCost = cost; bestAge = age; }
    }
    return best;
  }
  ingest(id: DocId, rel: string, bytes: Uint8Array, h: string, baseIn?: Fr, restore = false): Promise<void> { return this.withDoc(id, () => this.ingestIn(id, rel, bytes, h, baseIn, restore)); }
  private async ingestIn(id: DocId, rel: string, bytes: Uint8Array, h: string, baseIn?: Fr, restore = false): Promise<void> {
    const x = this.r(id); x.state = "INGEST";
    // once an attachment, always an attachment; P0-8: an Excalidraw note is one too (its compressed-json line
    // does not survive a line merge of two saves)
    const text = this.h.blobRef(id) || (WHOLE_FILE_RE.test(rel) && !this.h.mutant?.noEvictGuard) ? null : utf8Strict(bytes);
    if (text === null) return this.ingestBlob(id, rel, bytes, h);
    if (this.g0Hold(id, rel)) return;
    const d = this.h.doc(id);
    let sh = this.shadows.get(hex(id));
    const base = baseIn ?? this.selectBase(id, rel, text, sh);
    // distance 0 to a candidate was handled by classify; restore uses F_w.
    void restore;
    const budget = (sh?.oneShotPeers ?? 0) >= ONE_SHOT_BUDGET;
    let drop: ((s: { pos: number; del: number; insert: string }) => boolean) | undefined;
    if (this.dual && base.length) {
      const headDiff = new Set(diffAlgo1(this.projectAt(id, rel, base), this.projectAt(id, rel, null)).map((s) => `${s.pos}:${s.del}:${s.insert}`));
      drop = (s) => headDiff.has(`${s.pos}:${s.del}:${s.insert}`);
    }
    // a derived peer (5.14) only for a human cap and only when the projection after the ingest is these exact bytes,
    // which is what every receiver re-checks (2.5.1, PB); otherwise a peer bound to this cap (fork rule)
    const derived = !budget && !this.h.agentCap && !this.h.mutant?.randomPeer;
    // the forks and every handle taken from them are freed at the end (doc/scratch.ts; awaits between uses: a bag)
    const bag = new ScratchBag();
    let u: Uint8Array, changed: boolean, res: ReturnType<typeof ingestText>, oneShot = derived;
    try {
      let fork = bag.adopt(base.length ? d.forkAt(toLoroFr(base)) : d.forkAt([]));
      let peer = this.h.mutant?.randomPeer ? BigInt(Math.floor(Math.random() * 2 ** 52)) + 1n : derived ? C.ingestPeer(id, base, bytes, ALGO) : await this.h.forkPeer(fork, d);
      const ingest = () => bag.run(() => { fork.setPeerId(peer); const vv0 = fork.oplogVersion(); return { vv0, res: ingestText(fork, rel, text, drop) }; });
      let r = ingest();
      if (derived && !bag.run(() => eqBytes(A(projectText(fork, rel)), bytes))) {
        fork.free();
        fork = bag.adopt(base.length ? d.forkAt(toLoroFr(base)) : d.forkAt([]));
        peer = await this.h.forkPeer(fork, d);
        r = ingest(); oneShot = false;
      }
      res = r.res;
      const vv0 = r.vv0, p = peer, f = fork;
      ({ u, changed } = bag.run(() => {
        if (csvDupKeys(f) > 0) this.h.alert("CSV_DUP_KEY", `${rel} repeats a key in its first column: each repeat is kept as its own row`, this.abs(rel));
        f.commit({ message: JSON.stringify({ kind: "disk", base: frToJson(base), result: h, algo: ALGO, b3: hex(C.blake3(bytes)), path: rel }) });
        const u = f.export({ mode: "update", from: vv0 });
        return { u, changed: !(vv0.toJSON() as Map<string, number>).has(String(p)) || u.length > 0 };
      }));
    } finally { bag.free(); }
    if (changed) this.h.importLocal(id, u);
    this.stats.ingests++;
    const headFr = this.head(id);
    if (!sh) { sh = { path: rel, F_w: headFr, H_w: h, size: bytes.length, mtimeNs: "0", gen: 0, ring: [], oneShotPeers: 0 }; this.shadows.set(hex(id), sh); await this.saveIndex(); }
    sh.path = rel; sh.F_w = headFr; sh.H_w = h; sh.size = bytes.length;
    if (oneShot) sh.oneShotPeers++;
    sh.draft = res.draft ? text : undefined;
    sh.ring.push([h, headFr]); while (sh.ring.length > RING) sh.ring.shift();
    await this.saveShadow(id);
    this.publish(id, h, headFr);
    this.governor(id, rel, h);
    if (this.detached) return;
    x.state = res.draft ? "DRAFT" : "CLEAN";
    // concurrent operations existed: the projection of the head differs from disk, flush it
    if (!res.draft && H(A(this.projectAt(id, rel, null))) !== h) { x.state = "BEHIND"; this.scheduleFlush(id); }
    this.detectRedundant(id);
  }

  // ---------- attachments (5.12, 6.8 item 3) ----------
  private async ingestBlob(id: DocId, rel: string, bytes: Uint8Array, h: string) {
    const x = this.r(id);
    let key: string;
    try { key = await this.h.uploadBlob(id, rel, bytes); }
    catch (e) { this.h.alert("BLOB_UPLOAD_FAILED", String((e as Error)?.message ?? e), this.abs(rel)); x.state = "SETTLING"; this.settleLater(rel); return; }
    this.stats.ingests++;
    let sh = this.shadows.get(hex(id));
    if (!sh) { sh = { path: rel, F_w: [], H_w: h, size: bytes.length, mtimeNs: "0", gen: 0, ring: [], oneShotPeers: 0 }; this.shadows.set(hex(id), sh); await this.saveIndex(); }
    sh.path = rel; sh.H_w = h; sh.size = bytes.length; sh.blob = key;
    await this.saveShadow(id);
    x.state = "CLEAN";
  }
  private settleLater(rel: string) { this.h.clock.setTimeout(() => this.settle(rel), BLOB_RETRY_MS); }
  /** Remote attachment ref differs from what this device wrote: download, verify in memory, then one CAS write. */
  private async flushBlob(id: DocId, rel: string, ref: BlobRef, x: FileRt) {
    let sh = this.shadows.get(hex(id));
    if (sh && sh.blob === ref.key && sh.path === rel) { x.state = "CLEAN"; return; }
    const cur = await this.h.disk.read(this.abs(rel));
    if (cur && this.h.blobKey(cur) === ref.key) {                // already on disk (same plaintext): adopt
      if (!sh) { sh = { path: rel, F_w: [], H_w: "", size: 0, mtimeNs: "0", gen: 0, ring: [], oneShotPeers: 0 }; this.shadows.set(hex(id), sh); await this.saveIndex(); }
      sh.path = rel; sh.H_w = H(cur); sh.size = cur.length; sh.blob = ref.key; await this.saveShadow(id); x.state = "CLEAN"; return;
    }
    x.state = "FLUSH";
    let bytes: Uint8Array;
    try { bytes = await this.h.downloadBlob(ref, !!this.h.mutant?.noBlobVerify); }
    catch (e) {
      const err = e as { alert?: string; message?: string };
      this.h.alert(err.alert ?? "ERR_BLOB_FETCH", `attachment not written: ${err.message ?? e}`, this.abs(rel));
      x.blobFails = (x.blobFails ?? 0) + 1; x.state = "BEHIND";
      const t = this.h.clock.setTimeout(() => { if (x.flushT === t) x.flushT = null; void this.flush(id).catch(() => undefined); }, Math.min(BLOB_RETRY_MAX, BLOB_RETRY_MS * 2 ** (x.blobFails - 1)));
      x.flushT = t;
      return;
    }
    x.blobFails = 0;
    const g = ++x.gen;
    const h = H(bytes);
    const expect = sh && sh.path === rel && sh.H_w ? unhex(sh.H_w) : cur ? C.H128(cur) : null;
    if (cur && (!sh || H(cur) !== sh.H_w)) await this.attic(cur);  // bytes we never wrote go to the attic first
    const fresh = !sh;   // R7: durable shadow before the intent; dropped again if the write does not land
    if (!sh) { sh = { path: rel, F_w: [], H_w: "", size: 0, mtimeNs: "0", gen: 0, ring: [], oneShotPeers: 0 }; this.shadows.set(hex(id), sh); await this.saveIndex(); await this.saveShadow(id); }
    await this.sput("intent", this.skey(id), enc({ path: rel, H_expected: h, gen: g, state: "WRITING", blob: ref.key }));
    this.ownWrites.add(`${rel}:${h}`);
    const r = g === x.gen ? await this.h.disk.process(this.abs(rel), expect, bytes) : "moved";
    await this.sdel("intent", this.skey(id)).catch(() => undefined);
    if (r === "written") {
      this.stats.writes++; this.ownWrites.delete(`${rel}:${h}`);   // the path resolves to this doc now (plain 15)
      sh.H_w = h; sh.size = bytes.length; sh.gen = g; sh.path = rel; sh.blob = ref.key; await this.saveShadow(id);
      x.state = "CLEAN";
    } else {
      if (fresh) { this.shadows.delete(hex(id)); await this.sdel("shadow", this.skey(id)).catch(() => undefined); await this.saveIndex(); }
      this.ownWrites.delete(`${rel}:${h}`); x.state = "SETTLING"; this.settle(rel);
    }
  }

  // ---------- governor (6.7) ----------
  private governor(id: DocId, rel: string, h: string) {
    const x = this.r(id); const g = x.gov; const now = this.h.clock.now();
    if (g.delay && now - g.last > GOV_RESET) { g.delay = 0; g.trips = 0; g.hist = []; }
    const prev = g.hist.find((e) => e.h === h);
    if (prev && x.remoteSeq > prev.remoteBefore) {
      g.trips++; g.delay = Math.min(GOV_MAX, g.delay ? g.delay * 2 : GOV_BASE); g.last = now;
      this.h.alert("OSCILLATION_NOTICE", `file is being rewritten in a loop; settle delay ${g.delay} ms`, this.abs(rel));
      if (g.trips >= GOV_TRIPS) { x.state = "DETACHED"; this.h.alert("ERR_OSCILLATION", "formatter loop: automatic writes stopped for this file", this.abs(rel)); }
    }
    g.hist.push({ h, remoteBefore: x.remoteSeq }); while (g.hist.length > 8) g.hist.shift();
  }

  // ---------- remote / local doc changes -> flush (02 2.5, 6.3) ----------
  onDocChanged(id: DocId, remote: boolean) {
    const x = this.r(id); if (remote) x.remoteSeq++;
    if (remote) this.markRepair(id);
    if (this.detached || x.state === "DETACHED" || x.state === "DRAFT" || x.state === "SETTLING" || x.state === "INGEST" || x.state === "HOLD") return;
    if (this.h.isBound(id)) return;
    x.state = "BEHIND"; this.scheduleFlush(id);
  }
  scheduleFlush(id: DocId) {
    const x = this.r(id); const now = this.h.clock.now();
    if (!x.flushT) x.flushFirst = now;
    else this.h.clock.clearTimeout(x.flushT);
    const wait = Math.max(0, Math.min(FLUSH_MS, x.flushFirst + FLUSH_MAX - now));
    x.flushT = this.h.clock.setTimeout(() => { x.flushT = null; void this.flush(id).catch((e) => this.h.alert("DISK_FLUSH_FAILED", String((e as Error)?.message ?? e))); }, wait);
  }
  async flush(id: DocId): Promise<void> {
    if (this.detached) return;
    const x0 = this.r(id);
    if (x0.state === "DETACHED" || x0.state === "DRAFT" || x0.state === "SETTLING" || x0.state === "HOLD" || this.h.isBound(id)) return;
    return this.withDoc(id, () => this.flushIn(id));
  }
  private async flushIn(id: DocId): Promise<void> {
    if (this.detached) return;
    const x = this.r(id);
    if (x.state === "DETACHED" || x.state === "DRAFT" || x.state === "SETTLING" || x.state === "HOLD" || this.h.isBound(id)) return;
    const rel = this.h.relOf(id); if (!rel || this.hidden(rel) || this.heldDel.has(rel) || this.evicted.has(rel)) return;   // P0-4: a held delete stays off the disk; P0-8: nor into an evicted stub
    const ref = this.h.blobRef(id); if (ref) return this.flushBlob(id, rel, ref, x);
    if (this.vvEmpty(id) && !this.h.mutant?.noMatGate) return;  // materialization gate (6.8 item 2)
    if (this.g0Hold(id, rel)) return;
    const v = this.head(id);
    const text = this.projectAt(id, rel, null);
    const bytes = A(text);
    const h = H(bytes);
    let sh = this.shadows.get(hex(id));
    if (sh && sh.path === rel && h !== sh.H_w && !parsesAs(rel, text)) return this.draftMerge(id, rel, bytes, h);
    if (sh && h === sh.H_w && sh.path === rel) { sh.F_w = v; sh.stale = undefined; x.echo = false; await this.saveShadow(id); x.state = "CLEAN"; return; }
    // D8 (SPEC 7.2, 7.3): a structured file whose disk text already means the projected model is not rewritten
    if (sh && sh.path === rel && isStructured(rel)) {
      const cur = await this.h.disk.read(this.abs(rel));
      if (cur && H(cur) === sh.H_w) { const ct = utf8Strict(cur); if (ct !== null && sameStructured(rel, ct, this.projectAt(id, rel, null))) { sh.F_w = v; sh.stale = undefined; x.echo = false; await this.saveShadow(id); x.state = "CLEAN"; return; } }
    }
    // AINV-04: every shrink counts toward the share-bytes rule; a truncation to 0 B or past half the file also goes to the attic
    if (sh && sh.path === rel && sh.size > 0 && bytes.length < sh.size) {
      const cur = await this.h.disk.read(this.abs(rel));
      if (cur && H(cur) === sh.H_w && !(await this.wipeGate(id, bytes.length === 0 ? "zero" : "shrink", sh.size - bytes.length, cur, rel, bytes.length * 2 < sh.size))) { x.state = "BEHIND"; return; }
    }
    this.wipeHeld.delete(hex(id));
    x.state = "FLUSH";
    const g = ++x.gen;
    this.publish(id, h, v);                                      // write-ahead stamp (02 2.7)
    const expect = sh && sh.path === rel ? unhex(sh.H_w) : null;
    // the shadow is durable before the WRITING intent, so a crash mid-write is found by coldStart (design-gate R7)
    if (!sh) { sh = { path: rel, F_w: [], H_w: "", size: 0, mtimeNs: "0", gen: 0, ring: [], oneShotPeers: 0 }; this.shadows.set(hex(id), sh); await this.saveIndex(); await this.saveShadow(id); }
    sh.ring.push([h, v]); while (sh.ring.length > RING) sh.ring.shift();
    if (!this.h.mutant?.noIntent) await this.sput("intent", this.skey(id), enc({ path: rel, H_expected: h, gen: g, state: "WRITING" }));
    this.ownWrites.add(`${rel}:${h}`);
    let r: "written" | "moved";
    // null arm: a blind write (re-read and overwrite on "moved"), what a write without compare-and-swap does
    if (this.h.mutant?.noCas) { r = "moved"; for (let i = 0; i < 5 && r === "moved"; i++) { const curB = await this.h.disk.read(this.abs(rel)); r = await this.h.disk.process(this.abs(rel), curB ? C.H128(curB) : null, bytes); } }
    else r = g === x.gen ? await this.h.disk.process(this.abs(rel), expect, bytes) : "moved";
    await this.sdel("intent", this.skey(id)).catch(() => undefined);
    if (r === "written") {
      this.stats.writes++; this.ownWrites.delete(`${rel}:${h}`);   // the path resolves to this doc now (plain 15)
      sh.H_w = h; sh.F_w = v; sh.size = bytes.length; sh.gen = g; sh.path = rel; sh.stale = undefined; x.echo = false; await this.saveShadow(id);
      x.state = frKey(v) === frKey(this.head(id)) ? "CLEAN" : "BEHIND";
      if (x.state === "BEHIND") this.scheduleFlush(id);
    } else { this.ownWrites.delete(`${rel}:${h}`); x.state = "SETTLING"; this.settle(rel); }
  }

  // ---------- inbound mass-wipe breaker (AINV-04) ----------
  /** A remote trash, truncation or shrink is about to reach the disk. Within WIPE_MS: trashes reaching
   *  max(5, ceil(10% of files)), truncations to 0 B reaching 5, or more than 50% of share bytes removed (every trash and
   *  shrink counts) trip the breaker; that change and every later one while it stays tripped (WIPE_MS after the last
   *  refusal) are kept off the disk (the CRDT keeps them, Rollback undoes them). Allowed trashes, truncations and
   *  shrinks past half a file put their pre-wipe bytes in the attic. */
  private async wipeGate(id: DocId, kind: "trash" | "zero" | "shrink", bytes: number, cur: Uint8Array, rel: string, keep = true): Promise<boolean> {
    if (this.h.mutant?.noInboundWipeGuard) return true;
    const now = this.h.clock.now(), w = this.wipe;
    w.at = w.at.filter((e) => now - e.t < WIPE_MS);
    const hold = () => { if (!this.wipeHeld.has(hex(id))) { this.wipeHeld.add(hex(id)); this.stats.held++; } w.trippedAt = now; return false; };
    if (w.trippedAt && now - w.trippedAt < WIPE_MS) return hold();
    w.trippedAt = 0;
    const trashes = w.at.filter((e) => e.kind === "trash").length + (kind === "trash" ? 1 : 0);
    const zeros = w.at.filter((e) => e.kind === "zero").length + (kind === "zero" ? 1 : 0);
    const gone = w.at.reduce((n, e) => n + e.bytes, 0);
    let shareBytes = gone; for (const sh of this.shadows.values()) shareBytes += sh.size;
    const files = this.shadows.size + w.at.filter((e) => e.kind === "trash").length;
    const why = trashes >= Math.max(5, Math.ceil(0.1 * files)) ? `${trashes} of ${files} files trashed by remote changes`
      : zeros >= WIPE_ZERO ? `${zeros} files truncated to 0 B by remote changes`
      : shareBytes > 0 && (gone + bytes) * 2 > shareBytes ? `${gone + bytes} of ${shareBytes} share bytes removed by remote changes` : null;
    if (why) {
      hold();
      this.h.alert("ERR_MASS_WIPE_REMOTE", `${why} within ${WIPE_MS / 1000} s; deletes and truncations held off the disk (CRDT kept, Rollback offered)`, rel);
      return false;
    }
    w.at.push({ t: now, kind, bytes });
    if (keep) await this.attic(cur);
    return true;
  }

  // ---------- unknown base (6.9, 02 2.10) ----------
  private async unknownBase(id: DocId, rel: string, bytes: Uint8Array, h: string) {
    const x = this.r(id);
    const ref = this.h.blobRef(id);
    if (ref) {
      if (this.h.blobKey(bytes) === ref.key) { this.shadows.set(hex(id), { path: rel, F_w: [], H_w: h, size: bytes.length, mtimeNs: "0", gen: 0, ring: [], oneShotPeers: 0, blob: ref.key }); await this.saveShadow(id); await this.saveIndex(); x.state = "CLEAN"; return; }
      return this.ingestBlob(id, rel, bytes, h);              // a different attachment at this path: the newer write wins (LWW, 3.6)
    }
    if (this.vvEmpty(id)) return this.ingest(id, rel, bytes, h, []);
    const headText = this.projectAt(id, rel, null);
    const mk = (fr: Fr): Shadow => ({ path: rel, F_w: fr, H_w: h, size: bytes.length, mtimeNs: "0", gen: 0, ring: [[h, fr]], oneShotPeers: 0 });
    if (H(A(headText)) === h) { this.shadows.set(hex(id), mk(this.head(id))); await this.saveShadow(id); await this.saveIndex(); x.state = "CLEAN"; return; }
    const st = this.stampMatch(id, rel, h);
    if (st) { this.shadows.set(hex(id), mk(st.fr)); await this.saveShadow(id); await this.saveIndex(); x.state = "BEHIND"; this.scheduleFlush(id); return; }
    // no merge: local bytes beside the head as a visible conflict file, and in the attic
    const conflictRel = this.conflictName(rel);
    await this.attic(bytes);
    this.ownWrites.add(`${conflictRel}:${h}`);
    await this.h.disk.process(this.abs(conflictRel), null, bytes);
    this.stats.conflicts++;
    this.shadows.set(hex(id), { ...mk([]), H_w: h }); await this.saveIndex();
    x.state = "BEHIND"; await this.flush(id);
  }

  /** `<stem> (conflict <device> <YYYYMMDDHHMM>)<ext>` beside `rel` */
  private conflictName(rel: string): string {
    const now = new Date(this.h.clock.now()); const p2 = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getUTCFullYear()}${p2(now.getUTCMonth() + 1)}${p2(now.getUTCDate())}${p2(now.getUTCHours())}${p2(now.getUTCMinutes())}`;
    const dot = rel.lastIndexOf("."); const slash = rel.lastIndexOf("/");
    const stem = dot > slash ? rel.slice(0, dot) : rel; const ext = dot > slash ? rel.slice(dot) : "";
    const dev = this.h.deviceName.replace(/[\\/:*?"<>|]/g, "_");
    return `${stem} (conflict ${dev} ${stamp})${ext}`;
  }
  /** G0 (UNIFIED-SPEC 2.4): a doc a newer app wrote is opaque here: never projected to disk, never ingested; one alert per doc */
  private g0Seen = new Set<string>();
  private g0Hold(id: DocId, rel: string): boolean {
    const why = opaqueReason(this.h.doc(id)); if (!why) return false;
    this.r(id).state = "BEHIND";
    if (!this.g0Seen.has(hex(id))) { this.g0Seen.add(hex(id)); this.h.alert("ERR_NEEDS_NEWER_APP", `${why}: file kept as it is until this app is updated`, this.abs(rel)); }
    return true;
  }
  /** 3.4 (C36): merged JSON/YAML that no longer parses stays off the file: the merged text goes to a conflict file beside it,
   *  once per projection */
  private draftMerges = new Map<string, string>();
  private async draftMerge(id: DocId, rel: string, bytes: Uint8Array, h: string): Promise<void> {
    this.r(id).state = "BEHIND";
    if (this.draftMerges.get(hex(id)) === h) return;
    this.draftMerges.set(hex(id), h);
    const conflictRel = this.conflictName(rel);
    this.ownWrites.add(`${conflictRel}:${h}`);
    await this.h.disk.process(this.abs(conflictRel), null, bytes);
    this.stats.conflicts++;
    this.h.alert("MERGE_UNPARSEABLE", `merged ${rel} does not parse: the file is kept, the merge is in ${conflictRel}`, this.abs(rel));
  }

  // ---------- repair (6.6) ----------
  private repairT = new Map<string, unknown>();
  /** Remote ops may complete a stamp seen earlier, or bring a delete that needs a mapped re-delete: check once per 50 ms. */
  private markRepair(id: DocId) {
    const k = hex(id); if (this.repairT.has(k)) return;
    this.repairT.set(k, this.h.clock.setTimeout(() => {
      this.repairT.delete(k);
      void this.withDoc(id, async () => { this.detectRedundant(id); if (!(this.stamps.get(k)?.length)) this.applyRedeletes(id); })
        .catch((e) => this.h.alert("DISK_REPAIR_FAILED", String((e as Error)?.message ?? e)));
    }, 50));
  }
  /** SPEC 6.6: before the first flush after a reconnect, a disk batch that never left this device and whose result a
   *  received stamp (h, F_s) already holds is dropped with every later never-sent op of that doc (all disk batches,
   *  each the tail of its peer); the doc is rebuilt without them and the file is re-ingested onto F_s. A doc that
   *  fails a condition (bound editor, a non-disk op after B1, a batch already sent) takes the repair path. */
  async dropRedundantOffline() {
    const h = this.h;
    if (h.mutant?.noStamps || !h.unsentFor || !h.dropUnsent || !h.rebuildAt) return;
    const spansOf = (u: Uint8Array): Array<[string, number, number]> => {
      const m = decodeImportBlobMeta(u, false); const st = m.partialStartVersionVector.toJSON() as Map<string, number>;
      return [...(m.partialEndVersionVector.toJSON() as Map<string, number>)].map(([p, z]) => [p, st.get(p) ?? 0, z] as [string, number, number]).filter(([, a, z]) => z > a);
    };
    for (const [k, stamps] of [...this.stamps]) {
      const id = unhex(k);
      if (h.isBound(id) || !h.unsentFor(id).length) continue;
      await this.withDoc(id, async () => {
        const d = h.doc(id);
        for (const b of diskBatches(d)) for (const s of stamps) {
          if (s.h !== b.result || !contains(d, s.fr) || !contains(d, b.base, s.fr) || contains(d, b.fr, s.fr) || !this.stampTrue(id, s)) continue;
          const ents = h.unsentFor!(id).map((e) => ({ opId: e.opId, spans: spansOf(e.update) }));
          const i0 = ents.findIndex((e) => e.spans.some(([p, a, z]) => p === String(b.peer) && a <= b.start && b.start < z));
          if (i0 < 0) continue;
          const drop = ents.slice(i0);
          const vv = new Map(vvOf(d));
          const lo = new Map<string, number>(), hi = new Map<string, number>();
          for (const e of drop) for (const [p, a, z] of e.spans) { lo.set(p, Math.min(lo.get(p) ?? a, a)); hi.set(p, Math.max(hi.get(p) ?? z, z)); }
          for (const [p, a] of lo) if ((vv.get(p) ?? 0) !== hi.get(p) || !diskOnlyFrom(d, p, a)) return;
          for (const [p, a] of lo) { if (a === 0) vv.delete(p); else vv.set(p, a); }
          if (!h.rebuildAt!(id, vv)) return;
          await h.dropUnsent!(drop.map((e) => e.opId));
          this.stats.dropped++;
          const sh = this.shadows.get(k);
          if (sh) { const nd = h.doc(id); sh.F_w = s.fr; sh.H_w = s.h; sh.ring = sh.ring.filter(([, f]) => contains(nd, f)); sh.ring.push([s.h, s.fr]); await this.saveShadow(id); }
          const rel = h.relOf(id); if (rel) void this.classify(rel, true).catch(() => undefined);
          return;
        }
      });
    }
    for (const k of this.stamps.keys()) this.markRepair(unhex(k));
  }
  private detectRedundant(id: DocId) {
    if (this.h.mutant?.noStamps) return;
    if (this.h.agentCap) return;         // C9: repair and redelete peers are derived peers, refused for agent caps (PB)
    if (!this.h.caughtUp()) return;      // a batch made offline may still be dropped before it leaves (SPEC 6.6)
    const d = this.h.doc(id);
    const stamps = this.stamps.get(hex(id)) ?? [];
    if (!stamps.length) return;
    for (const b of diskBatches(d)) for (const s of stamps) {
      if (s.h !== b.result || !contains(d, s.fr) || !this.stampTrue(id, s)) continue;
      const u = buildRepair(d, id, b, s.fr);
      if (u) this.h.importLocal(id, u);
    }
    this.applyRedeletes(id);
  }
  private applyRedeletes(id: DocId) {
    if (this.h.mutant?.noRedelete) return;
    if (this.h.agentCap) return;         // C9: a person's device writes the redelete; an agent's would be refused (PB)
    for (const u of buildRedeletes(this.h.doc(id), id)) this.h.importLocal(id, u);
    for (const x of findDoubleImports(this.h.doc(id))) {
      const key = `${hex(id)}:${x.repair.join(":")}:${x.change.join(":")}`; if (this.doubles.has(key)) continue;
      this.doubles.add(key);
      const rel = this.h.relOf(id);
      this.h.alert("ERR_DOUBLE_IMPORT", "an edit made at the same time as a repair landed beside the restored text; check this file", rel ? this.abs(rel) : undefined);
    }
  }
  private doubles = new Set<string>();

  // ---------- tree: deletes, mass-delete guard (ADR-06), remote moves ----------
  private queueDelete(rel: string) {
    if (this.evicted.has(rel)) return;                                // P0-8: evicted, not deleted
    if (this.heldDel.size) { this.heldDel.add(rel); return; }        // P0-4: while deletes are held, every later one joins them
    if (!this.delBatch) this.delBatch = { paths: new Set(), creates: new Set(), t: this.h.clock.setTimeout(() => { void this.endBatch(); }, BATCH_MS) };
    this.delBatch.paths.add(rel);
    const count = this.h.treeFiles().length;
    if (this.h.mutant?.noMassGuard) return;
    if (this.delBatch.paths.size > Math.max(5, Math.ceil(0.10 * count))) { this.hold(); return; }
    // C38 / AINV-04: the second outbound window, 60 s, counts deletes already sent (a slow wipe in 2 s steps)
    const now = this.h.clock.now(); this.delSent = this.delSent.filter((t) => now - t < WIPE_MS);
    const n = this.delSent.length + this.delBatch.paths.size;
    if (n > Math.max(5, Math.ceil(0.10 * (count + this.delSent.length)))) this.hold();
  }
  /** P0-4 (replaces the ERR_MASS_DELETE detach for a live wipe): the batch's deletes move to a local quarantine.
   *  Nothing is sent; the share stays attached; the user picks Share delete (shareDeletes) or Undo (undoDeletes). */
  private async rootExists(): Promise<boolean> {
    const disk = this.h.disk; if (!disk.exists) return false;
    try { return await disk.exists(this.h.rootPath); } catch { return false; }
  }
  private hold() {
    const b = this.delBatch; this.delBatch = null;
    if (b?.t) this.h.clock.clearTimeout(b.t);
    for (const p of b?.paths ?? []) this.heldDel.add(p);
    this.h.alert("MASS_DELETE_HELD", `${this.heldDel.size} files deleted on this device; deletes held, not sent. Share delete or Undo.`);
  }
  heldDeletes(): string[] { return [...this.heldDel].sort(); }
  /** Send the held deletes (each path still missing from disk; one that came back is kept). */
  async shareDeletes(): Promise<number> {
    const l = [...this.heldDel]; this.heldDel.clear(); let n = 0;
    if (this.detached) return 0;
    for (const rel of l) {
      const id = this.h.resolve(rel, false); if (!id) continue;
      if (await this.h.disk.read(this.abs(rel))) continue;
      if (await this.isEvicted(rel)) continue;
      this.h.treeTrash(id); this.stats.treeDeletes++; n++;
      this.shadows.delete(hex(id)); await this.sdel("shadow", this.skey(id)).catch(() => undefined);
    }
    await this.saveIndex();
    return n;
  }
  /** Write every held file back from the CRDT (attachments fetched again), byte for byte what the share holds. */
  async undoDeletes(): Promise<number> {
    const l = [...this.heldDel]; this.heldDel.clear(); let n = 0;
    if (this.detached) return 0;
    for (const rel of l) {
      const id = this.h.resolve(rel, false); if (!id) continue;
      if (await this.h.disk.read(this.abs(rel))) continue;
      // the shadow names bytes no longer on disk: drop it, so the write is a create (expect null), not a "moved" CAS miss
      this.shadows.delete(hex(id)); await this.sdel("shadow", this.skey(id)).catch(() => undefined);
      const x = this.r(id); if (x.settleT) { this.h.clock.clearTimeout(x.settleT); x.settleT = null; }
      if (x.state !== "DETACHED") x.state = "BEHIND";
      await this.flush(id); n++;
    }
    await this.saveIndex();
    return n;
  }
  /** times of deletes sent in the last WIPE_MS (the 60 s outbound window) */
  private delSent: number[] = [];
  private async endBatch() {
    const b = this.delBatch; this.delBatch = null; if (!b || this.detached) return;
    for (const rel of b.paths) {
      const id = this.h.resolve(rel, false); if (!id) continue;
      if (await this.h.disk.read(this.abs(rel))) continue;      // came back (editor save, move back)
      if (await this.isEvicted(rel)) continue;                    // P0-8: a placeholder took its place
      this.h.treeTrash(id); this.stats.treeDeletes++; this.delSent.push(this.h.clock.now());
      this.shadows.delete(hex(id)); await this.sdel("shadow", this.skey(id)).catch(() => undefined);
    }
    await this.saveIndex();
  }
  /** SECURITY.md Ordering (C17): a relay caught rolling back or equivocating stops every disk write on this device,
   *  pending flushes included, until rejoin() mounts the folder again as a fresh disk peer. */
  halt(code: string) {
    if (this.detached) return;
    this.detached = code;
    this.stop();
    if (this.delBatch?.t) this.h.clock.clearTimeout(this.delBatch.t);
    this.delBatch = null;
  }
  trip(detail: string) {
    if (this.detached) return;
    this.detached = "ERR_MASS_DELETE";
    if (this.delBatch?.t) this.h.clock.clearTimeout(this.delBatch.t);
    this.delBatch = null;
    this.h.alert("ERR_MASS_DELETE", `${detail}; no deletes sent, share detached on this device`);
  }
  /** Remote tree changes: rename/move via DiskPort.rename (never delete+create), trash, materialize. */
  async reconcileTree() {
    if (this.detached) return;
    const live = new Set<string>();
    for (const { rel, id } of this.h.treeFiles()) {
      if (this.hidden(rel)) continue;   // C32: not live here, so a file moved into an ignored path leaves this disk
      live.add(hex(id)); this.wipeHeld.delete(hex(id));
      const sh = this.shadows.get(hex(id));
      if (sh && sh.path !== rel && !CANARY_RE.test(rel)) {
        const from = this.abs(sh.path), to = this.abs(rel);
        const cur = await this.h.disk.read(from);
        if (cur !== null && (this.sameSlot(sh.path, rel) || !(await this.h.disk.read(to)))) {   // P0-8: one slot, not a clash
          if (this.h.mutant?.deleteCreateRename) { await this.h.disk.trash(from); await this.h.disk.process(to, null, cur); }
          else await this.renameDisk(sh.path, rel);
        }
        sh.path = rel; await this.saveShadow(id);
      } else if (this.h.blobRef(id)?.key !== undefined && sh?.blob !== this.h.blobRef(id)!.key && this.r(id).state !== "FLUSH" && !this.r(id).flushT) {
        this.r(id).state = "BEHIND"; this.scheduleFlush(id);
      } else if (!sh && (!this.vvEmpty(id) || this.h.mutant?.noMatGate) && !this.h.isBound(id)) {
        const exists = await this.h.disk.read(this.abs(rel));
        if (exists === null) { this.r(id).state = "BEHIND"; this.scheduleFlush(id); }
      }
    }
    for (const [k, sh] of [...this.shadows]) if (!live.has(k)) {
      const cur = await this.h.disk.read(this.abs(sh.path));
      if (cur !== null && !(await this.wipeGate(unhex(k), "trash", cur.length, cur, sh.path))) continue;   // held: shadow kept
      if (cur !== null && H(cur) === sh.H_w) await this.h.disk.trash(this.abs(sh.path));
      else if (cur !== null) await this.attic(cur);
      this.shadows.delete(k); await this.sdel("shadow", `${this.h.room}:${k}`).catch(() => undefined);
    }
    await this.saveIndex();
  }

  // ---------- cold start (6.2, ADR-19) and crash intents (6.8) ----------
  async coldStart() {
    if (this.scanning || this.detached) return;
    this.scanning = true;
    try {
      // torn writes first: restore from the CRDT, never ingest torn bytes, never emit deletes
      for (const [k, sh] of this.shadows) {
        const ib = await this.sget("intent", `${this.h.room}:${k}`).catch(() => null);
        if (!ib) continue;
        const id = unhex(k); const rel = this.h.relOf(id) ?? sh.path;
        const cur = await this.h.disk.read(this.abs(rel));
        const ref = this.h.blobRef(id);
        if (ref) {                                               // torn attachment write: attic the bytes, fetch again
          if (!cur || this.h.blobKey(cur) !== ref.key) { if (cur) await this.attic(cur); sh.H_w = cur ? H(cur) : ""; sh.blob = undefined; await this.saveShadow(id); this.r(id).state = "BEHIND"; this.scheduleFlush(id); }
          await this.sdel("intent", `${this.h.room}:${k}`).catch(() => undefined);
          continue;
        }
        await this.withDoc(id, async () => {
          const want = A(this.projectAt(id, rel, sh.F_w.length ? sh.F_w : null));
          if (!cur || H(cur) !== H(want)) {
            if (cur) await this.attic(cur);
            const full = A(this.projectAt(id, rel, null));
            await this.h.disk.process(this.abs(rel), cur ? C.H128(cur) : null, full);
            sh.H_w = H(full); sh.F_w = this.head(id); await this.saveShadow(id);
          }
        });
        await this.sdel("intent", `${this.h.room}:${k}`).catch(() => undefined);
      }
      await this.reconcileTree();
      if (this.detached) return;
      const files = this.h.kind === "note" ? (await this.h.disk.read(this.h.rootPath)) ? [{ path: this.h.rootPath }] : [] : await this.h.disk.list(this.h.rootPath + "/");
      const seen = new Set<string>();
      for (const f of files) {
        const rel = this.rel(f.path); if (rel === null) continue;
        if (CANARY_RE.test(rel)) { this.bootCanaries.push(rel); continue; }
        if (this.h.kind === "folder" && artifactName(rel) && !this.h.mutant?.noSafeWrite) continue;   // P0-8: never shared
        const hop = CASE_TMP_RE.exec(rel);
        if (hop) {   // P0-8: a case hop cut short (crash): back to its target name, unless that name is taken
          const to = rel.slice(0, hop.index + hop[1].length) + hop[2];
          if (!(await this.h.disk.read(this.abs(to)))) { try { await this.h.disk.rename(this.abs(rel), this.abs(to)); seen.add(to); await this.classify(to, true); } catch { /* left for the next scan */ } }
          continue;
        }
        seen.add(rel);
        await this.classify(rel, true);
      }
      // files the tree has, the disk lacks: either never written (materialize) or deleted while closed
      const vanished: string[] = [];
      for (const { rel, id } of this.h.treeFiles()) if (!seen.has(rel) && !CANARY_RE.test(rel) && !this.hidden(rel) && !(this.h.kind === "folder" && artifactName(rel) && !this.h.mutant?.noSafeWrite)) { if (this.shadows.has(hex(id))) vanished.push(rel); else if (!this.vvEmpty(id)) { this.r(id).state = "BEHIND"; this.scheduleFlush(id); } }
      // ADR-06: a share root that is missing (nothing listed under it while files were on disk) trips at any size; a
      // root still there with every file gone is a mass delete like any other: held below (design-gate C18, C23)
      if (this.h.kind === "folder" && vanished.length && !seen.size && !(await this.rootExists())) { this.trip(`share root ${this.h.rootPath} is missing: ${vanished.length} files gone`); return; }
      for (const rel of vanished) if (!(await this.isEvicted(rel))) this.queueDelete(rel);
    } finally { this.scanning = false; }
  }

  // ---------- dual-channel detection (6.10, ADR-17; P0-5) ----------
  /** legacy canaries listed by the cold-start scan */
  private bootCanaries: string[] = [];
  /** The legacy canary name this device wrote (0.1.x), so its own file is not taken for a foreign one. */
  async loadCanary() { const b = await this.sget("shadow", `${this.h.room}:canary`).catch(() => null); if (b) this.canary = utf8(b); }
  /** P0-5: no canary file is written any more. Obsidian Sync skips dot-files, so a .obmp-canary-*.md never crossed and
   *  never told a Sync user anything; dual mode comes from the plugin reading Sync's own settings (setDual). Each legacy
   *  canary the scan listed is judged (a foreign one still means a second channel copied it), then trashed. */
  async cleanCanaries() {
    const l = this.bootCanaries; this.bootCanaries = [];
    for (const r of l) { this.foreignCanary(r); await this.h.disk.trash(this.abs(r)).catch(() => undefined); }
    if (this.canary) { this.canary = ""; await this.sdel("shadow", `${this.h.room}:canary`).catch(() => undefined); }
  }
  /** P0-5: the plugin found Obsidian Sync covering this share (enabled, a remote vault, the folder not excluded). */
  setDual(on: boolean) { this.dualSync = on; this.dual = on || this.dualSeen; }   // design-gate U4: off turns it off
  /** P0-5: dual from Sync's settings (setDual) and from a foreign legacy canary seen on disk (kept for the session) */
  private dualSync = false;
  private dualSeen = false;
  private foreignCanary(rel: string) {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    if (name === this.canary || this.dual) return;
    this.dualSeen = true; this.dual = true;
    this.h.alert("DUAL_CHANNEL", "Obsidian Sync also syncs this folder. Exclude it in Sync settings for the cleanest result.", this.abs(rel));
  }
}
