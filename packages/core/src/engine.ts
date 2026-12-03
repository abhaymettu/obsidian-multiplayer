// createEngine (SPEC 4.1): shares, invites, links, revocation, editor binding, agent edits.
import type {
  AgentKey, AgentMode, BoundDoc, DocId, EditorPort, Engine, EngineEvent, EngineOptions, FileSyncState, Frontiers, Invite, PolicyAgent, PolicyChange, PolicyView,
  AuthorRun, DurablePoint, PresenceIn, ProposalInfo, QuarantineInfo, Role, RollbackResult, ShareHandle, TextDelta, TransportPort, VersionInfo,
} from "./ports.js";
import * as W from "./wire/index.js";
import * as C from "./crypto/index.js";
import { RoomClient, type Applied, type Me } from "./sync/room.js";
import { DocSet, HYDRATION_CAP, INDEX_DOC_ID, applyDeltas, diffToDeltas, fromFrontiers, toFrontiers } from "./doc/docs.js";
import { A, b64u, cat, eq, hex, segUnsafe, unb64u, unhex, utf8, u32, u64 } from "./util/bytes.js";
import { DiskPeer, CANARY_RE, type BlobRef, type DiskHost } from "./disk/peer.js";
import type { Fr } from "./disk/repair.js";
import { merge3 } from "./disk/merge3.js";
import { applySplices, diffAlgo1 } from "./disk/algo1.js";
import { bodyPrefix, ingestText, opaqueReason, projectText, utf8Strict } from "./disk/project.js";
import { splitFm } from "./doc/fm.js";
import { Shadows, guardReusedOpIds, headerSpans, scratchJudge, type Scratch } from "./doc/inspect.js";
import { scopeCovers, type SyncScope } from "./sync-scope.js";
import { ScratchBag, forkHead, withFork } from "./doc/scratch.js";
import { rollbackDoc } from "./doc/rollback.js";
import { HANDOFFS_PATH, POLICY_DOC_ID, SLUG_RE, effective, isProtected, indexEffects, jailDisk, nfcDisk, judgeAR1, judgeAR2, judgeAR4, policyOf, treeNodes, validateRelPath, type Effect, type Policy } from "./doc/rules.js";
import { Cursor, LoroMap, setGlobalMemoryBudget, type LoroDoc, type LoroTreeNode, type TreeID } from "loro-crdt";
import { sha256 } from "@noble/hashes/sha2.js";
import { vvOf } from "./doc/vv.js";
import { TreeMirror } from "./doc/tree-mirror.js";
const TE = new TextEncoder();
const PERSIST_MS = 1000, PERSIST_MAX_MS = 5000, PERSIST_COST_FACTOR = 20;
type TreeNode = LoroTreeNode;
type JNode = { id: string; meta: Record<string, unknown>; children?: JNode[] };

/** postcard unsigned LEB128 (Loro Cursor encoding) */
const varint = (v: bigint): Uint8Array => { const out: number[] = []; do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); return Uint8Array.of(...out); };

const rnd = (o: EngineOptions, n: number) => { const b = new Uint8Array(n); o.random.fill(b); return b; };
/** u32-length-prefixed list of byte strings (cold docs' pending updates in StorePort 'pend') */
const packList = (l: Uint8Array[]) => cat(...l.flatMap((u) => [u32(u.length), u]));
const unpackList = (b: Uint8Array) => { const out: Uint8Array[] = []; const v = new DataView(b.buffer, b.byteOffset, b.byteLength); for (let i = 0; i + 4 <= b.length;) { const n = v.getUint32(i); out.push(b.slice(i + 4, i + 4 + n)); i += 4 + n; } return out; };
const encRep = (_k: string, v: unknown) => (v instanceof Uint8Array ? { $b: b64u(v) } : typeof v === "bigint" ? { $n: String(v) } : v);
const enc = (x: unknown) => A(JSON.stringify(x, encRep));
/** A doc_id (or blob_id) written by a peer: 16 bytes of strict base64url, else null (design-gate plain 14). */
const docIdOf = (s: unknown): Uint8Array | null => { if (typeof s !== "string" || s.length !== 22) return null; try { const b = unb64u(s); return b.length === 16 ? b : null; } catch { return null; } };
const decRev = (_k: string, v: unknown): unknown => {
  if (!v || typeof v !== "object") return v;
  if ("$b" in v) { if (typeof v.$b !== "string") throw new Error("dec: bad $b"); return unb64u(v.$b); }
  if ("$n" in v) { if (typeof v.$n !== "string") throw new Error("dec: bad $n"); return BigInt(v.$n); }
  return v;
};
const dec = <T>(b: Uint8Array): T => JSON.parse(utf8(b), decRev) as T;
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", pdf: "application/pdf", mp3: "audio/mpeg", mp4: "video/mp4", zip: "application/zip" };
const mimeOf = (rel: string) => MIME[rel.slice(rel.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";

interface ShareRec {
  roomId: Uint8Array; adminPub: Uint8Array; role: Role; capId: Uint8Array; chain: Uint8Array[]; seed: Uint8Array; kxPriv: Uint8Array;
  keyring: Array<[number, Uint8Array]>; rootPath: string; kind: "note" | "folder"; kRoot?: Uint8Array; noteDocId?: Uint8Array;
  /** false from mountShare until the first catch-up: share kind, note doc and tree are unknown until then */
  joined?: boolean;
}

/** Hooks for the Worker host (SPEC 4.3); not part of the 4.1 API. */
export interface EngineInternals {
  /** around every import of remote op bytes: phase 0 before, 1 after (the 300 ms decode watchdog, 4.3 item 5) */
  onImport?(phase: 0 | 1, roomIdB64u: string, opHashHex: string, capIdB64u: string | undefined): void;
  /** an import trapped inside WASM: the instance may be poisoned */
  onTrap?(roomIdB64u: string, opHashHex: string, capIdB64u: string | undefined): void;
  /** a doc left WASM (hydration cap): the Worker host checks memory here (SPEC 4.3 item 4) */
  onEvict?(): void;
  /** test override of the hydration cap (SPEC 4.3 item 3); Infinity turns cold docs off */
  hydrationCap?: number;
  /** catch-up entries are imported one by one, never batched (set after a batch hung or trapped in a Worker, so the
   *  watchdog can name the op) */
  noBatch?: boolean;
  /** set by createEngine: loaded (hydrated) and cold docs over all shares, and bytes of doc data held in memory */
  docStats?(): { hot: number; cold: number; maxHot: number; hydrations: number; evictions: number; heldBytes: number };
  /** set by createEngine: resolves once persisted shares are restored */
  ready?: Promise<void>;
  /** PB build gate (UNIFIED-SPEC 2.5.1): called with each remote entry's scratch-import reading, before the entry
   *  commits; `headHad` says whether the accepted doc already held the entry's changes at that moment */
  onScratch?(r: { roomIdB64u: string; docIdHex: string; capIdB64u?: string; scratch: Scratch; headHad: boolean }): void;
  /** kill-suite null arms (UNIFIED-SPEC 6.2): each named defence off. Production never sets it. */
  mutant?: Partial<Record<EngineMutant, boolean>>;
}
/** B6 adopter stagger step (2.7) */
export const ADOPT_STEP_MS = 5000;
/** 2.6 pause-violation revoke delay (ADMIN device, after its pause is acknowledged) */
export const PAUSE_REVOKE_MS = 5000;
/** presence (5.9): a caret lasts its ttl unless re-sent; an editor re-sends every heartbeat; a received ttl is capped */
export const PRESENCE_TTL_MS = 30_000, PRESENCE_HEARTBEAT_MS = 10_000, PRESENCE_TTL_MAX_MS = 60_000;
const sameFr = (a: Array<{ peer: string; counter: number }>, b: Array<{ peer: string; counter: number }>) => a.length === b.length && a.every((f) => b.some((g) => g.peer === f.peer && g.counter === f.counter));
/** P0-5: the ADMIN device re-signs a claimed Edit link's cert this close to its end, this far out, checking this often */
export const RENEW_BEFORE_S = 6 * 3600, RENEW_TTL_S = 30 * 86400, RENEW_CHECK_MS = 30 * 60_000;
/** AINV-05 governor: trip at 20 within 60 s, 300 s silence, throttle at 12 within 30 s */
export const LOOP_TRIP = 20, LOOP_TRIP_MS = 60_000, LOOP_SILENCE_MS = 300_000, LOOP_THROTTLE = 12, LOOP_THROTTLE_MS = 30_000;
export type EngineMutant = "noModeRule" | "noPauseHold" | "allowAgentProtectedPaths" | "sponsorOverridesOwner" | "noSponsorCeiling" | "noSponsorCascade" | "noPathJail"
  | "noPeerBinding" | "noInboundWipeGuard" | "naiveCheckoutRollback" | "perEditRandomAgentPeer" | "firstOnlyBatchRevoke" | "authedOnlyRecipients" | "hashOnlyGovernor" | "agentCheckpointQuorum" | "dense2dLcs" | "noDepthCap" | "randomDocId" | "byteExactPaths" | "noTreeMirror" | "noViewPatch";
type Verdict = { code: string; rule: string; detail: string };
const frJ = (x: unknown): C.FrontierIds => (Array.isArray(x) ? (x as Array<[string, number]>).map(([p, c]) => [BigInt(p), Number(c)] as [bigint, number]) : []);

/** B5: an edit link's fragment carries the admission secret in the kEpoch slot and zeros in the linkSeed slot */
const unopened = (f: W.FragmentBody) => f.role === 3 && !!f.linkSeed && f.linkSeed.every((b) => b === 0);
/** Claim and open a single-use link's wrap box. The box also holds the link seed, so a spent link derives no cap key
 *  (later rotations wrap to that key). The claim is POST /v1/box/{lookup} with the 16-byte `nonce` as its body: the
 *  relay keeps the box readable to that nonce for 10 min, so a caller that kept the nonce (the Web Guest, in
 *  sessionStorage) can claim again after a lost response or a closed tab. A network failure is retried once with the
 *  same nonce. A relay without the POST route (405) is claimed by the single-shot GET. */
async function claimBox(t: TransportPort, relayUrl: string, f: W.FragmentBody, nonce: Uint8Array): Promise<{ epoch: number; kEpoch: Uint8Array; linkSeed: Uint8Array }> {
  if (nonce.length !== 16) throw new Error("claim nonce must be 16 bytes");
  const url = `${relayUrl.replace(/^ws/, "http")}/v1/box/${b64u(C.linkLookupKey(f.kEpoch))}`;
  const post = () => t.http({ method: "POST", url, headers: { "content-type": "application/octet-stream" }, body: nonce });
  let res = await post().catch(post);
  if (res.status === 405) res = await t.http({ method: "GET", url, headers: {} });
  if (res.status !== 200) throw new C.CryptoError("ERR_LINK_SPENT", `box claim status ${res.status}`);
  return C.openLinkBox(f.kEpoch, res.body);
}
const newNonce = () => crypto.getRandomValues(new Uint8Array(16));
/** An expired link says so before any claim: past expiry its box is gone, and the 404 would read as "already used". */
function refuseExpired(f: W.FragmentBody, nowMs: number): void {
  for (const c of f.certs) { const x = W.decodeCapCert(c).expiresAt; if (x !== 0n && BigInt(nowMs) >= x * 1000n) throw new C.CryptoError("ERR_LINK_EXPIRED", "link expired"); }
}
/** Claim a single-use link once and return it opened (real kEpoch and link seed in the fragment): an opened link
 *  mounts without a claim, so one agent key can serve several engine states (obmp-agent mount, one-shot, mcp). The
 *  opened text is a reusable key until revoked or expired; keep it where the raw key was kept. Other invites come
 *  back unchanged. `nonce` (16 bytes) is the claim nonce of claimBox: a caller that keeps it can claim again within
 *  10 min. An expired link throws ERR_LINK_EXPIRED before any claim (`nowMs`: the caller's clock). */
export async function claimLink(t: TransportPort, relayUrl: string, invite: Invite, nonce: Uint8Array = newNonce(), nowMs = Date.now()): Promise<Invite> {
  const inv = C.parseInvite(invite);
  if (inv.kind !== "link" || !unopened(inv.body)) return invite;
  refuseExpired(inv.body, nowMs);
  const opened = await claimBox(t, relayUrl, inv.body, nonce);
  return "v1." + b64u(W.encodeFragmentBody({ ...inv.body, ...opened }));
}

export function createEngine(o: EngineOptions, x: EngineInternals = {}): Engine {
  // SPEC 4.3 item 6: Loro's instance-wide budget at 24 MiB on mobile (watermark: idle docs are reclaimed, imports never
  // fail on it); the Worker recycle of item 4 stays the hard bound
  if (o.platform === "mobile") { try { setGlobalMemoryBudget({ highWatermarkBytes: 24 * 1024 * 1024, targetWatermarkBytes: 16 * 1024 * 1024 }); } catch { /* recycle path only */ } }
  const listeners = { status: new Set<(x: EngineEvent) => void>(), presence: new Set<(x: EngineEvent) => void>(), alert: new Set<(x: EngineEvent) => void>(), policy: new Set<(x: EngineEvent) => void>(), op: new Set<(x: EngineEvent) => void>() };
  const emit = (x: EngineEvent) => { const set = listeners[x.type]; for (const cb of set) { try { cb(x); } catch { /* listener errors never reach the engine */ } } };
  const handles = new Map<string, Share>();
  let syncScope: SyncScope | null = o.syncScope ?? null;   // P0-5: what Obsidian Sync syncs (plugin)
  let device: { seed: Uint8Array; kxPriv: Uint8Array; nonceSecret: Uint8Array } | null = null;
  /** P1-5: this engine's presence session tag (14 bits); holders of one cap are listed apart by it. Drawn outside the
   *  RandomPort, so seeded test runs keep every other random draw. */
  const sessionTag = crypto.getRandomValues(new Uint16Array(1))[0] & 0x3fff;

  async function key(name: string, n = 32): Promise<Uint8Array> {
    const k = await o.keys.get(name);
    if (k) return k;
    const v = rnd(o, n); await o.keys.set(name, v); return v;
  }
  async function dev() {
    if (!device) device = { seed: await key("device:sign"), kxPriv: await key("device:kx"), nonceSecret: o.platform === "web" ? rnd(o, 32) : await key("device:nonce") };
    return device;
  }
  async function saveRec(r: ShareRec) {
    await o.keys.set(`share:${b64u(r.roomId)}`, enc(r));
    const list = new Set<string>(dec<string[]>((await o.keys.get("shares")) ?? A("[]"))); list.add(b64u(r.roomId));
    await o.keys.set("shares", enc([...list]));
  }

  /** P0-3: two shares never own one path; a root equal to, inside or above a mounted share's root is refused */
  function refuseOverlap(root: string) {
    const c = root.replace(/\/+$/, "");
    for (const h of handles.values()) {
      const r = h.rec.rootPath;
      if (c === r || c.startsWith(r + "/") || r.startsWith(c + "/") || c === "") throw new C.CryptoError("ROOT_OVERLAP", `${JSON.stringify(root)} overlaps the share at ${JSON.stringify(r)}`);
    }
  }

  class Share implements ShareHandle {
    room: RoomClient; docs: DocSet; roomIdB64u: string; role: Role;
    /** bound views per file: Obsidian can open one note in several panes (design-gate plain 16) */
    bound = new Map<string, Set<{ editor: EditorPort; unbind: () => void }>>();
    presencePeers = new Map<string, { capIdB64u: string; name: string; initials: string; colorIdx: number; shape: number; agent: boolean; path?: string; anchor?: number; head?: number; exp: number; at?: W.PresencePlain }>();
    /** presence upkeep: the sweep fires at the earliest peer expiry; the heartbeat re-sends this device's last editor
     *  presence so an idle reader outlives the ttl; `mine` is the last presence sent since the last leave */
    presSweepT: unknown = null; presHbT: unknown = null; presResolveT: unknown = null; mine: { plain: W.PresencePlain; hb: boolean } | null = null;
    persistT: unknown = null;
    rec: ShareRec;
    /** Resolves at the first catch-up of a mounted share (at once for a created or already joined one). Path calls
     *  wait for it: before it a note share looks like an empty folder, and bind() would create a phantom file. */
    firstSync: Promise<void>; private joinedNow: () => void = () => undefined; private joinFailed: (e: Error) => void = () => undefined;
    /** Resolves at the first catch-up of this engine instance (a Worker respawn rebinds editors after it, 4.3). */
    bootSync: Promise<void>; private bootNow: () => void = () => undefined;
    /** Resolves at bootSync, or before it when the relay is out of reach (a connect that fails, a socket that closes,
     *  a detach): a rebind after a Worker recycle while offline runs on the stored state (R9) */
    rebindReady: Promise<void>; private rebindNow: () => void = () => undefined;
    constructor(rec: ShareRec, hedger: C.Hedger, peer: bigint) {
      this.rec = rec;
      this.bootSync = new Promise<void>((r) => { this.bootNow = r; });
      this.rebindReady = new Promise<void>((r) => { this.rebindNow = r; });
      void this.bootSync.then(() => this.rebindNow());
      // A share that detaches before its first catch-up rejects waiting path calls (read/bind/agentEdit) rather than
      // leaving them pending forever.
      this.firstSync = rec.joined === false ? new Promise<void>((r, j) => { this.joinedNow = r; this.joinFailed = j; }) : Promise.resolve();
      this.firstSync.catch(() => undefined);
      this.roomIdB64u = b64u(rec.roomId); this.role = rec.role;
      const keyring = new Map(rec.keyring);
      this.docs = this.makeDocs(peer);
      const me: Me = { capId: rec.capId, seed: rec.seed, kxPriv: rec.kxPriv, chain: rec.chain, role: rec.role };
      this.room = new RoomClient({
        roomId: rec.roomId, adminPub: rec.adminPub, me, keyring, transport: o.transport, relayUrl: o.relayUrl, store: o.store, clock: o.clock, random: o.random, hedger,
        hooks: this.roomHooks(), mutant: { noSponsorCascade: x.mutant?.noSponsorCascade, agentCheckpointQuorum: x.mutant?.agentCheckpointQuorum },
      });
      this.room.headerSource = null;
      if (o.disk) this.disk = new DiskPeer(this.diskHost(o.disk));
    }
    /** judge shadows of hot docs (P0-2): a live entry is judged on its doc's shadow, not on a fork per entry */
    shadows = new Shadows(8);
    makeDocs(peer: bigint): DocSet {
      const d = this.makeDocsRaw(peer);
      d.onDrop = (k) => this.shadows.drop(k);
      d.onEvents = (doc, ev) => { if (this.mirror?.doc === doc) this.mirror.apply(ev); };
      // hydration cap (SPEC 4.3 item 3, ADR-04): evicted docs live in StorePort 'docs' (snapshot) and 'pend' (updates)
      const sk = (k: string) => `${this.roomIdB64u}:${k}`;
      // one reopen at a time: a spill keeps several writes in flight, and each may see the closed database (FM-13)
      let reopening: Promise<void> | null = null;
      const reopen = () => (reopening ??= o.store.reopen().finally(() => { reopening = null; }));
      const retry = async <T>(f: () => Promise<T>) => { try { return await f(); } catch (e) { if ((e as Error).name !== "InvalidStateError") throw e; await reopen(); return f(); } };
      d.cap = x.hydrationCap ?? HYDRATION_CAP[o.platform];
      if (!Number.isFinite(d.cap)) return d;
      d.io = {
        getSnap: (k) => retry(() => o.store.get("docs", sk(k))),
        putSnap: (k, v) => retry(() => o.store.put("docs", sk(k), v)),
        getPend: async (k) => { const b = await retry(() => o.store.get("pend", sk(k))); return b ? unpackList(b) : null; },
        putPend: (k, v) => retry(() => o.store.put("pend", sk(k), packList(v))),
        delPend: (k) => retry(() => o.store.del("pend", sk(k))),
      };
      d.onEvict = () => x.onEvict?.();
      // a cold doc's whole state came from the relay: it is the synced base for a trim-epoch rejoin (4.6)
      d.onHydrate = (id, doc) => { if (!this.syncedFr.has(hex(id))) this.syncedFr.set(hex(id), doc.frontiers()); };
      return d;
    }
    makeDocsRaw(peer: bigint): DocSet {
      return new DocSet(peer, {
        remoteImport: (oh, f) => {
          if (this.room.quarantined.has(oh)) return false;
          x.onImport?.(0, this.roomIdB64u, oh, undefined);
          try { f(); } catch (err) { if (err instanceof WebAssembly.RuntimeError) x.onTrap?.(this.roomIdB64u, oh, undefined); throw err; }
          finally { x.onImport?.(1, this.roomIdB64u, oh, undefined); }
          return true;
        },
        rejectRemote: (id, oh, why) => {
          // a cold doc's update counted in confirmed_vv when it was queued: take it back out (design-gate R3)
          if (oh) this.room.unconfirm(id, oh);
          if (oh) this.room.quarantine(this.quarDocOf(oh, id), null, `import failed: remote update rejected: ${why}`);
          else emit({ type: "alert", alert: { code: "ERR_DECODE_QUARANTINED", roomIdB64u: this.roomIdB64u, detail: `queued update of doc ${hex(id)} rejected: ${why}` } });
        },
        lostCheckpoint: (id) => this.room.fail("ERR_DECODE_QUARANTINED", `checkpoint doc ${hex(id)} quarantined: the share cannot be rebuilt without it`),
        mintPeer: (old) => {
          // PB (2.5.1): a re-mint keeps tag32(cap_id); only the 31 free bits change
          const pb = rnd(o, 4);
          if (pb.every((x) => x === 0)) pb.set(C.sha256(cat(A("obmp-repeer-v1"), this.rec.capId, u64(old), u64(BigInt(o.clock.now())), u32(this.room.head ? Number(this.room.head.seq % 4294967296n) : 0))).slice(0, 4));
          let peer = C.boundPeer(this.rec.capId, new DataView(pb.buffer).getUint32(0));
          if (peer === old) peer = C.boundPeer(this.rec.capId, (Number(old & 0x7fffffffn) + 1) & 0x7fffffff);
          void o.store.put("peer", this.roomIdB64u, u64(peer)).catch(() => undefined);
          emit({ type: "alert", alert: { code: "PEER_ID_COLLISION", roomIdB64u: this.roomIdB64u, detail: "peer id reused remotely; minted a new one" } });
          return peer;
        },
        localUpdate: (docId, u, meta) => { this.frDirty.add(hex(docId)); if (this.role >= 3) void this.room.submit(C.opPlain(docId, 1, u), W.FT.OP_DELTA, meta); this.schedulePersist(); if (eq(docId, INDEX_DOC_ID)) this.checkFiles(); else { this.disk?.onDocChanged(docId, false); this.presenceDocChanged(docId); } },
        changed: (id, by) => {
          { const k = hex(id); if (this.docs.docs.has(k)) this.frDirty.add(k); }   // read only for hot docs (drained); a cold doc read on hydration
          this.schedulePersist();
          if (eq(id, INDEX_DOC_ID)) { this.checkFiles(); this.checkRenewals(); if (by !== "localImport") { void Promise.resolve().then(() => { this.moveBeatsDelete(); this.foldTwins(); }); this.scheduleReconcile(); } }
          else if (by !== "localImport" && by !== "checkout") { this.untrashOnEdit(id); this.disk?.onDocChanged(id, true); }
          if (!eq(id, INDEX_DOC_ID)) this.presenceDocChanged(id);
        },
      });
    }
    roomHooks(): RoomClient["o"]["hooks"] {
      return {
          judges: true,
          judgeOwn: (docId, kind, body, seq, spans) => this.judgeOwn(docId, kind, body, seq, spans),
          holdOutbox: () => this.ownPaused(),
          apply: async (a) => {
            // barrier entries (agent authors, the policy doc) are judged against the exact accepted state before them,
            // so the buffer is imported first; they are never batched (2.4: sequence order). Ordinary entries, live
            // ones included, wait in the buffer until the room's flush (end of an OP_BATCH, or of a run of queued
            // OP_FANOUT frames): Loro's import of a concurrent op costs O(history), so one import per run (KILL-12)
            const barrier = this.isBarrier(a);
            if (!barrier && a.kind === 1 && !a.checkpoint && !x.noBatch && this.docs.isHot(a.docId)) { this.replayBuf.push(a); return; }
            // Plan 2: tail entries wait until the checkpoint docs are in (barrier entries judge against that state)
            if (this.room.checkpointPending && !a.checkpoint) { this.replayBuf.push(a); return; }
            if (!a.checkpoint) { this.flushReplay(); while (this.replayWait) await this.replayWait; }
            if (!a.checkpoint && a.author && a.kind === 1 && !this.docs.isHot(a.docId) && (this.isAgentAuthor(a) || this.foreignSpans(a).length)) await this.docs.ensure(a.docId);
            const cap = a.capId ? b64u(a.capId) : undefined, oh = a.opHash ?? "";
            // judge (its scratch imports) and import run in one watched window (4.3 item 5, design-gate C18)
            const done = this.watched(oh, cap, () => {
              if (!a.checkpoint && a.author) { const v = this.judgeEntry(a); if (v) { this.rejectEntry(a, v); return true; } }
              if (a.kind === 2) { this.keepProposal(a.docId, a.update, a.capId ?? undefined); a.confirm?.(); return true; }
              if (!a.checkpoint && x.onScratch && this.docs.isHot(a.docId)) this.scratch([a]);
              if (a.checkpoint) this.docs.importSnapshot(a.docId, a.update, oh || undefined); else this.docs.importRemote(a.docId, a.update, a.replay === true, oh, a.endVV, a.meta);
              return false;
            });
            if (done) return;
            this.accepted(a);
            if (!this.room.outbox.length && this.docs.isHot(a.docId)) this.syncedFr.set(hex(a.docId), this.docs.get(a.docId).frontiers());
          },
          alert: (code, detail, capId) => { emit({ type: "alert", alert: { code, roomIdB64u: this.roomIdB64u, detail, capIdB64u: capId ? b64u(capId) : undefined } }); if (code === "ANCHOR_PRUNED") void this.rejoinAsDiskPeer(); if (code === "ERR_RELAY_ROLLBACK" || code === "ERR_RELAY_EQUIVOCATION") this.disk?.halt(code); },
          unreachable: () => this.rebindNow(),
          status: () => { if (this.room.state === "offline" || this.room.state === "detached") this.rebindNow(); this.presenceOnStatus(); this.armRenew(); this.persistKeys(); this.emitStatus(); if (this.room.state === "detached" && this.rec.joined === false) this.joinFailed(new Error("share detached before its first sync")); },
          presence: (p) => this.onPresence(p.capId, p.plain),
          // PEER_GONE: every entry of that cap goes (one cap may be listed under several keys)
          peerGone: (capId) => { const k = b64u(capId); let n = 0; for (const [key, x] of this.presencePeers) if (x.capIdB64u === k) { this.presencePeers.delete(key); n++; } if (n) this.emitPresence(); },
          snapshotDocs: async () => { this.flushReplay(true); while (this.replayWait) await this.replayWait; await this.adoptPending(); return this.docs.allSnapshots(); },
          flush: () => this.flushReplay(),
          settle: async () => { this.flushReplay(true); while (this.replayWait) await this.replayWait; await this.docs.verifyCold(); },
          watched: (key, f, capId) => this.watched(key, capId ? b64u(capId) : undefined, f),
          coalesce: (docId, updates) => this.docs.mergeUpdates(docId, updates),
          beforeFlush: () => this.disk?.dropRedundantOffline(),
          docVV: () => [],
          stamp: (st) => { const f = () => { if (this.disk && this.deviceTag) this.disk.onStamp(st.docId, st.h128, st.frontiers, st.deviceTag, eq(st.deviceTag, this.deviceTag)); }; if (this.replayBuf.length && (this.room.checkpointPending || this.replayWait)) this.replayAfter.push(f); else { this.flushReplay(); f(); } },
          synced: () => { this.flushReplay(true); return this.onSynced(); },
          drained: () => {
            this.flushReplay(); if (this.rejoining) return;
            // perf-op: a drain follows every acked keystroke; only a doc that changed since its last snapshot (or was
            // rebuilt, or has none) is read again, the rest keep frontiers that are still exact
            for (const [k, e] of this.docs.docs) if (this.frDirty.has(k) || this.frDoc.get(k) !== e.doc || !this.syncedFr.has(k)) { this.syncedFr.set(k, e.doc.frontiers()); this.frDoc.set(k, e.doc); }
            this.frDirty.clear();
          },
      };
    }
    /** scratch-import reading of remote entries for one hot doc, in sequence order, before they commit */
    scratch(list: Applied[]) {
      const doc = this.docs.get(list[0].docId);
      scratchJudge(doc, list.map((a) => a.update), (i, sc) => {
        const a = list[i], have = vvOf(doc);
        const headHad = sc.spans.length > 0 && sc.spans.every((sp) => (have.get(String(sp.peer)) ?? 0) >= sp.to);
        x.onScratch!({ roomIdB64u: this.roomIdB64u, docIdHex: hex(a.docId), capIdB64u: a.capId ? b64u(a.capId) : undefined, scratch: sc, headHad });
        return true;
      });
    }
    // ---------- catch-up import batching ----------
    replayBuf: Applied[] = [];
    replayAfter: Array<() => void> = [];
    /** Imports the buffered catch-up entries. While the room still has to import a checkpoint the tail depends on, the
     *  entries wait for it (unless forced): imported first they would sit pending in Loro and cost the walk twice. */
    flushReplay(force = false) {
      if (this.replayWait) return;    // U4: a cold doc loads for a buffered entry; the rest keeps its order behind it
      if (!force && this.room.checkpointPending && this.replayBuf.length) return;
      const after = this.replayAfter; this.replayAfter = [];
      let waiting = false;
      try { waiting = this.importReplay(); } finally { if (waiting) this.replayAfter = after.concat(this.replayAfter); else for (const f of after) f(); }
    }
    /** U4: the cold doc a buffered entry is judged against is loading (live entries wait for it too) */
    replayWait: Promise<void> | null = null;
    private replayTried: Applied | null = null;
    /** an entry judged against its doc's content (agent author, unbound peers) whose doc is cold: the live path awaits
     *  ensure() for it; catch-up replay does the same before judging, so a valid entry is never refused as unverifiable */
    private needsDoc(a: Applied): boolean {
      return !!a.author && a.kind === 1 && !a.checkpoint && a !== this.replayTried && this.docs.has(a.docId) && !this.docs.isHot(a.docId) && (this.isAgentAuthor(a) || this.foreignSpans(a).length > 0);
    }
    /** returns true when it stopped to load a cold doc (the rest of the buffer is back in replayBuf) */
    private importReplay(): boolean {
      if (!this.replayBuf.length) return false;
      const buf = this.replayBuf; this.replayBuf = [];
      // runs of ordinary entries are batched per doc; a barrier entry (agent author, policy doc, kind 2, checkpoint)
      // splits the runs and is judged and imported alone, in sequence order
      let run: Applied[] = [];
      for (let i = 0; i < buf.length; i++) {
        const a = buf[i];
        if (!this.isBarrier(a) && a.kind === 1 && !a.checkpoint && this.docs.isHot(a.docId)) { run.push(a); continue; }
        if (run.length) { this.importRun(run); run = []; }
        if (this.needsDoc(a)) {
          this.replayBuf = buf.slice(i).concat(this.replayBuf);
          this.replayWait = this.docs.ensure(a.docId).catch(() => undefined).then(() => { this.replayTried = a; this.replayWait = null; this.flushReplay(true); });
          return true;
        }
        this.importOne(a);
      }
      if (run.length) this.importRun(run);
      return false;
    }
    /** one buffered barrier entry: judge, then import (cold docs take the pending path) */
    private importOne(a: Applied) {
      if (a.checkpoint) { this.docs.importSnapshot(a.docId, a.update, a.opHash || undefined); return; }
      const cap = a.capId ? b64u(a.capId) : undefined, oh = a.opHash ?? "";
      let judged = false;
      try {
        this.watched(oh, cap, () => {
          if (a.author) { const v = this.judgeEntry(a); if (v) { this.rejectEntry(a, v); return; } }
          if (a.kind === 2) { this.keepProposal(a.docId, a.update, a.capId ?? undefined); a.confirm?.(); return; }
          judged = true;
          this.docs.importRemote(a.docId, a.update, a.replay === true, oh, a.endVV, a.meta); this.accepted(a);
        });
      }
      catch (err) { if (err instanceof WebAssembly.RuntimeError) return; if (!judged) throw err; if (oh) this.room.quarantine(this.quarDocOf(oh, a.docId), a.capId, `import failed: ${(err as Error).message}`); }
    }
    /** one watched window (4.3 item 5): every remote decode of `f` (judge scratch imports, the import itself) is under
     *  the Worker's decode watchdog; a WASM trap is reported, then rethrown */
    private watched<T>(oh: string, cap: string | undefined, f: () => T): T {
      x.onImport?.(0, this.roomIdB64u, oh, cap);
      try { return f(); }
      catch (err) { if (err instanceof WebAssembly.RuntimeError) x.onTrap?.(this.roomIdB64u, oh, cap); throw err; }
      finally { x.onImport?.(1, this.roomIdB64u, oh, cap); }
    }
    private importRun(buf: Applied[]) {
      const byDoc = new Map<string, Applied[]>();
      for (const a of buf) { const k = hex(a.docId); const l = byDoc.get(k); if (l) l.push(a); else byDoc.set(k, [a]); }
      for (const all of byDoc.values()) {
        const id = all[0].docId;
        // PB (2.5.1) for ordinary authors: spans on peers not bound to the author must be verified derived peers
        let list = all;
        // a run of one names its op for the watchdog; a longer run is a "batch" (the respawn replays one by one)
        const one = all.length === 1 ? all[0] : null, joh = one ? one.opHash ?? "" : "batch", jcap = one?.capId ? b64u(one.capId) : undefined;
        // one watched window (4.3 item 5, design-gate C14): the PB judge, the scratch read and the import of the run
        let ok = false, single: Applied | null = null;
        try {
          this.watched(joh, jcap, () => {
            if (all.some((a) => a.author && this.foreignSpans(a).length)) {
              const doc = this.docs.get(id);
              const keep = this.shadows.judgeMany(hex(id), doc, all.map((a) => a.update), (i, sc, fork) => { const a = all[i]; const f = a.author ? this.foreignSpans(a) : []; const bad = f.length ? this.verifyDerived(a.docId, sc, f, fork) : null; if (bad) this.rejectEntry(a, { code: "ERR_PEER_UNBOUND", rule: "PB", detail: bad }); return !bad; });
              list = all.filter((_a, i) => keep[i]);
              if (!list.length) return;
            }
            if (x.onScratch && this.docs.isHot(id)) this.scratch(list);
            if (!this.docs.isHot(id)) return;
            if (list.length > 1) {
              try { this.docs.importRemoteBatch(id, list.map((a) => ({ update: a.update, own: a.replay === true, endVV: a.endVV, meta: a.meta }))); ok = true; for (const a of list) this.accepted(a); }
              catch (err) { if (err instanceof WebAssembly.RuntimeError) throw err; }
            } else {
              const a = list[0]; single = a; ok = true;
              this.docs.importRemote(a.docId, a.update, a.replay === true, a.opHash ?? "", a.endVV, a.meta); this.accepted(a);
            }
          });
        }
        catch (err) {
          if (err instanceof WebAssembly.RuntimeError) return;          // reported by the window; the Worker is replaced
          const a = single as Applied | null;
          if (!a) throw err;
          const oh = a.opHash ?? "";
          if (oh) this.room.quarantine(this.quarDocOf(oh, a.docId), a.capId, `import failed: ${(err as Error).message}`); else emit({ type: "alert", alert: { code: "ERR_DECODE_QUARANTINED", roomIdB64u: this.roomIdB64u, detail: `checkpoint doc: ${(err as Error).message}` } });
        }
        if (!list.length) continue;
        // a cold doc's entries queue (no decode); after a failed batch import each entry gets its own window, so a bad
        // entry is quarantined alone, as on the unbatched path
        if (!ok) for (const a of list) {
          const cap = a.capId ? b64u(a.capId) : undefined, oh = a.opHash ?? "";
          x.onImport?.(0, this.roomIdB64u, oh, cap);
          try { this.docs.importRemote(a.docId, a.update, a.replay === true, oh, a.endVV, a.meta); this.accepted(a); }
          catch (err) { if (err instanceof WebAssembly.RuntimeError) { x.onTrap?.(this.roomIdB64u, oh, cap); return; } if (oh) this.room.quarantine(this.quarDocOf(oh, a.docId), a.capId, `import failed: ${(err as Error).message}`); else emit({ type: "alert", alert: { code: "ERR_DECODE_QUARANTINED", roomIdB64u: this.roomIdB64u, detail: `checkpoint doc: ${(err as Error).message}` } }); }
          finally { x.onImport?.(1, this.roomIdB64u, oh, cap); }
        }
        if (!this.room.outbox.length && this.docs.isHot(id)) this.syncedFr.set(hex(id), this.docs.get(id).frontiers());
      }
    }
    // ---------- import rules (UNIFIED-SPEC 2.4 to 2.6) ----------
    isAgentAuthor(a: Applied): boolean { return !!a.author && C.isAgent(a.author.certs[0]); }
    isBarrier(a: Applied): boolean { return this.isAgentAuthor(a) || eq(a.docId, POLICY_DOC_ID) || a.kind !== 1; }
    pol(): Policy { return policyOf(this.docs.get(POLICY_DOC_ID)); }
    /** paths the index gives a doc, from one doc -> paths map rebuilt only when the index frontiers move (a catch-up
     *  replay judges thousands of entries against one index state: a tree walk per entry is quadratic) */
    private pathMap: { fr: string; m: Map<string, string[]> } | null = null;
    docPaths(docIdB64u: string): string[] {
      const index = this.docs.index(), fr = JSON.stringify(index.frontiers());
      if (this.pathMap?.fr !== fr) {
        const m = new Map<string, string[]>();
        for (const n of treeNodes(index).values()) if (n.docId) { const l = m.get(n.docId); if (l) l.push(n.path); else m.set(n.docId, [n.path]); }
        this.pathMap = { fr, m };
      }
      return [...(this.pathMap.m.get(docIdB64u) ?? [])];
    }
    /** spans of an entry on Loro peers not bound to its author (2.5.1); [] under the `noPeerBinding` null arm */
    foreignSpans(a: Applied): Array<{ peer: bigint; from: number; to: number }> {
      // the KA2 null arm (random ingest peer ids) models a build without derived peers, where PB has nothing to check
      if (x.mutant?.noPeerBinding || this.disk?.h.mutant?.randomPeer || !a.author || a.kind !== 1) return [];
      try { return (a.spans ?? headerSpans(a.update)).filter((sp) => !C.peerBoundTo(sp.peer, a.author!.capId)); } catch { return []; }
    }
    /** a derived peer (ingest, repair, redelete: 5.14) re-hashes from its commit message; agents never use one */
    verifyDerived(docId: DocId, sc: Scratch, foreign: Array<{ peer: bigint }>, fork?: LoroDoc): string | null {
      if (sc.error) return null;            // undecodable: the import that follows quarantines it (KILL-11)
      if (!sc.changes) return "spans on an unbound peer, changes unreadable";
      const fp = new Set(foreign.map((f) => f.peer));
      for (const ch of sc.changes) {
        if (!fp.has(ch.peer)) continue;
        let m: Record<string, unknown> | null; try { m = ch.message ? JSON.parse(ch.message) as Record<string, unknown> : null; } catch { m = null; }
        let want: bigint | null = null;
        try {
          if (m?.kind === "disk" && typeof m.b3 === "string" && m.b3.length === 64) {
            want = C.ingestPeerB3(docId, frJ(m.base), unhex(m.b3), Number(m.algo ?? 1));
            // the peer hashes the disk bytes: the change must project to exactly those bytes (5.14), under the doc's path
            // Loro may split one commit into several changes: project at the end of this peer's last change in the entry
            const end = sc.changes.filter((c) => c.peer === ch.peer).reduce((e, c) => (c.counter + c.len > e.counter + e.len ? c : e), ch);
            if (want === ch.peer && fork && !this.projectsTo(docId, fork, end, m.b3, typeof m.path === "string" ? m.path : null)) return `derived peer ${ch.peer}: the change does not project to the bytes its peer hashes`;
          }
          else if (m?.kind === "repair") want = C.repairPeer(docId, frJ(m.of), frJ(m.to));
          else if (m?.kind === "rollback" && typeof m.cap === "string" && /^[0-9a-f]{32}$/.test(m.cap)) want = C.H64(cat(A("obmp-rollback-v1"), docId, unhex(m.cap), u64(BigInt(Number(m.a))), u64(BigInt(Number(m.b))), C.canonFr(frJ(m.fr))));
          else if (m?.kind === "redelete" && Array.isArray(m.repair) && Array.isArray(m.del)) want = C.redeletePeer(docId, BigInt(String(m.repair[0])), Number(m.repair[1]), BigInt(String(m.del[0])), Number(m.del[1]));
        } catch { want = null; }
        if (want === null || want !== ch.peer) return `peer ${ch.peer} is neither bound to the author nor a verified derived peer`;
      }
      return null;
    }
    /** projection of `fork` at the end of change `ch`, under each path the index gives the doc (else the message's), hashes to b3 */
    projectsTo(docId: DocId, fork: LoroDoc, ch: { peer: bigint; counter: number; len: number }, b3: string, msgPath: string | null): boolean {
      const paths = this.docPaths(b64u(docId));
      if (!paths.length && msgPath) paths.push(msgPath);
      if (!paths.length) return false;
      const end = { peer: String(ch.peer) as `${number}`, counter: ch.counter + ch.len - 1 };
      const hits = (at: LoroDoc) => paths.some((p) => hex(C.blake3(A(projectText(at, p)))) === b3);
      // the usual case: the change is the judge shadow's only head, so the shadow is the projection point (no fork)
      const head = fork.frontiers();
      if (head.length === 1 && head[0].peer === end.peer && head[0].counter === end.counter) return hits(fork);
      return withFork(fork, [end], hits);
    }
    private verifySponsored(au: NonNullable<Applied["author"]>) {
      return (cert: Uint8Array) => {
        const c = W.decodeCapCert(cert);
        const chain = eq(c.issuerPub, this.rec.adminPub) ? [cert] : [cert, ...au.chain];
        const v = C.verifyChain(chain, { roomId: this.rec.roomId, adminPub: this.rec.adminPub, mutant: { noSponsorCeiling: x.mutant?.noSponsorCeiling } });
        return { capId: v.leaf.capId, issuerPub: v.leaf.issuerPub, expiresAt: v.leaf.expiresAt };
      };
    }
    /** 2.4 import rules for one entry against the accepted state; null = accept */
    judgeEntry(a: Applied): Verdict | null {
      const au = a.author; if (!au || a.checkpoint) return null;
      const mut = x.mutant ?? {};
      const agent = C.isAgent(au.certs[0]);
      let eff: ReturnType<typeof effective> = null;
      if (agent && !mut.noModeRule) {
        eff = effective(this.pol(), hex(au.capId), mut);
        if (!eff || !(eff.rec.cert instanceof Uint8Array) || !eq(eff.rec.cert, au.chain[0])) return { code: "ERR_AGENT_MODE", rule: "AR4", detail: "agent cap not registered in the policy doc" };
        if (eff.state !== "live") return { code: "ERR_AGENT_MODE", rule: "AR4", detail: `agent is ${eff.state}` };
        if (eff.mode === "read") return { code: "ERR_AGENT_MODE", rule: "AR4", detail: "agent mode is read" };
      } else if (agent) eff = effective(this.pol(), hex(au.capId));
      if (a.kind === 2) return null;
      const pol = eq(a.docId, POLICY_DOC_ID);
      if (pol && agent) return { code: "ERR_UNAUTHORIZED_WRITER", rule: "AR1", detail: "agents never write the policy doc" };
      const foreign = this.foreignSpans(a);
      if (foreign.length && agent) return { code: "ERR_PEER_UNBOUND", rule: "PB", detail: `peer ${foreign[0].peer} is not bound to the author (agents never use derived peers)` };
      if (!pol && !agent && !foreign.length) return null;
      const slug = eff?.rec.slug;
      const ruleCheck = (effects: Effect[]): Verdict | null => {
        if (!mut.allowAgentProtectedPaths) { const r = judgeAR2(effects, slug); if (r) return { code: "ERR_PROTECTED_PATH", rule: "AR2", detail: r }; }
        if (!mut.noModeRule && eff) { const r = judgeAR4(eff.mode, eff.state, effects, slug ?? "", 1); if (r) return { code: "ERR_AGENT_MODE", rule: "AR4", detail: r }; }
        return null;
      };
      const bodyEffects = (appendOnly: boolean): Effect[] => this.docPaths(b64u(a.docId)).map((p) => ({ kind: "body", path: p, node: "file", appendOnly, role: "at" }));
      if (this.docs.has(a.docId) && !this.docs.isHot(a.docId)) {
        // a derived peer re-hashes from commit messages and an agent append is judged on content: both need the doc
        // (apply() and catch-up replay load it first; this is the fallback when it could not be loaded)
        try { this.docs.get(a.docId); } catch (err) {
          if (err instanceof WebAssembly.RuntimeError) throw err;    // a trap goes to the window (design-gate R9)
          if (!foreign.length) return agent ? ruleCheck(bodyEffects(false)) : null;
          return { code: "ERR_PEER_UNBOUND", rule: "PB", detail: "unbound peer on a cold doc not loaded: not verifiable" };
        }
      }
      const before = this.docs.get(a.docId);
      let v: Verdict | null = null;
      this.shadows.judge(hex(a.docId), before, a.update, (_i, sc, fork) => {
        if (foreign.length) { const bad = this.verifyDerived(a.docId, sc, foreign, fork); if (bad) { v = { code: "ERR_PEER_UNBOUND", rule: "PB", detail: bad }; return true; } }
        if (pol) {
          const r = judgeAR1(policyOf(before), policyOf(fork), { capId: au.capId, role: au.role, agent, pub: au.pub, leaf: au.chain[0] }, this.verifySponsored(au));
          if (r) v = { code: "ERR_UNAUTHORIZED_WRITER", rule: "AR1", detail: r };
          return true;
        }
        if (!agent) return true;
        if (sc.error) return true;
        if (sc.changes === null) { v = { code: "ERR_AGENT_MODE", rule: "AR4", detail: "entry effect unreadable (missing deps)" }; return true; }
        if (eq(a.docId, INDEX_DOC_ID)) {
          const ie = indexEffects(before, fork);
          // AINV-01 (1): every tree name an agent writes is a valid relative path (NFC, no "..", "/", NUL, drive letter)
          if (!mut.noPathJail) for (const e of ie.effects) { if (e.role !== "new") continue; const bad = validateRelPath(e.raw ?? e.path); if (bad) { v = { code: "ERR_PATH_TRAVERSAL", rule: "AINV-01", detail: `${bad}: ${JSON.stringify(e.raw ?? e.path)}` }; return true; } }
          if (ie.refused && !mut.allowAgentProtectedPaths) { v = { code: "ERR_PROTECTED_PATH", rule: "AR2", detail: ie.refused }; return true; }
          v = ruleCheck(ie.effects);
        } else {
          // C12: append-only matters only for the handoffs file (records kind: its lines list), so it is computed there:
          // every line before stays as it was, lines only added at the end, nothing else in the doc changed
          let app = false;
          if (this.docPaths(b64u(a.docId)).includes(HANDOFFS_PATH)) {
            const bt = before.getText("body").toString(), at = fork.getText("body").toString();
            const bl = before.getList("lines").toArray(), al = fork.getList("lines").toArray();
            // the first append creates the file: an empty meta may become the records-kind meta, nothing else
            const rest = (d: LoroDoc, created: boolean) => { const j = d.toJSON() as Record<string, unknown>; delete j.body; delete j.lines; if (created) delete j.meta; return JSON.stringify(j); };
            const bm = before.getMap("meta").size, fk = fork.getMap("meta").get("kind");
            const created = bm === 0 && bl.length === 0 && bt === "" && fk === "records";
            app = at.startsWith(bt) && bl.length <= al.length && bl.every((l, i) => l === al[i]) && rest(before, created) === rest(fork, created);
          }
          v = ruleCheck(bodyEffects(app));
        }
        return true;
      });
      if (v) this.shadows.drop(hex(a.docId));   // the shadow took the rejected entry; the doc never will
      return v;
    }
    judgeAt = new Map<string, number>();
    rejected = 0;
    /** a rejected entry: not imported, not confirmed; the alert fires once per (cap, rule, doc) per minute (2.4) */
    rejectEntry(a: Applied, v: Verdict) {
      this.rejected++;
      if (v.rule === "AR4" && a.capId) this.pauseViolation(a.capId);
      const k = `${a.capId ? hex(a.capId) : "-"}:${v.rule}:${hex(a.docId)}`, now = o.clock.now(), t = this.judgeAt.get(k);
      if (t !== undefined && now - t < 60000) return;
      this.judgeAt.set(k, now);
      emit({ type: "alert", alert: { code: v.code, roomIdB64u: this.roomIdB64u, path: this.pathForDoc(a.docId), capIdB64u: a.capId ? b64u(a.capId) : undefined, detail: `entry ${a.seq} (${v.rule}): ${v.detail}` } });
    }
    /** own acknowledged entries pass the author-level rules before they count in confirmed_vv (E-A9 B14) */
    ownAgent: { chain: Uint8Array; agent: boolean } | null = null;
    ownAgentFlag(): boolean { const c0 = this.rec.chain[0]; if (this.ownAgent?.chain !== c0) this.ownAgent = { chain: c0, agent: C.isAgent(W.decodeCapCert(c0)) }; return this.ownAgent.agent; }
    judgeOwn(_docId: DocId, _kind: number, body?: Uint8Array, seq?: bigint, spans?: Array<{ peer: bigint; from: number; to: number }>): boolean {
      const c0 = this.rec.chain[0];
      if (this.ownAgent?.chain !== c0) this.ownAgent = { chain: c0, agent: C.isAgent(W.decodeCapCert(c0)) };
      this.turn(_docId, hex(this.rec.capId), this.ownAgent.agent);
      if (body && seq !== undefined) this.ledgerOwn(_docId, body, seq, spans);
      if (!this.ownAgent.agent || x.mutant?.noModeRule) return true;
      const eff = effective(this.pol(), hex(this.rec.capId));
      let ok = !!eff && eff.rec.cert instanceof Uint8Array && eq(eff.rec.cert, this.rec.chain[0]) && eff.state === "live" && eff.mode !== "read";
      // C15: the path rules receivers apply to a file entry (AR1 policy doc, AR2 protected paths, AR4 propose mode)
      let why = "own entry outside the agent's effective mode or state";
      if (ok && eff && _kind === 1 && !eq(_docId, INDEX_DOC_ID)) {
        let bad: string | null = null;
        if (eq(_docId, POLICY_DOC_ID)) bad = "agents never write the policy doc";
        else {
          const effects: Effect[] = this.docPaths(b64u(_docId)).map((p) => ({ kind: "body", path: p, node: "file", appendOnly: p === HANDOFFS_PATH, role: "at" }));
          if (effects.length) bad = (x.mutant?.allowAgentProtectedPaths ? null : judgeAR2(effects, eff.rec.slug)) ?? judgeAR4(eff.mode, eff.state, effects, eff.rec.slug ?? "", 1);
        }
        if (bad) { ok = false; why = `own entry refused by the import rules: ${bad}`; }
      }
      if (!ok) {
        emit({ type: "alert", alert: { code: "ERR_AGENT_MODE", roomIdB64u: this.roomIdB64u, detail: why } });
        // C8 (2.6): every other device refuses this entry, so this replica's doc no longer matches the room's
        const k = hex(_docId);
        if (!this.divergedDocs.has(k)) { this.divergedDocs.add(k); emit({ type: "alert", alert: { code: "DIVERGED", roomIdB64u: this.roomIdB64u, path: this.pathForDoc(_docId), detail: `own entry ${seq ?? "?"} refused by the import rules: rebuild this replica` } }); }
      }
      return ok;
    }
    /** C8: docs where an own acknowledged entry failed the rules every receiver applies */
    divergedDocs = new Set<string>();
    /** P0-5: the plugin read Obsidian Sync's settings and found it syncing this share's folder (dual-channel mode) */
    syncDual = false;
    async setDual(on: boolean): Promise<void> { this.syncDual = on; this.applyDual(); }
    /** dual-channel mode from Sync: an explicit setDual, or the engine's Sync scope covering this share's root */
    dualWanted(): boolean { return this.syncDual || scopeCovers(syncScope, this.rec.rootPath); }
    applyDual() { this.disk?.setDual(this.dualWanted()); }
    // P0-4: local deletes the mass-delete guard held unsent (Share delete | Undo banner)
    async heldDeletes(): Promise<string[]> { return this.disk?.heldDeletes() ?? []; }
    async shareDeletes(): Promise<number> { const n = (await this.disk?.shareDeletes()) ?? 0; this.emitStatus(); return n; }
    async undoDeletes(): Promise<number> { const n = (await this.disk?.undoDeletes()) ?? 0; this.emitStatus(); return n; }
    async diverged(): Promise<Array<{ docIdB64u: string; path?: string }>> { return [...this.divergedDocs].map((k) => ({ docIdB64u: b64u(unhex(k)), path: this.pathForDoc(unhex(k)) })); }
    /** C19: an agent key paused in the policy doc sends nothing; its queued ops go out on resume */
    private pausedLast = false;
    ownPaused(): boolean {
      if (!this.ownAgentFlag() || x.mutant?.noPauseHold || x.mutant?.noModeRule) return false;   // a build that ignores its mode ignores the hold too
      const p = effective(this.pol(), hex(this.rec.capId))?.state === "paused";
      this.pausedLast = p; return p;
    }
    /** C46: entries not imported here; the doc is known when the entry decrypted but Loro refused it */
    private quarDoc = new Map<string, string>();
    quarDocOf(oh: string, docId: DocId): string { this.quarDoc.set(oh, hex(docId)); return oh; }
    async quarantined(): Promise<QuarantineInfo[]> {
      return [...this.room.quarantined].map((oh) => {
        const s = this.room.entryHashes.get(oh), d = this.quarDoc.get(oh);
        return { opHashHex: oh, ...(s !== undefined ? { seq: Number(s) } : {}), ...(d ? { docIdB64u: b64u(unhex(d)), path: this.pathForDoc(unhex(d)) } : {}) };
      });
    }
    /** C6: awaitAck, then the chain point of this device's last acknowledged change to those docs (all: undefined);
     *  the verified head when it made none */
    async awaitDurable(docIds?: DocId[]): Promise<DurablePoint> {
      await this.awaitAck(docIds);
      const want = docIds?.map(hex);
      for (;;) {
        const p = this.room.ownAckPoint(want);
        if (p) return { seq: Number(p.seq), chainHashHex: hex(p.hash) };
        // an ack ahead of our verified chain (it arrives through catch-up) or none for these docs
        const ahead = (want ?? [""]).some((d) => (this.room.ownAckSeq.get(d) ?? -1n) > this.room.head.seq);
        if (!ahead) return { seq: Number(this.room.head.seq), chainHashHex: hex(this.room.head.hash) };
        if (this.room.state === "detached") throw new Error("share detached before the change was sequenced");
        await new Promise<void>((r) => o.clock.setTimeout(r, 25));
        await this.room.settled();
      }
    }
    /** this device's leaf cert expiry (unix s; 0: none): a sponsor's agent keys expire no later (2.1) */
    ownCertExpiry(): number { return Number(W.decodeCapCert(this.rec.chain[0]).expiresAt); }
    /** caps (b64u) the ADMIN renewed: claimed Edit links, revocable past their first 24 h */
    renewedCaps(): string[] { return (this.docs.index().getMap("renew").keys() as string[]).map((k) => b64u(unhex(k))); }
    /** P0-5: a holder that keeps its opened link (the Web Guest, in its tab) keeps the renewed chain in it, so the link
     *  still mounts after the first cert ends. Any other invite comes back unchanged. */
    renewedLink(invite: Invite): Invite {
      const inv = C.parseInvite(invite), f = inv.body;
      if (inv.kind !== "link" || unopened(f) || !eq(W.decodeCapCert(f.certs[0]).capId, this.rec.capId)) return invite;
      if (f.certs.length === this.rec.chain.length && f.certs.every((c, i) => eq(c, this.rec.chain[i]))) return invite;
      return "v1." + b64u(W.encodeFragmentBody({ ...f, certs: this.rec.chain }));
    }
    ownCapIdB64u(): string { return b64u(this.rec.capId); }
    /** own acknowledged kind-1 entries go into the attribution ledger like everyone else's */
    private ledgerOwn(docId: DocId, body: Uint8Array, seq: bigint, given?: Array<{ peer: bigint; from: number; to: number }>) {
      let spans: Array<{ peer: bigint; from: number; to: number }> = given ?? [];
      if (!given) try { spans = headerSpans(body); } catch { return; }
      const d = hex(docId), cap = hex(this.rec.capId);
      for (const s of spans) this.ledger.push({ doc: d, peer: String(s.peer), from: s.from, to: s.to, cap, seq: Number(seq) });
      this.saveLedgerSoon();
    }
    /** the cap (hex) behind each peer of a doc: the ledger first, then tag32 of the peer (PB, 2.5.1) */
    private capOfPeer(docId: DocId): (peer: string) => string | undefined {
      const d = hex(docId), m = new Map<string, string>();
      for (const l of this.ledger) if (l.doc === d) m.set(l.peer, l.cap);
      const tags = new Map<number, string>();
      for (const c of this.room.caps.values()) tags.set(C.tag32(c.capId), hex(c.capId));
      for (const k of Object.keys(this.pol().agents)) tags.set(C.tag32(unhex(k)), k);
      tags.set(C.tag32(this.rec.capId), hex(this.rec.capId));
      return (peer) => m.get(peer) ?? (/^\d+$/.test(peer) ? tags.get(Number((BigInt(peer) >> 31n) & 0xffffffffn)) : undefined);
    }
    private capIsAgent(capHex: string): boolean {
      if (this.pol().agents[capHex]) return true;
      if (capHex === hex(this.rec.capId)) return this.ownAgentFlag();
      const c = this.room.caps.get(capHex); return !!c && C.isAgent(c.certs[0]);
    }
    // ---------- trim epoch: rejoin as a disk peer (SPEC 4.6, 02 1.6) ----------
    syncedFr = new Map<string, ReturnType<LoroDoc["frontiers"]>>();
    /** docs changed since the last drain's snapshot, and the LoroDoc each snapshot was read from (a rebuilt doc is read again) */
    frDirty = new Set<string>(); frDoc = new Map<string, LoroDoc>();
    /** kind = 2 proposal blobs (proposal_id(16) || loro update) by doc hex then proposal hex: stored, never imported
     *  into a replicated LoroMap (SPEC 4.2, 02 2.12); kept in StorePort "proposals" so a restart keeps them */
    propStore = new Map<string, Map<string, Uint8Array>>();
    proposalsFor(docId: Uint8Array): Map<string, Uint8Array> { return this.propStore.get(hex(docId)) ?? new Map<string, Uint8Array>(); }
    private keepProposal(docId: Uint8Array, blob: Uint8Array, from?: Uint8Array) {
      if (blob.length < 17) return;
      const d = hex(docId), pid = hex(blob.subarray(0, 16)); let m = this.propStore.get(d); if (!m) this.propStore.set(d, (m = new Map<string, Uint8Array>()));
      if (from) this.proposalFrom.set(pid, b64u(from));
      if (m.has(pid)) return; m.set(pid, blob);
      this.adopt(docId, blob);
      const all: Array<[string, Uint8Array]> = []; for (const [dd, mm] of this.propStore) for (const b of mm.values()) all.push([dd, b]);
      void o.store.put("proposals", this.roomIdB64u, enc(all)).catch(() => undefined);
    }
    async loadProposals() {
      const b = await o.store.get("proposals", this.roomIdB64u).catch(() => null); if (!b) return;
      try { for (const [d, blob] of dec<Array<[string, Uint8Array]>>(b)) { let m = this.propStore.get(d); if (!m) this.propStore.set(d, (m = new Map<string, Uint8Array>())); m.set(hex(blob.subarray(0, 16)), blob); } } catch { /* unreadable: start empty */ }
    }
    rejoinPending: Array<{ rel: string; base: string | null; ours: string; oursBytes: Uint8Array }> | null = null;
    rejoining = false;
    async rejoinAsDiskPeer() {
      if (this.rejoining) return;
      this.rejoining = true;
      this.flushReplay(true);
      const saved: NonNullable<Share["rejoinPending"]> = [];
      for (const { rel, id } of this.treeFiles()) {
        await this.docs.ensure(id);
        const doc = this.docs.get(id); const fr = this.syncedFr.get(hex(id));
        let base: string | null = null;
        if (fr) base = withFork(doc, fr, (f) => projectText(f, rel));
        let ours = projectText(doc, rel);
        if (o.disk) { const b = await o.disk.read(this.rec.kind === "note" ? this.rec.rootPath : `${this.rec.rootPath}/${rel}`); const t = b ? utf8Strict(b) : null; if (t !== null) ours = t; }
        saved.push({ rel, base, ours, oursBytes: A(ours) });
      }
      this.rejoinPending = saved;
      this.disk?.stop(); this.diskStarted = false;
      if (o.disk) { this.disk = new DiskPeer(this.diskHost(o.disk)); await o.store.put("shadow", `${this.roomIdB64u}:index`, A("[]")).catch(() => undefined); }
      this.docs.free(); this.syncedFr.clear(); this.frDoc.clear(); this.frDirty.clear();
      const peer = C.boundPeer(this.rec.capId, new DataView(rnd(o, 4).buffer).getUint32(0));
      await o.store.put("peer", this.roomIdB64u, u64(peer)).catch(() => undefined);
      this.docs = this.makeDocs(peer);
      await this.room.clearOutbox();
      await this.room.rejoin();
    }
    /** After the relay state is in: replay base -> ours onto theirs; overlaps keep theirs and a conflict file. */
    private async finishRejoin() {
      const saved = this.rejoinPending; this.rejoinPending = null; this.rejoining = false; if (!saved) return;
      for (const s of saved) {
        const id = this.rec.kind === "note" ? this.rec.noteDocId! : (() => { try { return this.docIdFor(`${this.rec.rootPath}/${s.rel}`, this.role >= 3); } catch { return null; } })();
        if (!id) continue;
        await this.docs.ensure(id);
        const doc = this.docs.get(id); const theirs = projectText(doc, s.rel);
        const base = s.base ?? (theirs === "" ? "" : null);       // a file only this device has: nothing to merge with
        const merged = base === null ? null : merge3(base, s.ours, theirs);
        if (merged === null) { emit({ type: "alert", alert: { code: "REJOIN_CONFLICT", roomIdB64u: this.roomIdB64u, path: s.rel, detail: "local and relay text overlap after a trim epoch; local bytes kept as a conflict file" } }); continue; }
        if (merged !== theirs && this.role >= 3) { ingestText(doc, s.rel, merged); doc.commit({ message: JSON.stringify({ kind: "rejoin" }) }); }
        if (this.disk) {
          const h = hex(C.H128(s.oursBytes));
          this.disk.shadows.set(hex(id), { path: s.rel, F_w: [], H_w: h, size: s.oursBytes.length, mtimeNs: "0", gen: 0, ring: [], oneShotPeers: 0 });
          void this.disk.saveShadow(id);
        }
      }
    }
    // ---------- disk peer wiring (SPEC 6) ----------
    disk: DiskPeer | null = null;
    deviceTag: Uint8Array | null = null;
    diskStarted = false;
    reconcileT: unknown = null;
    fallbackT: unknown = null;
    stampSlot = new Map<string, number>();
    diskHost(disk: NonNullable<EngineOptions["disk"]>): DiskHost {
      const sh = () => this;   // the getters below read the live share
      return {
        // AINV-01 (1): every port call stays under the share root (the noPathJail null arm drops the whole jail)
        disk: ((d: typeof disk) => (disk.normInsensitive ?? disk.caseInsensitive) && !x.mutant?.byteExactPaths ? nfcDisk(d, () => this.rec.rootPath) : d)(x.mutant?.noPathJail ? disk : jailDisk(disk, () => this.rec.rootPath)), mutant: x.mutant?.noPathJail || x.mutant?.noInboundWipeGuard ? { noPathJail: x.mutant.noPathJail, noInboundWipeGuard: x.mutant.noInboundWipeGuard } : undefined,
        clock: o.clock, store: o.store, room: this.roomIdB64u, deviceName: o.deviceName,
        get kind() { return sh().rec.kind; }, get rootPath() { return sh().rec.rootPath; },
        doc: (id) => this.docs.get(id),
        ensure: (id) => this.docs.ensure(id),
        pin: (id) => this.docs.pin(id), unpin: (id) => this.docs.unpin(id),
        isEmpty: (id) => this.docs.isEmpty(id),
        get slots() { return Number.isFinite(sh().docs.cap) ? Math.max(1, sh().docs.cap - 1) : Infinity; },
        resolve: (rel, create) => {
          if (this.rec.kind === "note") return rel === basename(this.rec.rootPath) && this.rec.noteDocId ? this.rec.noteDocId : null;
          if (create && this.role < 3) return null;
          try { return this.docIdFor(`${this.rec.rootPath}/${rel}`, create); } catch { return null; }
        },
        relOf: (id) => { if (this.rec.kind === "note") return this.rec.noteDocId && eq(id, this.rec.noteDocId) ? basename(this.rec.rootPath) : undefined; const p = this.pathForDoc(id); return p === undefined ? undefined : p.slice(this.rec.rootPath.length + 1); },
        treeFiles: () => this.treeFiles(),
        treeMove: (id, rel) => this.treeMove(id, rel),
        treeMoveFolder: (a, b) => this.treeMoveFolder(a, b),
        treeTrash: (id) => this.treeTrash(id),
        rootMoved: (to) => this.rootMoved(to),
        isBound: (id) => this.bound.has(hex(id)),
        reachable: () => this.room.state !== "offline" && this.room.state !== "detached",
        caughtUp: () => this.room.state === "live",
        publishStamp: (id, h128, fr) => this.publishStamp(id, h128, fr),
        importLocal: (id, u) => this.docs.importLocal(id, u),
        unsentFor: (id) => this.room.unsentFor(id),
        dropUnsent: (ids) => this.room.dropUnsent(ids),
        rebuildAt: (id, vv) => this.docs.rebuildAt(id, vv),
        blobRef: (id) => this.blobRef(id),
        blobKey: (bytes) => { const kd = this.docs.index().getMap("meta").get("K_dedup"); return kd instanceof Uint8Array ? hex(C.dedupKey(kd, bytes)) : null; },
        uploadBlob: (id, rel, bytes) => this.uploadBlob(id, rel, bytes),
        downloadBlob: (ref, unverified) => this.downloadBlob(ref, unverified),
        alert: (code, detail, path) => emit({ type: "alert", alert: { code, roomIdB64u: this.roomIdB64u, detail, path } }),
        get stablePeer() { return sh().docs.peer; },
        get agentCap() { return sh().ownAgentFlag(); },
        forkPeer: (fork, head) => this.forkPeer(fork, head),
      };
    }
    // ---------- attachments (5.12, 6.8 item 3, ADR-14) ----------
    blobRef(id: DocId): BlobRef | null {
      const k = this.view().meta.get(b64u(id))?.blob; if (typeof k !== "string") return null;
      const m = this.docs.index().getMap("blobs").get(k) as Record<string, unknown> | undefined;
      if (!m || !(m.CEK instanceof Uint8Array) || !(m.root_hash instanceof Uint8Array)) return null;
      const blobId = typeof m.blob_id === "string" ? docIdOf(m.blob_id) : null; if (!blobId) return null;
      return { key: k, blobId, cek: m.CEK, size: Number(m.size), chunkCount: Number(m.chunk_count), rootHash: m.root_hash, mime: String(m.mime ?? "application/octet-stream") };
    }
    async uploadBlob(id: DocId, rel: string, bytes: Uint8Array): Promise<string> {
      const kd = this.docs.index().getMap("meta").get("K_dedup");
      if (!(kd instanceof Uint8Array)) throw new Error("share has no K_dedup yet");
      const key = hex(C.dedupKey(kd, bytes));
      const blobs = this.docs.index().getMap("blobs");
      if (!blobs.get(key)) {                                         // dedup: one upload per plaintext per room
        const blobId = rnd(o, 16), cek = rnd(o, 32);
        const e = await C.encryptBlob(cek, this.rec.roomId, blobId, bytes);
        const pr = await this.room.http("POST", `/v1/rooms/${this.roomIdB64u}/blobs/presign-put`, A(JSON.stringify({ blob_id: b64u(blobId), size: e.object.length })));
        if (pr.status !== 200) throw new Error(`presign-put ${pr.status}`);
        const url = (JSON.parse(utf8(pr.body)) as { url: string }).url;
        const put = await o.transport.http({ method: "PUT", url: this.httpBase() + url, headers: { "content-type": "application/octet-stream" }, body: e.object });
        if (put.status !== 201 && put.status !== 200) throw new Error(`blob PUT ${put.status}`);
        if (!blobs.get(key)) blobs.set(key, { blob_id: b64u(blobId), CEK: cek, size: bytes.length, chunk_count: e.chunkCount, root_hash: e.rootHash, mime: mimeOf(rel) });
      }
      const n = this.nodeOf(id);
      if (n && n.data.get("blob") !== key) n.data.set("blob", key);
      this.docs.index().commit();
      return key;
    }
    /** Staged in memory and verified (HTTP status, Content-Length, length, every tag, root hash, keyed BLAKE3) before any write. */
    async downloadBlob(ref: BlobRef, unverified = false): Promise<Uint8Array> {
      const kd = this.docs.index().getMap("meta").get("K_dedup") as Uint8Array;
      const pr = await this.room.http("POST", `/v1/rooms/${this.roomIdB64u}/blobs/presign-get`, A(JSON.stringify({ blob_id: b64u(ref.blobId) })));
      if (pr.status !== 200) throw new C.CryptoError("ERR_BLOB_FETCH", `presign-get ${pr.status}`);
      const url = (JSON.parse(utf8(pr.body)) as { url: string }).url;
      const res = await o.transport.http({ method: "GET", url: this.httpBase() + url, headers: {} });
      if (unverified) return res.body;                               // null arm only (KILL-10 mutant)
      if (res.status !== 200) throw new C.CryptoError("ERR_BLOB_FETCH", `blob GET ${res.status}`);
      const cl = res.headers["content-length"];
      if (cl !== undefined && Number(cl) !== res.body.length) throw new C.CryptoError("ERR_BLOB_FETCH", "Content-Length mismatch");
      return C.decryptBlob(ref.cek, this.rec.roomId, ref.blobId, res.body, { size: ref.size, rootHash: ref.rootHash, dedupKey: unhex(ref.key), kDedup: kd });
    }
    httpBase() { return o.relayUrl.replace(/^ws/, "http").replace(/\/v1\/ws.*$/, ""); }
    publishStamp(id: DocId, h128: Uint8Array, fr: Fr) {
      if (!this.deviceTag || this.role < 3) return;
      const kd = this.docs.index().getMap("meta").get("K_dedup") as Uint8Array | undefined;
      const k = hex(id); const slot = ((this.stampSlot.get(k) ?? -1) + 1) % 4; this.stampSlot.set(k, slot);
      this.disk?.onStamp(id, h128, fr, this.deviceTag, true);
      if (kd instanceof Uint8Array) this.room.putStamp(this.deviceTag, C.fileTag(kd, id), slot, { docId: id, h128, frontiers: fr });
    }
    /** First catch-up starts the disk scan (ADR-19); later ones release HOLD files. */
    onSynced() {
      const meta = this.docs.index().getMap("meta");
      if (meta.get("share_kind") === "note" && !this.rec.noteDocId) {
        const root = this.docs.tree().roots().find((n) => n.data.get("kind") === "file");
        const nid = root ? docIdOf(root.data.get("doc_id")) : null;
        if (root && nid) {
          this.rec.noteDocId = nid; this.rec.kind = "note";
          // design-gate C5: mounted under a folder (the plugin's Join dialog), the note goes inside it under its own
          // name; the name comes from the sharer, so only one plain .md, .canvas or .base segment is taken
          if (!/\.(md|canvas|base)$/i.test(this.rec.rootPath)) {
            const nm = root.data.get("name");
            const safe = typeof nm === "string" && /^.+\.(md|canvas|base)$/i.test(nm) && !segUnsafe(nm) ? nm : "Shared note.md";
            this.rec.rootPath = `${this.rec.rootPath.replace(/\/+$/, "")}/${safe}`;
          }
          void saveRec(this.rec);
        }
      }
      if (this.rec.joined === false && (meta.get("share_kind") !== "note" || this.rec.noteDocId)) { this.rec.joined = true; void saveRec(this.rec); this.joinedNow(); }
      this.bootNow();
      this.policyChanged();          // an ADMIN back online turns `removed` set while it was away into a revocation (2.6)
      // the trim rejoin's shadows go in before the disk scan reads them (design-gate C23)
      const rejoined = this.rejoinPending ? this.finishRejoin() : null;
      if (!this.room.outbox.length) for (const e of this.docs.docs.values()) this.syncedFr.set(hex(e.id), e.doc.frontiers());
      if (!this.disk) return;
      const go = () => { if (!this.disk) return; if (!this.diskStarted) void this.startDisk(); else this.disk.onCaughtUp(); };
      if (rejoined) void rejoined.catch(() => undefined).then(go); else go();
    }
    async startDisk() {
      if (!this.disk || this.diskStarted) return;
      this.diskStarted = true;
      if (this.fallbackT) { o.clock.clearTimeout(this.fallbackT); this.fallbackT = null; }
      await this.disk.loadCanary();
      this.disk.setDual(this.dualWanted());   // before the scan, so its merges already run in dual mode
      this.disk.start();
      await this.disk.coldStart().catch((e) => emit({ type: "alert", alert: { code: "DISK_SCAN_FAILED", roomIdB64u: this.roomIdB64u, detail: String((e as Error)?.message ?? e) } }));
      await this.disk.cleanCanaries();   // P0-5: legacy canaries judged, then trashed; none written
    }
    /** P0-1, P0-2: the root (or a folder above it) moved on disk. Tree, shadows and docs keep their share-relative
     *  paths; only the vault path the share is mounted at changes. */
    rootMoved(to: string) {
      if (!to || to === this.rec.rootPath) return;
      this.rec.rootPath = to;
      void saveRec(this.rec);
      this.emitStatus();
    }
    /** Offline cold boot: scan after 10 s without a catch-up (ADR-19). */
    /** P0-3: never before a mounted share's first sync, whose kind and tree are still a guess (`rec.joined` false) */
    armDiskFallback() { if (this.disk && !this.diskStarted && !this.fallbackT) this.fallbackT = o.clock.setTimeout(() => { this.fallbackT = null; if (this.room.state === "offline" && this.rec.joined !== false) void this.startDisk(); else if (!this.diskStarted) this.armDiskFallback(); }, 10_000); }
    scheduleReconcile() {
      if (!this.disk || !this.diskStarted || this.reconcileT) return;
      this.reconcileT = o.clock.setTimeout(() => { this.reconcileT = null; void this.disk?.reconcileTree().catch(() => undefined); }, 50);
    }
    // ---------- tree helpers ----------
    /**
     * One walk of the index tree per index version: live files (path <-> doc id) and every file node, trash included.
     * Lookups per file (fileState, blobRef, reconcile) stay O(1) on a 2,500-file share (KILL-05).
     */
    /** P0-8: live file nodes that repeat an earlier node's doc_id (concurrent creates of one path), found by view() */
    twinNodes: string[] = [];
    /** A writer moves each twin file node to the trash (no trashed_from, so no rule brings it back). Every device folds
     *  the same nodes, and a move to the trash is idempotent, so concurrent folds converge. */
    foldTwins() {
      if (this.rec.kind === "note" || this.role < 3) return;
      this.view(); const l = this.twinNodes; if (!l.length) return;
      const t = this.trashNode();
      for (const id of l) { const n = this.nodeById(id); if (!n || n.isDeleted()) continue; try { n.move(t); n.data.set("twin", 1); } catch { /* already moved */ } }
      this.docs.index().commit({ message: JSON.stringify({ kind: "fold-twins" }) });
    }
    private viewCache: { key: string; files: Array<{ rel: string; did: string }>; byRel: Map<string, string>; byId: Map<string, string>; nodes: Map<string, string>; meta: Map<string, Record<string, unknown>>; folders: Map<string, string>; folderPath: Map<string, string>; merged: Set<string> } | null = null;
    /**
     * Device projection of tree names (SPEC 7.4, 02 3.5): live siblings whose names collide under the comparison
     * key (NFC, plus case fold when DiskPort.caseInsensitive) keep the name for the lowest (lamport, peer) creation
     * id; the others project as `<name> (<6 hex>).<ext>`; characters matching DiskPort.illegalChars become %XX.
     * Paths in the view (byRel, files, relOf) are projected paths: what this device's disk holds.
     */
    /** escaped segment per raw name (esc is pure for one disk port), and parsed doc id per stored doc_id string:
     *  the view walk reads both for every node (P0-8 item 7, profiled 2026-12-01) */
    private escMemo = new Map<string, string>();
    private projCtx: { ci: boolean; nv: boolean; esc: (name: string) => string; idx: LoroDoc } | null = null;
    private project(sibs: JNode[]): Map<JNode, string> {
      const out = new Map<JNode, string>();
      const { ci, nv, esc, idx } = this.projCtx ?? this.projectCtx();
      const groups = new Map<string, JNode[]>();
      for (const n of sibs) { const nm = String(n.meta.name ?? ""); const k = ci ? nm.normalize("NFC").toLowerCase() : nm.normalize("NFC"); const g = groups.get(k); if (g) g.push(n); else groups.set(k, [n]); }
      const created = (n: JNode): [number, bigint] => {
        const [c, p] = n.id.split("@"); const ctr = Number(c);
        const ch = idx.getChangeAt({ peer: p as `${number}`, counter: ctr });
        return [ch ? ch.lamport + (ctr - ch.counter) : 0, BigInt(p ?? "0")];
      };
      for (const g of groups.values()) {
        if (g.length > 1) g.sort((x0, y0) => { const x = created(x0), y = created(y0); return x[0] - y[0] || (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0); });
        g.forEach((n, i) => {
          const nm = String(n.meta.name ?? "");
          if (nm === "") return;
          // P0-8: folders of one name made on two devices at once are one folder on disk (their children merge);
          // a file node holding the doc_id of an earlier one (a concurrent create of one path, deterministic doc_id)
          // is the same file: not projected, and a writer folds it (foldTwins)
          if (n.meta.kind !== "file") { const f = g.slice(0, i).find((m) => m.meta.kind !== "file" && out.has(m)); if (f) { out.set(n, out.get(f)!); return; } }
          else if (typeof n.meta.doc_id === "string" && g.slice(0, i).some((m) => m.meta.kind === "file" && m.meta.doc_id === n.meta.doc_id)) { this.twinNodes.push(n.id); return; }
          if (i === 0) { out.set(n, esc(nv ? nm.normalize("NFC") : nm)); return; }
          const h6 = hex(sha256(TE.encode(n.id))).slice(0, 6);
          const nm1 = nv ? nm.normalize("NFC") : nm;
          const dot = n.meta.kind === "file" ? nm1.lastIndexOf(".") : -1;
          out.set(n, esc(dot > 0 ? `${nm1.slice(0, dot)} (${h6})${nm1.slice(dot)}` : `${nm1} (${h6})`));
        });
      }
      return out;
    }
    /** The per-view constants of project(): case fold, NFC volume, the escaper (memoized per raw name), the index doc. */
    private projectCtx() {
      const dk = o.disk; const ci = !!dk?.caseInsensitive; const nv = this.nfcVolume();
      const ill = dk ? new RegExp(dk.illegalChars.source, dk.illegalChars.flags.replace(/[gy]/g, "")) : null;
      // a name is exactly one path segment on every device: separators, NUL and control characters are always
      // escaped, "." and ".." become %2E runs, an empty name is not projected (a remote WRITE peer chooses names)
      const pct = (ch: string) => [...TE.encode(ch)].map((b) => "%" + b.toString(16).toUpperCase().padStart(2, "0")).join("");
      const esc0 = (name: string) => {
        const e = [...name].map((ch) => (segUnsafe(ch) || ill?.test(ch) ? pct(ch) : ch)).join("");
        if (x.mutant?.noPathJail) return name;
        return e === "." || e === ".." ? e.replace(/\./g, "%2E") : e;
      };
      const memo = this.escMemo; if (memo.size > 200_000) memo.clear();
      const esc = (name: string) => { let e = memo.get(name); if (e === undefined) { e = esc0(name); memo.set(name, e); } return e; };
      return { ci, nv, esc, idx: this.docs.index() };
    }
    /** P0-8 item 7: the index tree as plain JS, kept by the index doc's events (TreeMirror), built once per index
     *  doc instance; a fresh index doc (snapshot import, rebuild) gets a fresh mirror. */
    private mirror: TreeMirror | null = null;
    /** One walk per structural index version over the tree mirror: no per-node WASM handles (each one holds Loro
     *  linear memory until the JS GC frees it, which grew a recycled mobile Worker past ADR-04's 8 MiB on 2,500 files),
     *  and no LoroTree.toJSON() (300 to 500 ms at 10,000 notes). A change to node meta other than name, kind and
     *  doc_id (a blob key) keeps the view: its meta entries are the mirror's own objects. Mid-transaction (uncommitted
     *  tree ops, which emit no event yet) the view is walked from toJSON() as before and kept only until the next
     *  event batch. */
    view() {
      const idx = this.docs.index();
      const pending = idx.getPendingTxnLength() > 0 || !!x.mutant?.noTreeMirror;
      // fed by Docs.onEvents; a new index doc instance, or a mirror that missed a batch (frontiers moved without it), is rebuilt
      if (!this.mirror || this.mirror.doc !== idx || (!pending && this.mirror.fr !== JSON.stringify(idx.frontiers()))) { this.mirror = new TreeMirror(idx, "tree", false); this.viewCache = null; }
      const mr = this.mirror;
      if (this.viewCache && (this.viewCache.key === `s${mr.version}` || this.viewCache.key === `b${mr.batches}`)) return this.viewCache;
      if (this.viewCache && !pending && !x.mutant?.noViewPatch && this.patchView(this.viewCache, mr)) { this.viewCache.key = `s${mr.version}`; return this.viewCache; }
      const key = pending ? `b${mr.batches}` : `s${mr.version}`;
      const v = { key, files: [] as Array<{ rel: string; did: string }>, byRel: new Map<string, string>(), byId: new Map<string, string>(), nodes: new Map<string, string>(), meta: new Map<string, Record<string, unknown>>(), folders: new Map<string, string>(), folderPath: new Map<string, string>(), merged: new Set<string>() };
      this.twinNodes = [];
      const walk = (nodes: JNode[], pre: string, live: boolean) => {
        const names = live ? this.project(nodes.filter((n) => n.meta.kind !== "trash")) : null;
        const merged = new Map<string, JNode[]>();   // P0-8: same-name live folders walk their children as one list
        for (const n of nodes) {
          const kind = n.meta.kind; const did = n.meta.doc_id;
          const isLive = live && kind !== "trash";
          const name = names ? names.get(n) : undefined;
          // a live file node wins the doc's node slot over a trashed twin met earlier in the walk
          if (typeof did === "string" && (!v.nodes.has(did) || (isLive && name !== undefined && !v.byId.has(did) && kind === "file"))) { v.nodes.set(did, n.id); v.meta.set(did, n.meta); }
          if (name === undefined && isLive) continue;            // empty name or a twin: not projected, nor anything under it
          const p = name === undefined ? "" : pre ? pre + "/" + name : name;
          if (isLive && kind === "file" && typeof did === "string") {
            if (v.byId.has(did)) { this.twinNodes.push(n.id); continue; }   // a twin elsewhere in the tree: folded by a writer
            if (!v.byRel.has(p)) { if (!docIdOf(did)) continue; v.files.push({ rel: p, did }); v.byRel.set(p, did); v.byId.set(did, p); }
          }
          if (isLive && kind !== "file") { const m = merged.get(p); if (m) { m.push(...(n.children ?? [])); v.merged.add(p); continue; } merged.set(p, [...(n.children ?? [])]); v.folders.set(p, n.id); v.folderPath.set(n.id, p); continue; }
          walk(n.children ?? [], p, isLive);
        }
        for (const [p, kids] of merged) walk(kids, p, true);
      };
      this.projCtx = this.projectCtx();
      try { walk(pending ? this.docs.tree().toJSON() as JNode[] : mr.roots, "", true); } finally { this.projCtx = null; }
      this.viewCache = v;
      return v;
    }
    /** P0-8 item 7: bring a mirror-built view up to the mirror when every structural change since it is the create of
     *  a new node whose name collides with no live sibling, under a live projected folder (or the root), holding a
     *  doc_id no node holds yet: the full walk would give each such node exactly its own name under its parent's path,
     *  so it is added in place, O(siblings). Any move, delete, rename or collision walks the whole mirror instead. */
    private patchView(v: NonNullable<Share["viewCache"]>, mr: TreeMirror): boolean {
      if (v.key[0] !== "s") return false;
      const ents = mr.since(Number(v.key.slice(1))); if (!ents) return false;
      const born = new Set<string>();
      for (const e of ents) { if (e.t === "c") born.add(e.id); else if (e.t !== "k" || !born.has(e.id)) return false; }
      const { ci, nv, esc } = this.projectCtx();
      const keyOf = (nm: string) => (ci ? nm.normalize("NFC").toLowerCase() : nm.normalize("NFC"));
      const adds: Array<{ n: { id: string; meta: Record<string, unknown> }; p: string; did: string | undefined; id: DocId | null }> = [];
      const newFolders = new Map<string, string>(), newPaths = new Set<string>(), newDids = new Set<string>();
      for (const id of born) {
        const n = mr.get(id); if (!n || !n.attached) return false;
        const nm = String(n.meta.name ?? ""), kind = n.meta.kind;
        if (nm === "" || kind === "trash") return false;
        const pre = n.parent === null ? "" : v.folderPath.get(n.parent.id) ?? newFolders.get(n.parent.id);
        if (pre === undefined || v.merged.has(pre)) return false;   // under the trash, in a folder merged from two nodes (its names project across both), or not projected
        const k = keyOf(nm);
        for (const sib of n.parent ? n.parent.children : mr.roots) if (sib !== n && sib.meta.kind !== "trash" && keyOf(String(sib.meta.name ?? "")) === k) return false;
        const p = pre ? pre + "/" + esc(nv ? nm.normalize("NFC") : nm) : esc(nv ? nm.normalize("NFC") : nm);
        if (v.byRel.has(p) || v.folders.has(p) || newPaths.has(p)) return false;
        const did = typeof n.meta.doc_id === "string" ? n.meta.doc_id : undefined;
        if (did !== undefined && (v.nodes.has(did) || newDids.has(did))) return false;
        if (did !== undefined) newDids.add(did);
        newPaths.add(p);
        if (kind !== "file") newFolders.set(n.id, p);
        adds.push({ n, p, did, id: kind === "file" && did !== undefined ? docIdOf(did) : null });
      }
      for (const a of adds) {
        if (a.did !== undefined) { v.nodes.set(a.did, a.n.id); v.meta.set(a.did, a.n.meta); }
        if (a.n.meta.kind !== "file") { v.folders.set(a.p, a.n.id); v.folderPath.set(a.n.id, a.p); }
        else if (a.id && a.did !== undefined) { v.files.push({ rel: a.p, did: a.did }); v.byRel.set(a.p, a.did); v.byId.set(a.did, a.p); }
      }
      return true;
    }
    nodeById(tid: string | undefined): TreeNode | undefined { return tid === undefined ? undefined : this.docs.tree().getNodeByID(tid as TreeID); }
    nodeOf(id: DocId) {
      return this.nodeById(this.view().nodes.get(b64u(id)));
    }
    treeFiles(): Array<{ rel: string; id: DocId }> {
      if (this.rec.kind === "note") return this.rec.noteDocId ? [{ rel: basename(this.rec.rootPath), id: this.rec.noteDocId }] : [];
      return this.view().files.map((f) => ({ rel: f.rel, id: unb64u(f.did) }));
    }
    /** Folder node for projected path parts: the longest existing projected prefix, the rest created by name. */
    folderNode(parts: string[]) {
      const tree = this.docs.tree();
      const folders = this.view().folders;
      let i = parts.length; let parent: TreeNode | undefined;
      for (; i > 0; i--) { const hit = this.nodeById(folders.get(parts.slice(0, i).join("/"))); if (hit) { parent = hit; break; } }
      for (const part of parts.slice(i)) {
        const kids = parent ? parent.children() ?? [] : tree.roots();
        let node = kids.find((n) => n.data.get("name") === part && n.data.get("kind") !== "file" && n.data.get("kind") !== "trash");
        if (!node) { node = parent ? parent.createNode() : tree.createNode(); node.data.set("name", part); node.data.set("kind", "folder"); }
        parent = node;
      }
      return parent;
    }
    // ---------- tree undo (SPEC 7.4, KILL-09) ----------
    /** Local tree moves, newest last, interleaved with text edits by `seq` (one counter for both). */
    treeUndo: Array<{ seq: number; node: string; oldParent: string | undefined; oldName: string }> = [];
    lastTextSeq = new Map<string, number>(); opSeq = 0;
    private recordMove(n: TreeNode) {
      const p = n.parent();
      this.treeUndo.push({ seq: ++this.opSeq, node: String(n.id), oldParent: p ? String(p.id) : undefined, oldName: String(n.data.get("name") ?? "") });
      if (this.treeUndo.length > 100) this.treeUndo.shift();
    }
    /** Undo of one local tree move. An inverse that would create a cycle (the old parent is now under the node), or
     *  whose node or old parent is gone, is skipped: it still counts as one undo step and never throws. */
    undoTreeMove(t: { node: string; oldParent: string | undefined; oldName: string }) {
      const n = this.nodeById(t.node); if (!n || n.isDeleted()) return;
      const p = this.nodeById(t.oldParent);
      if (t.oldParent !== undefined && !p) return;
      for (let a: TreeNode | undefined = p; a; a = a.parent()) if (String(a.id) === t.node) return;   // cycle: skip
      try { if (p) n.move(p); else n.move(undefined); } catch { return; }
      n.data.set("name", t.oldName);
      this.docs.index().commit({ message: JSON.stringify({ kind: "undo-move" }) });
      this.scheduleReconcile();
    }
    /** A folder renamed or moved on disk: one tree move of the folder node (02 3.5: a folder rename is not N rewrites). */
    treeMoveFolder(oldRel: string, rel: string): boolean {
      if (this.rec.kind === "note" || this.role < 3) return false;
      const n = this.nodeById(this.view().folders.get(oldRel)); if (!n) return false;
      const parts = rel.split("/"); const name = parts.pop()!;
      const parent = this.folderNode(parts);
      for (let a: TreeNode | undefined = parent; a; a = a.parent()) if (a === n || String(a.id) === String(n.id)) return false;
      this.recordMove(n);
      try { if (parent) n.move(parent); else n.move(undefined); } catch { this.treeUndo.pop(); return false; }
      n.data.set("name", name);
      this.docs.index().commit({ message: JSON.stringify({ kind: "disk-move" }) });
      return true;
    }
    treeMove(id: DocId, rel: string) {
      if (this.rec.kind === "note" || this.role < 3) return;
      const n = this.nodeOf(id); if (!n) return;
      const parts = rel.split("/"); const name = parts.pop()!;
      const parent = this.folderNode(parts);
      this.recordMove(n);
      try { if (parent) n.move(parent); else n.move(undefined); } catch { this.treeUndo.pop(); /* cyclic move: skipped */ }
      n.data.set("name", name); n.data.set("moved_to", rel);
      this.docs.index().commit({ message: JSON.stringify({ kind: "disk-move" }) });
    }
    trashNode() {
      const tree = this.docs.tree();
      let t = tree.roots().find((n) => n.data.get("kind") === "trash");
      if (!t) { t = tree.createNode(); t.data.set("name", "\u0000trash"); t.data.set("kind", "trash"); }
      return t;
    }
    treeTrash(id: DocId) {
      if (this.rec.kind === "note" || this.role < 3) return;
      const n = this.nodeOf(id); if (!n) return;
      const rel = this.pathForDoc(id)?.slice(this.rec.rootPath.length + 1);
      // R10: the move this device had seen when it deleted; only a move it had not seen beats the delete
      const seen = n.data.get("moved_to");
      n.move(this.trashNode()); if (rel) n.data.set("trashed_from", rel);
      if (rel) n.data.set("trashed_moved", typeof seen === "string" ? seen : "");
      this.docs.index().commit({ message: JSON.stringify({ kind: "disk-delete" }) });
    }
    /** Move beats delete (02 3.5, KA14): a node in the trash whose last move target differs from the place it was
     *  trashed from was moved by a peer that had not seen the delete; it goes to that target. Every peer applies the
     *  same rule to the same merged state, so they converge on one place. */
    moveBeatsDelete() {
      if (this.rec.kind === "note" || this.role < 3) return;
      const t = this.docs.tree().roots().find((n) => n.data.get("kind") === "trash"); if (!t) return;
      let changed = false;
      for (const n of t.children() ?? []) {
        const to = n.data.get("moved_to"), from = n.data.get("trashed_from");
        if (typeof to !== "string" || typeof from !== "string" || to === from) continue;
        // R10: a moved_to the deleting device had already seen (then a folder rename moved the file without it) is
        // not a concurrent move; trash nodes from before `trashed_moved` keep the old rule
        const seen = n.data.get("trashed_moved"); if (typeof seen === "string" && seen === to) continue;
        const parts = to.split("/"); const name = parts.pop()!;
        const parent = this.folderNode(parts);
        try { if (parent) n.move(parent); else n.move(undefined); } catch { continue; }
        n.data.set("name", name); changed = true;
      }
      if (changed) this.docs.index().commit({ message: JSON.stringify({ kind: "move-beats-delete" }) });
    }
    /** Edit beats delete (02 3.5): a remote edit to a trashed doc moves it back to where it was. */
    untrashOnEdit(id: DocId) {
      if (this.rec.kind === "note" || this.role < 3) return;
      const n = this.nodeOf(id); if (!n) return;
      const from = n.data.get("trashed_from"); if (typeof from !== "string") return;
      const p = n.parent(); if (!p || p.data.get("kind") !== "trash") return;
      // C12: an agent's edit never brings a protected file back from the trash (it may not move one, 2.5.2)
      if (isProtected(from) && this.lastByAgent(id)) return;
      this.treeMove(id, from);
    }
    /** the doc's newest change was written on a peer bound to an agent cap (peer high bits = tag32(cap_id)) */
    private lastByAgent(id: DocId): boolean {
      let fr: Array<{ peer: string }>; try { fr = this.docs.get(id).frontiers(); } catch { return false; }
      for (const f of fr) for (const c of this.room.caps.values()) if (C.isAgent(c.certs[0]) && C.peerBoundTo(BigInt(f.peer), c.capId)) return true;
      return false;
    }
    get state(): ShareHandle["state"] { return this.room.state; }
    /** the vault path the share is mounted at; a note share joined into a folder becomes <folder>/<name> at first sync (C5) */
    get rootPath(): string { return this.rec.rootPath; }
    /** persist tick: 1 s, stretched so snapshot exports take at most 1/PERSIST_COST_FACTOR of the time (a flood of
     *  remote ops grows the snapshot; local ops are already durable in the outbox, remote ones refetch from the
     *  resume point) */
    persistMs = PERSIST_MS;
    schedulePersist() {
      if (this.persistT) return;
      this.persistT = o.clock.setTimeout(() => { this.persistT = null; void this.persistDocs(); }, this.persistMs);
    }
    async persistDocs() {
      // the chain point these snapshots cover, taken in the same tick as the snapshots (resume point after a crash)
      // buffered catch-up entries are sequenced but not yet in the docs: the snapshots cover only what precedes them
      const at = this.rejoining ? null : this.coveredPoint();
      const docs = this.docs;
      const t0 = performance.now();
      const snaps = docs.snapshots(this.roomIdB64u);   // the store key: a doc unchanged since its export under it is skipped
      this.persistMs = Math.round(Math.min(PERSIST_MAX_MS, Math.max(PERSIST_MS, (performance.now() - t0) * PERSIST_COST_FACTOR)));
      await o.store.put("docids", this.roomIdB64u, enc(this.allDocIds())).catch(() => undefined);
      for (const [id, snap] of snaps) {
        if (!docs.isLatestSnapshot(id, snap)) continue;    // evicted and taken again since: that write is newer (plain 11)
        try { await o.store.put("docs", `${this.roomIdB64u}:${hex(id)}`, snap); }
        catch (e) { if ((e as Error).name !== "InvalidStateError") throw e; await o.store.reopen(); await o.store.put("docs", `${this.roomIdB64u}:${hex(id)}`, snap); }
        if (docs.dirtyPend.delete(hex(id))) await o.store.del("pend", `${this.roomIdB64u}:${hex(id)}`).catch(() => undefined);
      }
      await docs.spill();
      if (at) await this.room.saveApplied(at).catch(() => undefined);
    }
    coveredPoint(): { seq: bigint; hash: Uint8Array } | null {
      // the checkpoint is not in: no point past covers_seq is covered, and none before it is the head's (design-gate U9)
      if (this.room.checkpointPending) return null;
      if (!this.replayBuf.length) return { seq: this.room.head.seq, hash: this.room.head.hash };
      let first = this.replayBuf[0].seq;
      for (const a of this.replayBuf) if (a.seq < first) first = a.seq;
      const seq = first - 1n, hash = this.room.chainAt.get(seq);
      return hash ? { seq, hash } : null;
    }
    persistKeys() {
      const ring = [...this.room.o.keyring];
      if (ring.length !== this.rec.keyring.length) { this.rec.keyring = ring; void saveRec(this.rec); }
    }
    async loadDocs(ids: DocId[]) {
      for (const id of ids) {
        // file docs stay cold until first use (hydration cap); the index doc always loads
        if (!eq(id, INDEX_DOC_ID) && !eq(id, POLICY_DOC_ID)) { this.docs.register(id); continue; }
        const snap = await o.store.get("docs", `${this.roomIdB64u}:${hex(id)}`).catch(async () => { await o.store.reopen(); return o.store.get("docs", `${this.roomIdB64u}:${hex(id)}`); });
        if (snap) this.docs.seed(id, snap);
      }
    }
    // ---------- paths ----------
    docIdFor(path: string, create: boolean): DocId {
      if (this.rec.kind === "note") return this.rec.noteDocId!;
      const rel0 = path.startsWith(this.rec.rootPath + "/") ? path.slice(this.rec.rootPath.length + 1) : path;
      const rel = this.nfcVolume() ? rel0.normalize("NFC") : rel0;
      const hit = this.view().byRel.get(rel); if (hit) return unb64u(hit);
      if (!create) throw new Error(`no such path in share: ${path}`);
      // the id walks the committed view: computed before folderNode/createNode add uncommitted nodes to the tree
      const did = this.createDocId(rel);
      const parts = rel.split("/"); const name = parts.pop()!;
      const parent = this.folderNode(parts);
      const node = parent ? parent.createNode() : this.docs.tree().createNode();
      node.data.set("name", name); node.data.set("kind", "file"); node.data.set("doc_id", b64u(did));
      this.docs.index().commit();
      return unb64u(node.data.get("doc_id") as string);
    }
    /** P0-8 (G1.4): a new file's doc_id is H128("obmp-create-v1" | room | NFC path | u32be(gen)), so two devices
     *  creating one path offline (today's daily note) make one doc whose text merges. gen is the first generation
     *  whose id no node of the index holds yet (a trashed or moved doc keeps its id: delete + recreate is gen + 1). */
    createDocId(rel: string): DocId {
      const nodes = this.view().nodes, room = unb64u(this.roomIdB64u), p = A(rel.normalize("NFC"));
      for (let gen = 0; ; gen++) {
        const id = x.mutant?.randomDocId ? rnd(o, 16) : C.H128(cat(A("obmp-create-v1"), room, u32(p.length), p, u32(gen)));
        if (!nodes.has(b64u(id)) && !eq(id, INDEX_DOC_ID) && !eq(id, POLICY_DOC_ID)) return id;
      }
    }
    /** P0-8: this device's volume treats NFC and NFD spellings as one name (DiskPort.normInsensitive) */
    nfcVolume(): boolean { const dk = o.disk; return !!dk && (dk.normInsensitive ?? dk.caseInsensitive) && !x.mutant?.byteExactPaths; }
    pathForDoc(docId: DocId): string | undefined {
      if (this.rec.kind === "note") return eq(docId, this.rec.noteDocId!) ? this.rec.rootPath : undefined;
      const rel = this.view().byId.get(b64u(docId));
      return rel === undefined ? undefined : `${this.rec.rootPath}/${rel}`;
    }
    // ---------- 4.1 handle API ----------
    private issuerChain(): Uint8Array[] { return eq(W.decodeCapCert(this.rec.chain[0]).subjectPub, this.rec.adminPub) ? [] : this.rec.chain; }
    private cert(capId: Uint8Array, pub: Uint8Array, kxPub: Uint8Array, role: Role, flags: number, expiresAt = 0n) {
      if (this.role !== 4) throw new Error("only an ADMIN issues capabilities");
      if (role === 4 && this.issuerChain().length) throw new Error("a delegated ADMIN cannot issue ADMIN (ADR-09)");
      const leaf = W.decodeCapCert(this.rec.chain[0]);
      const c = C.signCert(this.rec.seed, { roomId: this.rec.roomId, capId, subjectPub: pub, subjectKxPub: kxPub, role, minEpoch: this.room.curEpoch, expiresAt, flags, issuerPub: leaf.subjectPub });
      return [c, ...this.issuerChain()];
    }
    async makeLink(role: 1 | 3, origin: string = C.SHARE_ORIGIN): Promise<string> {
      const linkSeed = rnd(o, 32); const lk = C.linkKeys(linkSeed);
      const capId = rnd(o, 16);
      // invite links are temporary access: the minted cert expires 24 h after issuance (B5)
      const expiresAt = BigInt(Math.floor(o.clock.now() / 1000) + 86400);
      const certs = this.cert(capId, lk.pub, lk.kxPub, role, 1, expiresAt);
      await this.keepMinted(capId, lk.kxPub, expiresAt);
      const e = this.room.curEpoch; const kEpoch = this.room.o.keyring.get(e)!;
      if (role === 3) {
        // single-use admission (B5): the fragment carries a random secret, the real kEpoch sits in a relay
        // box sealed under HKDF(secret) and burned on the first claim. The relay never sees either plaintext.
        const secret = rnd(o, 32);
        const box = C.sealLinkBox(secret, e, kEpoch, linkSeed, o.random);
        const res = await this.room.http("PUT", `/v1/rooms/${this.roomIdB64u}/box/${b64u(C.linkLookupKey(secret))}`, box);
        if (res.status !== 200 && res.status !== 201) throw new Error(`box PUT ${res.status}`);
        return C.makeLinkUrl(origin, this.rec.roomId, { role, epoch: e, kEpoch: secret, linkSeed: new Uint8Array(32), adminPub: this.rec.adminPub, certs });
      }
      return C.makeLinkUrl(origin, this.rec.roomId, { role, epoch: e, kEpoch, linkSeed, adminPub: this.rec.adminPub, certs });
    }
    async invite(memberKxPub: Uint8Array, memberSignPub: Uint8Array, role: Role): Promise<Invite> {
      const capId = rnd(o, 16); const certs = this.cert(capId, memberSignPub, memberKxPub, role, 0);
      await this.keepMinted(capId, memberKxPub, 0n);
      const e = this.room.curEpoch;
      return C.makeInvite({ role, epoch: e, kEpoch: this.room.o.keyring.get(e)!, adminPub: this.rec.adminPub, certs });
    }
    async rotate(): Promise<void> { return this.rotateWith([]); }
    /** 5.6 step 6 (B15): leave DETACHED. Drops the relay state (hwm, chain, checkpoint cache), keeps every LoroDoc and
     *  the outbox, re-authenticates and catches up; the vault folder remounts as a disk peer through 6.9 (unknown base). */
    async rejoin(): Promise<void> {
      if (this.rejoining) return;
      if (o.disk && this.disk) { this.disk.stop(); this.diskStarted = false; this.disk = new DiskPeer(this.diskHost(o.disk)); await o.store.put("shadow", `${this.roomIdB64u}:index`, A("[]")).catch(() => undefined); }
      await this.room.rejoin();
    }
    async revoke(capId: Uint8Array): Promise<void> { return this.rotateWith([capId]); }
    async rotateWith(revoked: Uint8Array[], ext?: Uint8Array): Promise<void> {
      if (this.role !== 4) throw new Error("only an ADMIN rotates");
      const caps = await this.room.queryCaps([]);
      // every revoked cap, and every chain that passes through one, gets no wrap (5.10; buildEpochRecord sorts)
      // R2: every revocation so far counts, not only this rotation's (a revoked delegated ADMIN's invitees stay out)
      const out = (id: Uint8Array) => revoked.some((r) => eq(id, r)) || this.room.revoked.has(hex(id));
      const recipients = caps.filter((c) => !c.certs.some((x) => out(x.capId))).map((c) => ({ capId: c.capId, kxPub: c.kxPub }));
      // B1 (2.6): plus registered agent certs and this device's minted caps, minus every chain holding a revoked cap
      if (!x.mutant?.authedOnlyRecipients) {
        const nowS = BigInt(Math.floor(o.clock.now() / 1000));
        const add = (capId: Uint8Array, kxPub: Uint8Array) => { if (!recipients.some((r) => eq(r.capId, capId))) recipients.push({ capId, kxPub }); };
        for (const [k, a] of Object.entries(this.pol().agents)) {
          if (!(a.cert instanceof Uint8Array)) continue;
          let c: W.CapCert; try { c = W.decodeCapCert(a.cert); } catch { continue; }
          if (out(c.capId) || (c.expiresAt !== 0n && c.expiresAt <= nowS) || a.sponsor?.state === "removed") continue;
          if (typeof a.sponsor_cap === "string" && /^[0-9a-f]{32}$/.test(a.sponsor_cap) && !x.mutant?.noSponsorCascade && out(unhex(a.sponsor_cap))) continue;
          if (k !== hex(c.capId)) continue;
          add(c.capId, c.subjectKxPub);
        }
        for (const m of this.minted) if (!out(m.capId) && (m.expiresAt === 0n || m.expiresAt > nowS)) add(m.capId, m.kxPub);
      }
      if (!recipients.some((r) => eq(r.capId, this.rec.capId))) recipients.push({ capId: this.rec.capId, kxPub: C.xPub(this.rec.kxPriv) });
      const cur = this.room.curEpoch; const kNew = rnd(o, 32);
      const rec = C.buildEpochRecord({ roomId: this.rec.roomId, newEpoch: cur + 1, prevRecordHash: this.room.lastRecordHash, revoked, recipients, kNew, kPrev: this.room.o.keyring.get(cur)!, issuerSeed: this.rec.seed, random: o.random, hedger: this.room.o.hedger, ext });
      await this.room.rotate(rec, cur + 1);
    }
    // ---------- agent drive API (UNIFIED-SPEC 2.6, 2.7, 3.7; O 6 D10) ----------
    /** B1: caps this device minted (links, invites, agent keys), kept in StorePort "minted" as rotation recipients */
    minted: Array<{ capId: Uint8Array; kxPub: Uint8Array; expiresAt: bigint }> = [];
    async loadMinted() { const b = await o.store.get("minted", this.roomIdB64u).catch(() => null); if (b) try { this.minted = dec<Share["minted"]>(b); } catch { this.minted = []; } }
    private async keepMinted(capId: Uint8Array, kxPub: Uint8Array, expiresAt: bigint) {
      this.minted.push({ capId, kxPub, expiresAt });
      await o.store.put("minted", this.roomIdB64u, enc(this.minted)).catch(() => undefined);
    }
    // ---------- Edit-link cert renewal (P0-5) ----------
    renewT: unknown = null;
    /** ADMIN device, room live: a renewal check now and every RENEW_CHECK_MS */
    armRenew() {
      if (this.role !== 4 || this.room.state !== "live" || this.renewT) return;
      this.renewT = o.clock.setTimeout(() => { this.renewT = null; void this.renewLinks().catch(() => undefined).finally(() => this.armRenew()); }, this.renewedOnce ? RENEW_CHECK_MS : 0);
    }
    private renewedOnce = false;
    /** A claimed Edit link is one person's cap: its cert, within RENEW_BEFORE_S of its end, is signed again for the same
     *  cap_id and keys with a later expiry, and written to index map "renew" for the member (and every cache) to take.
     *  The relay knows a link cap only once it joined (claimed); View links are a shared key and stay 24 h. */
    async renewLinks() {
      this.renewedOnce = true;
      const nowS = BigInt(Math.floor(o.clock.now() / 1000));
      const due = this.minted.filter((m) => m.expiresAt !== 0n && m.expiresAt > nowS && m.expiresAt - nowS <= BigInt(RENEW_BEFORE_S) && !this.room.revoked.has(hex(m.capId)));
      if (!due.length) return;
      const me = C.edPub(this.rec.seed), renew = this.docs.index().getMap("renew");
      let n = 0;
      for (const c of await this.room.queryCaps(due.map((m) => m.capId))) {
        const leaf = c.certs[0], m = due.find((d) => eq(d.capId, leaf.capId));
        if (!m || leaf.role !== 3 || leaf.flags !== 1 || !eq(leaf.issuerPub, me)) continue;
        const exp = nowS + BigInt(RENEW_TTL_S);
        const cert = C.signCert(this.rec.seed, { roomId: this.rec.roomId, capId: leaf.capId, subjectPub: leaf.subjectPub, subjectKxPub: leaf.subjectKxPub, role: 3, minEpoch: leaf.minEpoch, expiresAt: exp, flags: 1, issuerPub: me });
        const chain = [cert, ...c.chain.slice(1)];
        if (!C.isRenewal(c.chain, chain) || !this.room.addCap(chain)) continue;
        renew.set(hex(leaf.capId), cat(...chain));
        m.expiresAt = exp; n++;
      }
      if (!n) return;
      this.docs.index().commit();
      await o.store.put("minted", this.roomIdB64u, enc(this.minted)).catch(() => undefined);
    }
    private renewSeen = new Map<string, string>();
    /** Every device: renewals in index map "renew" update the cap cache; this device's own takes the new chain (saved,
     *  used at the next AUTH and HTTP signature) */
    checkRenewals() {
      const m = this.docs.index().getMap("renew");
      for (const k of m.keys() as string[]) {
        const v: unknown = m.get(k);
        if (!(v instanceof Uint8Array) || v.length === 0 || v.length % W.CERT_LEN !== 0 || v.length > 2 * W.CERT_LEN) continue;
        const tag = hex(v.subarray(0, W.CERT_PAYLOAD_LEN));
        if (this.renewSeen.get(k) === tag) continue;
        this.renewSeen.set(k, tag);
        const chain = [v.slice(0, W.CERT_LEN), ...(v.length > W.CERT_LEN ? [v.slice(W.CERT_LEN)] : [])];
        this.room.addCap(chain);
        if (k !== hex(this.rec.capId) || !C.isRenewal(this.rec.chain, chain)) continue;
        try { C.verifyChain(chain, { roomId: this.rec.roomId, adminPub: this.rec.adminPub }); } catch { continue; }
        if (W.decodeCapCert(chain[0]).expiresAt <= W.decodeCapCert(this.rec.chain[0]).expiresAt) continue;
        this.rec.chain = chain; this.room.o.me.chain = chain;
        void saveRec(this.rec);
        void this.room.reauth();   // design-gate C40: the live socket would end at the first cert's expiry
        this.emitStatus();
      }
    }
    private nextAdminCap: Uint8Array | undefined;
    /** tag32 of every cap this device knows in the room: chains seen, registered agents, minted records */
    tagTaken(t: number): boolean {
      for (const c of this.room.caps.values()) if (C.tag32(c.capId) === t) return true;
      for (const k of Object.keys(this.pol().agents)) if (C.tag32(unhex(k)) === t) return true;
      return C.tag32(this.rec.capId) === t;
    }
    async makeAgentKey(q: { name: string; slug: string; role?: 1 | 3; expiresInS?: number; mode?: AgentMode; origin?: string }): Promise<AgentKey> {
      await this.firstSync;
      if (this.rec.kind !== "folder" && this.rec.kind !== "note") throw new Error("unknown share kind");
      if (!SLUG_RE.test(q.slug)) throw new Error("slug must match [a-z0-9-]{1,32}");
      const role = q.role ?? 3;
      if (role !== 1 && role !== 3) throw new Error("agent keys are minted at role 1 or 3 (2.6)");
      const pol = this.pol();
      if (Object.values(pol.agents).some((a) => a.slug === q.slug)) throw new Error(`slug ${q.slug} already registered`);
      const own = W.decodeCapCert(this.rec.chain[0]);
      // 2.5.1: the minting device re-rolls a key whose tag32 collides with a cap the room knows
      let linkSeed = rnd(o, 32), lk = C.linkKeys(linkSeed);
      for (let i = 0; i < 16 && this.tagTaken(C.tag32(this.role === 4 ? (this.nextAdminCap ??= rnd(o, 16)) : C.sponsoredCapId(this.rec.capId, lk.pub))); i++) {
        this.nextAdminCap = undefined; linkSeed = rnd(o, 32); lk = C.linkKeys(linkSeed);
      }
      const nowS = BigInt(Math.floor(o.clock.now() / 1000));
      let exp = q.expiresInS === 0 ? 0n : nowS + BigInt(q.expiresInS ?? 24 * 3600);     // B5: 24 h default
      let certs: Uint8Array[], capId: Uint8Array;
      if (this.role === 4) {
        capId = this.nextAdminCap ?? rnd(o, 16); this.nextAdminCap = undefined;
        // U3: a delegated ADMIN whose own cert expires mints no agent key that outlives it (Never included)
        if (this.issuerChain().length && own.expiresAt !== 0n && (exp === 0n || exp > own.expiresAt)) exp = own.expiresAt;
        certs = this.cert(capId, lk.pub, lk.kxPub, role, 3, exp);
      } else {
        // sponsored form (2.1): a direct WRITE member issues agent leaves only, derived cap_id, inside its role and expiry
        if (this.role !== 3 || this.rec.chain.length !== 1 || !eq(own.issuerPub, this.rec.adminPub) || own.flags !== 0) throw new Error("only an ADMIN or a direct WRITE member mints agent keys");
        if (exp === 0n) throw new Error("a sponsored agent key needs an expiry (2.1)");
        if (own.expiresAt !== 0n && exp > own.expiresAt) exp = own.expiresAt;
        capId = C.sponsoredCapId(this.rec.capId, lk.pub);
        const leaf = C.signCert(this.rec.seed, { roomId: this.rec.roomId, capId, subjectPub: lk.pub, subjectKxPub: lk.kxPub, role, minEpoch: Math.max(this.room.curEpoch, own.minEpoch), expiresAt: exp, flags: 3, issuerPub: own.subjectPub });
        certs = [leaf, this.rec.chain[0]];
      }
      await this.keepMinted(capId, lk.kxPub, exp);
      // registration (2.6): agents[X] committed and acknowledged before the key is shown
      const pdoc = this.docs.get(POLICY_DOC_ID);
      const m = pdoc.getMap("agents").setContainer(hex(capId), new LoroMap());
      m.set("cert", certs[0]); m.set("sponsor_cap", hex(this.rec.capId)); m.set("name", q.name.slice(0, 64)); m.set("slug", q.slug);
      m.set("created_at", Math.floor(o.clock.now() / 1000)); m.set("expires_at", Number(exp));
      const sp = m.setContainer("sponsor", new LoroMap()); sp.set("mode", q.mode ?? "editor"); sp.set("state", "live");
      pdoc.commit({ message: JSON.stringify({ kind: "register" }) });
      await this.awaitAck([POLICY_DOC_ID]);
      this.policyChanged();
      const e = this.room.curEpoch; const kEpoch = this.room.o.keyring.get(e)!;
      if (role === 3) {
        // same single-use admission as edit links (B5): the fragment carries the secret, the box the key
        const secret = rnd(o, 32);
        const box = C.sealLinkBox(secret, e, kEpoch, linkSeed, o.random);
        const res = await this.room.http("PUT", `/v1/rooms/${this.roomIdB64u}/box/${b64u(C.linkLookupKey(secret))}`, box);
        if (res.status !== 200 && res.status !== 201) throw new Error(`box PUT ${res.status}`);
        const key = C.makeLinkUrl(q.origin ?? C.SHARE_ORIGIN, this.rec.roomId, { role, epoch: e, kEpoch: secret, linkSeed: new Uint8Array(32), adminPub: this.rec.adminPub, certs });
        return { key, capIdB64u: b64u(capId), expiresAt: exp, slug: q.slug, role };
      }
      const key = C.makeLinkUrl(q.origin ?? C.SHARE_ORIGIN, this.rec.roomId, { role, epoch: e, kEpoch, linkSeed, adminPub: this.rec.adminPub, certs });
      return { key, capIdB64u: b64u(capId), expiresAt: exp, slug: q.slug, role };
    }
    /** AINV-09: one EPOCH_ROTATE for every cap (the `firstOnlyBatchRevoke` null arm revokes the first only) */
    async revokeMany(capIds: Uint8Array[]): Promise<void> {
      if (!capIds.length) return;
      return this.rotateWith(x.mutant?.firstOnlyBatchRevoke ? capIds.slice(0, 1) : capIds);
    }
    policyView(): PolicyView {
      const p = this.pol();
      const agents: PolicyAgent[] = [];
      for (const [k, a] of Object.entries(p.agents)) {
        const eff = effective(p, k); if (!eff) continue;
        agents.push({ capIdB64u: b64u(unhex(k)), name: String(a.name ?? ""), slug: String(a.slug ?? ""), sponsorCapB64u: typeof a.sponsor_cap === "string" ? b64u(unhex(a.sponsor_cap)) : "", createdAt: Number(a.created_at ?? 0), expiresAt: Number(a.expires_at ?? 0),
          sponsor: { mode: (a.sponsor?.mode ?? "editor"), state: (a.sponsor?.state ?? "live") }, owner: a.owner ? { mode_max: (a.owner.mode_max ?? "editor"), state: a.owner.state ?? "live" } : undefined,
          effective: { mode: eff.mode, state: eff.state } });
      }
      return { agents, all_agents: p.all_agents === "paused" ? "paused" : "live", protected_extra: [...(p.protected_extra ?? [])], settings: { ...(p.settings ?? {}) } };
    }
    /** policy write (2.6). The local AR1 mirror throws before anything is committed; resolves on OP_ACK. */
    async setPolicy(c: PolicyChange): Promise<void> {
      await this.firstSync;
      if (this.role < 3) throw new Error("READ capability cannot write the policy");
      if (C.isAgent(W.decodeCapCert(this.rec.chain[0]))) throw new Error("agents never write the policy doc (AR1)");
      const admin = this.role === 4;
      if (!admin && (c.owner || c.all_agents !== undefined || c.protected_extra || c.settings)) throw new Error("only an ADMIN writes the owner layer and share settings (AR1)");
      const pdoc = this.docs.get(POLICY_DOC_ID);
      if (c.agent !== undefined) {
        const k = hex(unb64u(c.agent)); const p = this.pol(); const a = p.agents[k];
        if (!a) throw new Error("agent not registered");
        if (!admin && a.sponsor_cap !== hex(this.rec.capId)) throw new Error("a member controls only the agents it sponsors (AR1)");
        if (!admin && a.sponsor?.state === "removed" && c.sponsor?.state && c.sponsor.state !== "removed") throw new Error("a removed agent stays removed (AR1)");
        const am = pdoc.getMap("agents").get(k) as LoroMap;
        const layer = (name: string) => { const v = am.get(name); return v instanceof LoroMap ? v : am.setContainer(name, new LoroMap()); };
        if (c.sponsor) { const s = layer("sponsor"); if (c.sponsor.mode) s.set("mode", c.sponsor.mode); if (c.sponsor.state) s.set("state", c.sponsor.state); }
        if (c.owner) { const s = layer("owner"); if (c.owner.mode_max) s.set("mode_max", c.owner.mode_max); if (c.owner.state) s.set("state", c.owner.state); }
      }
      const conf = pdoc.getMap("conf");
      if (c.all_agents !== undefined) conf.set("all_agents", c.all_agents);
      if (c.protected_extra) conf.set("protected_extra", [...c.protected_extra]);
      if (c.settings) conf.set("settings", { ...((conf.get("settings") as Record<string, unknown> | undefined) ?? {}), ...c.settings });
      pdoc.commit({ message: JSON.stringify({ kind: "policy" }) });
      await this.awaitAck([POLICY_DOC_ID]);
      if (admin) {
        const now = o.clock.now(), p = this.pol();
        for (const k of c.all_agents !== undefined ? Object.keys(p.agents) : c.agent !== undefined ? [hex(unb64u(c.agent))] : []) {
          if (effective(p, k)?.state === "paused") { if (!this.pauseAck.has(k)) this.pauseAck.set(k, now); } else this.pauseAck.delete(k);
        }
      }
      this.policyChanged();
    }
    /** when this ADMIN device's pause of each agent cap was acknowledged (local monotonic clock, 2.6) */
    pauseAck = new Map<string, number>();
    /** 2.6: an ADMIN device that still receives entries from a paused cap 5 s after its own pause was acknowledged
     *  revokes it; the 5 s decides only this revoke, never an import verdict */
    pauseViolation(capId: Uint8Array) {
      const k = hex(capId), t = this.pauseAck.get(k);
      if (this.role !== 4 || t === undefined || o.clock.now() - t < PAUSE_REVOKE_MS) return;
      const e = effective(this.pol(), k);
      if (e?.state !== "paused" || this.room.revoked.has(k) || this.removing.has(b64u(capId))) return;
      this.removing.add(b64u(capId)); this.pauseAck.delete(k);
      void this.revokeMany([capId]).then(() => emit({ type: "alert", alert: { code: "AGENT_PAUSE_REVOKED", roomIdB64u: this.roomIdB64u, capIdB64u: b64u(capId), detail: `${String(e.rec.name ?? "agent")} kept writing. Revoked.` } }))
        .catch(() => this.removing.delete(b64u(capId)));
    }
    /** B5 / 2.1: an ADMIN device revokes every expired registered agent cap in one EPOCH_ROTATE, at most once per hour
     *  while any is expired; one timer is armed for the next expiry (or the end of the hour) */
    lastExpirySweep = -Infinity; expiryT: unknown = null;
    expirySweep() {
      if (this.role !== 4) return;
      if (this.expiryT) { o.clock.clearTimeout(this.expiryT); this.expiryT = null; }
      const now = o.clock.now(), nowS = Math.floor(now / 1000);
      const open = Object.entries(this.pol().agents).filter(([k, a]) => a.cert instanceof Uint8Array && Number(a.expires_at ?? 0) > 0 && !this.room.revoked.has(k) && !this.removing.has(b64u(unhex(k))));
      if (!open.length) return;
      const expired = open.filter(([, a]) => Number(a.expires_at) <= nowS).map(([k]) => k);
      const arm = (at: number) => { this.expiryT = o.clock.setTimeout(() => { this.expiryT = null; this.expirySweep(); }, Math.max(1, at - now)); };
      if (!expired.length) return arm(Math.min(...open.map(([, a]) => Number(a.expires_at))) * 1000 + 1);
      if (now - this.lastExpirySweep < 3600_000) return arm(this.lastExpirySweep + 3600_000);
      if (this.room.state !== "live") return;          // onSynced runs policyChanged again
      this.lastExpirySweep = now;
      for (const k of expired) this.removing.add(b64u(unhex(k)));
      void this.revokeMany(expired.map(unhex)).catch(() => { for (const k of expired) this.removing.delete(b64u(unhex(k))); }).finally(() => this.expirySweep());
    }
    private policyKey = "";
    private removing = new Set<string>();
    /** "policy" event on any change of the accepted policy; an ADMIN device turns `removed` into a revocation (2.6) */
    policyChanged() {
      if (this.pausedLast && !this.ownPaused()) this.room.kick();     // C19: resumed: the held outbox goes out
      const v = this.policyView(); const k = JSON.stringify(v);
      if (k !== this.policyKey) { this.policyKey = k; emit({ type: "policy", roomIdB64u: this.roomIdB64u, policy: v }); }
      if (this.role !== 4) return;
      this.expirySweep();
      const due = v.agents.filter((a) => a.sponsor.state === "removed" && !this.room.revoked.has(hex(unb64u(a.capIdB64u))) && !this.removing.has(a.capIdB64u));
      if (!due.length || this.room.state !== "live") return;
      for (const a of due) this.removing.add(a.capIdB64u);
      void this.revokeMany(due.map((a) => unb64u(a.capIdB64u))).catch(() => { for (const a of due) this.removing.delete(a.capIdB64u); });
    }
    /** every local change to these docs (all docs: undefined) is sequenced (OP_ACK) */
    async awaitAck(docIds?: DocId[]): Promise<void> {
      const want = docIds?.map(hex);
      const pending = () => this.room.outbox.some((p) => !want || want.includes(hex(p.plain.subarray(0, 16))));
      await this.room.settled();
      while (pending()) {
        if (this.room.state === "detached") throw new Error("share detached before the change was acknowledged");
        await new Promise<void>((r) => o.clock.setTimeout(r, 25));
        await this.room.settled();
      }
    }
    /** G0 (2.4): a doc a newer app wrote is neither read nor edited here */
    private g0(id: DocId) { const why = opaqueReason(this.docs.get(id)); if (why) throw Object.assign(new Error(`NEEDS_NEWER_APP: ${why}`), { code: "NEEDS_NEWER_APP" }); }
    async readAt(path: string, at?: Frontiers) {
      await this.firstSync; const id = this.docIdFor(path, false); await this.docs.ensure(id);
      this.g0(id);
      // the file's bytes as the disk sees them (frontmatter, CSV, Canvas, Base: the kind's projection, 3.1)
      const rel = path;
      if (!at) return { text: projectText(this.docs.get(id), rel), version: this.docs.frontiers(id) };
      return { text: withFork(this.docs.get(id), fromFrontiers(at), (f) => projectText(f, rel)), version: at };
    }
    /** new ops on this device's peer that bring the text back to its state at `to` (history kept) */
    async restore(path: string, to: Frontiers): Promise<Frontiers> {
      if (this.role < 3) throw new Error("READ capability cannot edit");
      const want = (await this.readAt(path, to)).text;
      const id = this.docIdFor(path, false); const doc = this.docs.get(id);
      if (ingestText(doc, path, want).draft) throw new Error("restore target does not parse for this file kind");
      doc.commit({ message: JSON.stringify({ kind: "restore" }) });
      return this.docs.frontiers(id);
    }
    /** presence without a bound editor (agents, Web Guest, CLI) */
    async presence(path: string, p?: PresenceIn): Promise<void> {
      await this.firstSync; const id = this.docIdFor(path, false); await this.docs.ensure(id);
      this.sendPresence(id, p ?? { anchor: 0, head: 0 }, false);
    }
    // ---------- attribution ledger (AINV-10) ----------
    ledger: Array<{ doc: string; peer: string; from: number; to: number; cap: string; seq: number }> = [];
    private ledgerT: unknown = null;
    /** The ledger's stored JSON, built entry by entry: it is append-only and gains a row per acknowledged op, so
     *  serializing all of it every second made a long session pay O(rows) per save (72 us per keystroke at 3,000
     *  rows). Same bytes as enc(this.ledger); a replaced or shortened array starts over. */
    private ledgerJson: { arr: unknown[]; n: number; s: string } | null = null;
    ledgerBytes(): Uint8Array {
      const L = this.ledger; let c = this.ledgerJson;
      if (!c || c.arr !== L || c.n > L.length) c = this.ledgerJson = { arr: L, n: 0, s: "" };
      for (; c.n < L.length; c.n++) c.s += (c.n ? "," : "") + JSON.stringify(L[c.n], encRep);
      return A("[" + c.s + "]");
    }
    private saveLedgerSoon() {
      if (!this.ledgerT) this.ledgerT = o.clock.setTimeout(() => { this.ledgerT = null; void o.store.put("ledger", this.roomIdB64u, this.ledgerBytes()).catch(() => undefined); }, 1000);
    }
    async loadLedger() { const b = await o.store.get("ledger", this.roomIdB64u).catch(() => null); if (b) try { this.ledger = dec<Share["ledger"]>(b); } catch { this.ledger = []; } }
    /** an accepted remote entry: confirmed_vv advances, the ledger records its spans, "op" fires */
    accepted(a: Applied) {
      a.confirm?.();
      if (!a.author || a.checkpoint || a.kind !== 1) return;
      let spans: Array<{ peer: bigint; from: number; to: number }>;
      try { spans = a.spans ?? headerSpans(a.update); } catch { return; }
      const d = hex(a.docId), cap = hex(a.author.capId), seq = Number(a.seq);
      this.turn(a.docId, cap, C.isAgent(a.author.certs[0]));
      for (const s of spans) this.ledger.push({ doc: d, peer: String(s.peer), from: s.from, to: s.to, cap, seq });
      this.saveLedgerSoon();
      if (eq(a.docId, POLICY_DOC_ID)) this.policyChanged();
      if (listeners.op.size) emit({ type: "op", op: { roomIdB64u: this.roomIdB64u, docIdB64u: b64u(a.docId), path: this.pathForDoc(a.docId), capIdB64u: b64u(a.author.capId), seq, ...(a.tsMs ? { tsMs: a.tsMs } : {}), agent: C.isAgent(a.author.certs[0]), kind: 1, spans: spans.map((s) => ({ peer: String(s.peer), from: s.from, to: s.to })) } });
    }
    // ---------- swarm governor counters (AINV-05, L5) ----------
    /** per doc, the run of consecutive sequenced entries by agent caps with no person's entry between */
    gov = new Map<string, { run: Array<{ t: number; cap: string }>; until: number; seen: Set<string>; lastOwn: number }>();
    govOf(k: string) { let g = this.gov.get(k); if (!g) this.gov.set(k, g = { run: [], until: 0, seen: new Set(), lastOwn: 0 }); return g; }
    /** one sequenced kind-1 entry, in sequence order (remote: accepted(); own: OP_ACK). At 20 within 60 s from at least
     *  2 agent caps: ERR_AGENT_LOOP and 300 s of silence for agent writers on this doc. People are never counted
     *  against; a lone agent never trips; `.agents/handoffs.jsonl` is exempt. */
    turn(docId: DocId, cap: string, agent: boolean) {
      // a person's entry only ends the agent run on this doc: no path lookup on every keystroke ack
      if (!agent) { const g = this.gov.get(hex(docId)); if (g && (g.run.length || g.seen.size)) { g.run = []; g.seen.clear(); } return; }
      const path = this.pathForDoc(docId);
      if (eq(docId, INDEX_DOC_ID) || eq(docId, POLICY_DOC_ID) || path?.endsWith(".agents/handoffs.jsonl")) return;
      const k = hex(docId), g = this.govOf(k), now = o.clock.now();
      if (x.mutant?.hashOnlyGovernor) {             // null arm: a formatter-style governor that only counts repeated states
        const h = this.docs.isHot(docId) ? hex(C.H128(A(this.docs.get(docId).getText("body").toString()))) : "";
        if (!g.seen.has(h)) { g.seen.add(h); return; }
      }
      g.run.push({ t: now, cap }); g.run = g.run.filter((e) => now - e.t < LOOP_TRIP_MS);
      if (g.run.length >= LOOP_TRIP && new Set(g.run.map((e) => e.cap)).size >= 2 && now >= g.until) {
        g.until = now + LOOP_SILENCE_MS; g.run = []; g.seen.clear();
        emit({ type: "alert", alert: { code: "ERR_AGENT_LOOP", roomIdB64u: this.roomIdB64u, detail: `${LOOP_TRIP} consecutive agent entries from 2+ agents on ${path ?? k}; agents silent on it for ${LOOP_SILENCE_MS / 1000} s` } });
      }
    }
    /** before an agent's own write: silent after a trip, 1 per 2 s at 12 within 30 s (L5 throttle) */
    async governAgentWrite(id: DocId) {
      const g = this.govOf(hex(id)), now = o.clock.now();
      if (now < g.until) throw new Error(`ERR_AGENT_LOOP: agent writes to this doc are paused for ${Math.ceil((g.until - now) / 1000)} s`);
      const recent = g.run.filter((e) => now - e.t < LOOP_THROTTLE_MS);
      if (recent.length >= LOOP_THROTTLE && new Set(recent.map((e) => e.cap)).size >= 2 && now - g.lastOwn < 2000)
        await new Promise<void>((r) => o.clock.setTimeout(r, 2000 - (now - g.lastOwn)));
      g.lastOwn = o.clock.now();
    }
    // ---------- proposals (2.7) ----------
    /** single adopter (B6): an ADMIN device; with no ADMIN online, the online non-agent WRITE device with the lowest cap_id */
    /** B6 single adopter (2.7): the ADMIN device adopts at once; a non-agent WRITE device waits ADOPT_STEP_MS times
     *  (1 + its rank by cap_id among the room's non-agent WRITE caps), then adopts only if nobody has. Presence of an
     *  online ADMIN or of a lower-ranked online writer skips it. Agents and READ caps never adopt. */
    adoptRank(): number {
      if (this.role === 4) return 0;
      if (this.role !== 3 || C.isAgent(W.decodeCapCert(this.rec.chain[0]))) return -1;
      const me = hex(this.rec.capId); let rank = 0;
      for (const c of this.room.caps.values()) if (c.role >= 3 && !C.isAgent(c.certs[0]) && !this.room.revoked.has(hex(c.capId)) && hex(c.capId) < me) rank++;
      return rank + 1;
    }
    private presenceSkip(): boolean {
      const now = o.clock.now();
      for (const p of this.presencePeers.values()) {
        if (now >= p.exp || p.agent) continue;
        const c = [...this.room.caps.values()].find((x) => b64u(x.capId) === p.capIdB64u);
        if (c && (c.role === 4 || (c.role === 3 && !C.isAgent(c.certs[0]) && hex(c.capId) < hex(this.rec.capId)))) return true;
      }
      return false;
    }
    adopt(docId: DocId, blob: Uint8Array) {
      const rank = this.adoptRank(); if (rank < 0) return;
      const pid = hex(blob.subarray(0, 16));
      const run = async () => {
        if (rank > 0 && this.presenceSkip()) return;
        if (this.room.state === "detached" || !this.propStore.get(hex(docId))?.has(pid)) return;
        await this.docs.ensure(docId);
        const doc = this.docs.get(docId);
        if (doc.getMap("proposals").get(pid) !== undefined || doc.getMap("proposals_state").get(pid) !== undefined) return;
        doc.getMap("proposals").set(pid, blob); doc.commit({ message: JSON.stringify({ kind: "adopt", pid }) });
      };
      if (rank === 0) { void run().catch(() => undefined); return; }
      o.clock.setTimeout(() => { void run().catch(() => undefined); }, ADOPT_STEP_MS * rank);
    }
    /** C23: a checkpoint prunes the kind-2 entries before covers_seq, so a stored proposal nobody adopted yet goes into
     *  the doc's proposals map before the snapshot is taken (the committer is a non-agent WRITE or ADMIN device) */
    async adoptPending() {
      if (this.adoptRank() < 0) return;
      for (const [d, m] of [...this.propStore]) {
        if (!m.size) continue;
        const id = unhex(d); if (this.pathForDoc(id) === undefined) continue;
        await this.docs.ensure(id); const doc = this.docs.get(id);
        const props = doc.getMap("proposals"), st = doc.getMap("proposals_state"); let n = 0;
        for (const [pid, blob] of m) if (props.get(pid) === undefined && st.get(pid) === undefined) { props.set(pid, blob); n++; }
        if (n) doc.commit({ message: JSON.stringify({ kind: "adopt", pid: [...m.keys()][0] }) });
      }
    }
    private proposalBlobs(path: string): { id: DocId; doc: LoroDoc; blobs: Map<string, Uint8Array> } {
      const id = this.docIdFor(path, false); const doc = this.docs.get(id);
      const blobs = new Map(this.proposalsFor(id));
      for (const [pid, v] of Object.entries(doc.getMap("proposals").toJSON() as Record<string, unknown>)) if (v instanceof Uint8Array && !blobs.has(pid)) blobs.set(pid, v);
      const st = doc.getMap("proposals_state").toJSON() as Record<string, unknown>;
      for (const pid of Object.keys(st)) blobs.delete(pid);
      return { id, doc, blobs };
    }
    /** U3: pending proposals of a file without hydrating it: stored kind-2 blobs, or a hot doc's adopted map */
    hasProposals(path: string): boolean {
      let id: DocId; try { id = this.docIdFor(path, false); } catch { return false; }
      if (this.propStore.get(hex(id))?.size) return true;
      if (!this.docs.isHot(id)) return false;
      const doc = this.docs.get(id); const m = doc.getMap("proposals");
      if (m.size === 0) return false;
      const st = doc.getMap("proposals_state"); for (const k of m.keys()) if (st.get(k) === undefined) return true;
      return false;
    }
    proposalList(path: string): ProposalInfo[] {
      const out: ProposalInfo[] = [];
      const { doc, blobs } = this.proposalBlobs(path);
      for (const [pid, b] of blobs) { try { const text = this.proposedText(doc, path, pid, b); out.push({ pidHex: pid, base: W.decodeCanonVV(b.subarray(17, 21 + 12 * new DataView(b.buffer, b.byteOffset + 17).getUint32(0))).map(([peer, counter]) => ({ peer, counter })), fromCapB64u: this.proposalFrom.get(pid), ...(text !== undefined ? { text } : {}) }); } catch { /* malformed: not listed */ } }
      return out;
    }
    /** P3: the file as accepting proposal `pidHex` would leave it (base + proposal, projected as read() does) */
    proposalText(path: string, pidHex: string): string | undefined {
      const hit = this.proposedTexts.get(pidHex); if (hit !== undefined) return hit;
      const { doc, blobs } = this.proposalBlobs(path); const b = blobs.get(pidHex);
      return b ? this.proposedText(doc, path, pidHex, b) : undefined;
    }
    /** proposal blobs never change: their projected text is kept by proposal id (bounded) */
    private proposedTexts = new Map<string, string>();
    private proposedText(doc: LoroDoc, path: string, pid: string, b: Uint8Array): string | undefined {
      const hit = this.proposedTexts.get(pid); if (hit !== undefined) return hit;
      if (b[16] !== 1) return undefined;
      try {
        const n = new DataView(b.buffer, b.byteOffset + 17).getUint32(0), end = 21 + 12 * n;
        const base = W.decodeCanonVV(b.subarray(17, end)).map(([peer, counter]) => ({ peer: String(peer) as `${number}`, counter }));
        // remote proposal bytes: guarded and imported in a watched window keyed by the blob's hash, a trap rethrown
        // (4.3 item 5, design-gate R4); a blob that hung or trapped once is never decoded again
        const key = hex(sha256(b)); if (this.room.quarantined.has(key)) return undefined;
        const t = this.watched(key, undefined, () => withFork(doc, base, (f) => { const upd = b.subarray(end); if (guardReusedOpIds(f, upd)) throw new Error("proposal update rejected by import guard"); f.import(upd); return projectText(f, path); }));
        if (this.proposedTexts.size >= 256) this.proposedTexts.clear();
        this.proposedTexts.set(pid, t); return t;
      } catch (err) { if (err instanceof WebAssembly.RuntimeError) throw err; return undefined; }
    }
    /** P3 "Restore to...": every sequenced entry that changed this file, oldest first, with its author and the
     *  version right after it (restore(path, version) brings the text back to it) */
    async listVersions(path: string): Promise<VersionInfo[]> {
      await this.firstSync; const id = this.docIdFor(path, false); const d = hex(id), agents = this.pol().agents;
      const bySeq = new Map<number, VersionInfo>();
      for (const l of this.ledger) {
        if (l.doc !== d) continue;
        let v = bySeq.get(l.seq);
        if (!v) { const name = agents[l.cap]?.name; bySeq.set(l.seq, v = { seq: l.seq, capIdB64u: b64u(unhex(l.cap)), agent: this.capIsAgent(l.cap), ...(typeof name === "string" && name ? { name } : {}), version: [] }); }
        const p = BigInt(l.peer), i = v.version.findIndex((f) => f.peer === p);
        if (i < 0) v.version.push({ peer: p, counter: l.to - 1 }); else if (v.version[i].counter < l.to - 1) v.version[i].counter = l.to - 1;
      }
      return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    }
    /** C42: who wrote each character of read(path).text in [from, to): runs of one peer with its cap when known */
    async authorship(path: string, from = 0, to?: number): Promise<AuthorRun[]> {
      await this.firstSync; const id = this.docIdFor(path, false); await this.docs.ensure(id); this.g0(id);
      const doc = this.docs.get(id), pre = bodyPrefix(doc, path);
      if (pre === null) throw new Error("authorship covers Markdown and plain-text files");
      const capOf = this.capOfPeer(id), t = doc.getText("body");
      try {
        const n = pre.length + t.length, end = Math.min(to ?? n, n), runs: AuthorRun[] = [];
        for (let i = Math.max(0, from); i < end; i++) {
          const peer = i < pre.length ? "" : String(t.getEditorOf(i - pre.length) ?? "");
          const last = runs[runs.length - 1];
          if (last && last.peer === peer && last.to === i) { last.to = i + 1; continue; }
          const c = peer ? capOf(peer) : undefined;
          runs.push({ from: i, to: i + 1, peer, ...(c ? { capIdB64u: b64u(unhex(c)), agent: this.capIsAgent(c) } : {}) });
        }
        return runs;
      } finally { t.free(); }
    }
    proposalFrom = new Map<string, string>();
    /** Accept (2.7 re-authoring): diff(base, proposed) applied under this device's own peer, merged as kind 1 */
    async acceptProposal(path: string, pidHex: string): Promise<Frontiers> {
      if (this.role < 3 || C.isAgent(W.decodeCapCert(this.rec.chain[0]))) throw new Error("only a person accepts a proposal");
      const { id, doc, blobs } = this.proposalBlobs(path); const b = blobs.get(pidHex);
      if (!b || b[16] !== 1) throw new Error("no such pending proposal");
      const n = new DataView(b.buffer, b.byteOffset + 17).getUint32(0), end = 21 + 12 * n;
      const base = W.decodeCanonVV(b.subarray(17, end)).map(([peer, counter]) => ({ peer: String(peer) as `${number}`, counter }));
      const upd = b.subarray(end);
      // C24: the whole file (frontmatter, structured kinds), projected and ingested as read() and the disk peer do
      const key = hex(sha256(b)); if (this.room.quarantined.has(key)) throw new Error("proposal quarantined: its bytes hung or trapped the decoder");
      const proposed = this.watched(key, undefined, () => withFork(doc, base, (f1) => { if (guardReusedOpIds(f1, upd)) throw new Error("proposal update rejected by import guard"); f1.import(upd); return projectText(f1, path); }));
      const u = withFork(doc, base, (f2) => {
        const stable = this.docs.peer, vb = vvOf(f2), vh = vvOf(doc);
        f2.setPeerId((vb.get(String(stable)) ?? 0) === (vh.get(String(stable)) ?? 0) ? stable : C.boundPeer(this.rec.capId, new DataView(rnd(o, 4).buffer).getUint32(0) & 0x7fffffff));
        if (ingestText(f2, path, proposed).draft) throw new Error("DRAFT: the proposal does not parse for this file kind");
        f2.commit({ message: JSON.stringify({ kind: "accept", pid: pidHex, from: this.proposalFrom.get(pidHex) ?? null }) });
        return f2.export({ mode: "update", from: doc.oplogVersion() });
      });
      this.importOwn(id, u);
      this.decide(doc, pidHex, "accepted");
      return this.docs.frontiers(id);
    }
    async rejectProposal(path: string, pidHex: string): Promise<void> {
      if (this.role < 3) throw new Error("READ capability cannot decide a proposal");
      const { doc, blobs } = this.proposalBlobs(path); if (!blobs.has(pidHex)) throw new Error("no such pending proposal");
      this.decide(doc, pidHex, "rejected");
    }
    private decide(doc: LoroDoc, pid: string, st: "accepted" | "rejected") {
      doc.getMap("proposals_state").set(pid, st);
      if (doc.getMap("proposals").get(pid) !== undefined) doc.getMap("proposals").delete(pid);
      doc.commit({ message: JSON.stringify({ kind: st === "accepted" ? "accept-state" : "reject", pid }) });
    }
    // ---------- rollback per agent (3.7, AINV-10) ----------
    async rollbackCap(capId: Uint8Array, q: { fromSeq: number; toSeq?: number; revokeFirst?: boolean }): Promise<RollbackResult> {
      if (this.role < 3) throw new Error("READ capability cannot roll back");
      const revokeFirst = q.revokeFirst ?? true;
      let toSeq = q.toSeq;
      if (revokeFirst) {
        if (this.role !== 4) throw new Error("only an ADMIN revokes; pass revokeFirst: false");
        if (!this.room.revoked.has(hex(capId))) await this.revokeMany([capId]);
        const c = this.room.revoked.get(hex(capId));
        if (toSeq === undefined && c !== undefined) toSeq = Number(c) - 1;
      }
      const a = q.fromSeq, b = toSeq ?? Number(this.room.head?.seq ?? 0n);
      const ck = hex(capId);
      const S = this.ledger.filter((l) => l.cap === ck && l.seq >= a && l.seq <= b);
      const byDoc = new Map<string, typeof S>(); for (const l of S) { const v = byDoc.get(l.doc); if (v) v.push(l); else byDoc.set(l.doc, [l]); }
      const res: RollbackResult = { capIdB64u: b64u(capId), fromSeq: a, toSeq: b, revoked: this.room.revoked.has(ck), docs: 0, restoredRuns: 0, removedRuns: 0, untrashed: 0,
        limits: ["no excision from history", "restored text has new ids", "orphan runs listed", "restore position at the tombstone", "taint not tracked: other agents' derived ops stay (listed)", "window bounded by log pruning (24 h after a VERIFIED checkpoint)", "linear cost in the Worker", "cleanliness depends on edit granularity"] };
      res.orphans = []; res.tainted = [];
      // single flight (5.3): key rollback:<cap_id>:<a>:<b> in the index `claims` map, Loro LWW; execute only after the
      // write is acknowledged and this device still holds the key
      if (S.length && !x.mutant?.naiveCheckoutRollback) {
        const key = `rollback:${ck}:${a}:${b}`, me = b64u(this.room.o.me.capId), claims = this.docs.index().getMap("claims");
        if (claims.get(key) === undefined) { claims.set(key, me); this.docs.index().commit(); }
        await this.awaitAck([INDEX_DOC_ID]);
        const holder = claims.get(key);
        if (holder !== me) { res.claimedBy = String(holder); return res; }
      }
      // the index first: untrashed files keep their doc ids, so their bodies roll back in place
      const order = [...byDoc.keys()].sort((x, y) => (x === hex(INDEX_DOC_ID) ? -1 : y === hex(INDEX_DOC_ID) ? 1 : 0));
      for (const dk of order) {
        const id = unhex(dk); await this.docs.ensure(id);
        const doc = this.docs.get(id), spans = byDoc.get(dk)!;
        if (x.mutant?.naiveCheckoutRollback) { this.naiveRollback(id, doc, spans); res.docs++; continue; }
        const r = rollbackDoc(doc, spans, () => {
          const F = toFrontiers(doc.frontiers()).map((f) => [f.peer, f.counter] as [bigint, number]);
          return { peer: C.H64(cat(A("obmp-rollback-v1"), id, capId, u64(BigInt(a)), u64(BigInt(b)), C.canonFr(F))), message: JSON.stringify({ kind: "rollback", cap: ck, a, b, fr: F.map(([p, c]) => [String(p), c]) }) };
        }, eq(id, INDEX_DOC_ID) ? null : this.docPaths(b64u(id))[0] ?? null);
        res.orphans.push(...r.orphans.map((o) => ({ docIdB64u: b64u(id), ...o }))); res.tainted.push(...r.tainted.map((t) => ({ docIdB64u: b64u(id), ...t })));
        if (r.update) { this.importOwn(id, r.update); res.docs++; }
        res.restoredRuns += r.restored; res.removedRuns += r.removed; res.untrashed += r.untrashed;
      }
      await this.awaitAck();
      return res;
    }
    /** an update this engine made on a fork (agentEdit, accept, rollback): import, send, and bring the disk along
     *  (the DocSet reports it as "localImport", which the disk peer's own ingests use, so the disk is told here) */
    private importOwn(id: DocId, u: Uint8Array) {
      this.docs.importLocal(id, u);
      if (eq(id, INDEX_DOC_ID)) this.scheduleReconcile(); else this.disk?.onDocChanged(id, false);
    }
    /** `naiveCheckoutRollback` null arm: the doc goes back to its state before the cap's first span, dropping every
     *  edit made after it by anyone */
    private naiveRollback(id: DocId, doc: LoroDoc, spans: Array<{ peer: string; from: number }>) {
      let deps: Array<{ peer: `${number}`; counter: number }> = [];
      for (const s of spans) { const ch = doc.getChangeAt({ peer: s.peer as `${number}`, counter: s.from }); if (ch) { deps = ch.deps; break; } }
      const want = withFork(doc, deps, (f) => f.getText("body").toString());
      const t = doc.getText("body");
      for (const sp of diffAlgo1(t.toString(), want)) { if (sp.del) t.delete(sp.pos, sp.del); if (sp.insert) t.insert(sp.pos, sp.insert); }
      doc.commit({ message: JSON.stringify({ kind: "restore" }) }); void id;
    }
    async bind(path: string, editor: EditorPort): Promise<BoundDoc> {
      await this.firstSync;
      const id = this.docIdFor(path, this.role >= 3);
      try { (editor as { docId: DocId }).docId = id; } catch { /* read-only docId: ignored */ }
      await this.docs.ensure(id);
      const doc = this.docs.get(id);
      this.docs.pin(id);                                          // a bound view is never evicted (ADR-04)
      const text = doc.getText("body");
      const undo = this.docs.undo(id);
      // R6: the editor shows the file as the disk does (BOM + frontmatter + body; a model kind's projection), never
      // the body alone. `draft` is a frontmatter block typed in the editor that does not parse yet: it stays in the
      // editor (and out of the CRDT, 3.4) until it parses, and remote body edits land after it.
      let draft: string | null = null;
      // the prefix changes only with a change outside the body text: cached between those (a keystroke reads it)
      let pre: string | null | undefined;
      const prefix = () => (draft ?? (pre === undefined ? (pre = bodyPrefix(doc, path)) : pre));
      const want = () => { const p = prefix(); return p === null ? projectText(doc, path) : p + text.toString(); };
      const unsub = doc.subscribe((ev) => {
        const bodyOnly = ev.events.every((e) => e.diff.type === "text" && String(e.target) === String(text.id));
        if (!bodyOnly) pre = undefined;
        if (ev.by === "local" || ev.by === "checkout") return;
        const p = bodyOnly ? prefix() : null;
        if (p !== null && editor.text().startsWith(p)) {
          for (const e of ev.events) if (e.diff.type === "text") editor.applyRemote(diffToDeltas(e.diff.diff as never).map((d) => ({ from: d.from + p.length, to: d.to + p.length, insert: d.insert })), true);
        } else syncEditor();
      });
      const sh = () => this;   // the BoundDoc methods below run on the live share
      const k = hex(id);
      let done = false;
      const entry = { editor, unbind: () => {
        if (done) return; done = true; unsub(); this.docs.unpin(id);
        const set = this.bound.get(k); set?.delete(entry);
        if (!set || set.size === 0) {                                // the last pane closed
          this.bound.delete(k); this.disk?.unbound(id);
          if (this.mine?.hb && eq(this.mine.plain.docId, id)) this.leave(true);
        }
      } };
      const set = this.bound.get(k) ?? new Set(); set.add(entry); this.bound.set(k, set);
      function syncEditor() { const cur = editor.text(), w = want(); if (cur !== w) editor.applyRemote(diffAlgo1(cur, w).map((s) => ({ from: s.pos, to: s.pos + s.del, insert: s.insert })), true); }
      { const w = want(); if (editor.text() !== w) editor.applyRemote([{ from: 0, to: editor.text().length, insert: w }], false); }
      const applyTo = (s0: string, tr: TextDelta[]) => { let out = s0; for (const d of [...tr].sort((a, b) => b.from - a.from)) out = out.slice(0, d.from) + d.insert + out.slice(d.to); return out; };
      return {
        local(tr) {
          if (sh().role < 3) return;
          const p = prefix();
          if (p !== null && tr.every((d) => d.from >= p.length)) applyDeltas(doc, tr.map((d) => ({ from: d.from - p.length, to: d.to - p.length, insert: d.insert })), text);
          else {
            // an edit inside the frontmatter (or a model kind): the whole editor text is ingested as the disk would be
            const full = applyTo(want(), tr);
            const r = ingestText(doc, path, full); pre = undefined;
            if (r.draft && bodyPrefix(doc, path) !== null) {
              const sp = splitFm(full.replace(/^\uFEFF/, "")); const body = sp.body;
              draft = full.slice(0, full.length - body.length);
              const cur = text.toString();
              for (const s2 of diffAlgo1(cur, body)) { if (s2.del) text.delete(s2.pos, s2.del); if (s2.insert) text.insert(s2.pos, s2.insert); }
            } else draft = null;
            doc.commit(); sh().lastTextSeq.set(k, ++sh().opSeq);
            if (draft === null && editor.text() === full) syncEditor();      // ingest may normalize what was typed
            return;
          }
          doc.commit(); sh().lastTextSeq.set(k, ++sh().opSeq);
        },
        // Loro reports undo/redo as local changes, so the editor is brought to the doc text here. A local tree move
        // newer than this doc's last edit (or any, once the text stack is empty) is undone first, as one step.
        undo() {
          const t = sh().treeUndo.at(-1);
          if (t && (t.seq > (sh().lastTextSeq.get(k) ?? 0) || !undo.canUndo())) { sh().treeUndo.pop(); sh().undoTreeMove(t); return true; }
          const ok = undo.canUndo() && undo.undo(); if (ok) { draft = null; pre = undefined; syncEditor(); } return !!ok;
        },
        redo() { const ok = undo.canRedo() && undo.redo(); if (ok) { draft = null; pre = undefined; syncEditor(); } return !!ok; },
        // editor offsets include the frontmatter; presence names body positions (a caret inside it: the body start)
        presence(p: PresenceIn) { const n = prefix()?.length ?? 0; sh().sendPresence(id, n ? { ...p, anchor: Math.max(0, p.anchor - n), head: Math.max(0, p.head - n) } : p, true); },
        unbind() { entry.unbind(); },
        undoManager: undo,
      } as BoundDoc;
    }
    /** `hb`: an editor's caret, re-sent every PRESENCE_HEARTBEAT_MS until leave (agents' one-off presence is not) */
    sendPresence(docId: DocId, p: PresenceIn, hb: boolean) {
      const text = this.docs.get(docId).getText("body");
      // offsets travel as "after the char at offset-1" (anchor_side 1); offset 0 is the zero id (5.9, B24)
      const idAt = (off: number) => (off > 0 ? text.getCursor(Math.min(off, text.length) - 1)?.pos() : undefined);
      const a = idAt(p.anchor); const h = idAt(p.head);
      const { nm, initials } = this.presenceId();
      const plain: W.PresencePlain = { colorIdx: C.presenceIndex(this.rec.capId), shape: C.presenceIndex(this.rec.capId), flags: (p.noCaret ? 4 : 0) | (p.following ? 2 : 0) | (o.agent ? 1 : 0), initials, name: nm, docId,
        anchorPeer: a ? BigInt(a.peer) : 0n, anchorCounter: a?.counter ?? 0, anchorSide: a ? 1 : 0, headPeer: h ? BigInt(h.peer) : 0n, headCounter: h?.counter ?? 0, ttlMs: PRESENCE_TTL_MS, lastSeq: 0n, chain16: new Uint8Array(16), tag: sessionTag };
      this.mine = { plain: { ...plain }, hb };
      this.room.sendPresence(plain);
      if (hb) this.armHeartbeat(); else this.stopHeartbeat();
    }
    private armHeartbeat() {
      if (this.presHbT) return;
      this.presHbT = o.clock.setTimeout(() => {
        this.presHbT = null;
        if (!this.mine?.hb) return;
        if (this.room.state === "live") this.room.sendPresence({ ...this.mine.plain });
        this.armHeartbeat();
      }, PRESENCE_HEARTBEAT_MS);
    }
    private stopHeartbeat() { if (this.presHbT) { o.clock.clearTimeout(this.presHbT); this.presHbT = null; } }
    /** Tell the room this device's caret is gone: one frame with ttl 0 on the all-0xff doc id, past the rate bucket. A
     *  0.2.4 receiver drops the entry at once; a 0.2.3 receiver finds no such doc, so no path and no offset, and draws
     *  no caret (not the zero id: a share holds a doc under it, and 0.2.3 resolves the zero position there to offset 0,
     *  the top of the note). The heartbeat stops. `forget`: the caret is not coming back (last pane closed, dispose);
     *  otherwise reannounce() sends it again (page visible, resume). */
    leave(forget: boolean) {
      const m = this.mine; if (!m) return;
      this.stopHeartbeat();
      if (forget) this.mine = null;
      this.room.sendPresence({ ...m.plain, flags: m.plain.flags & 1, docId: new Uint8Array(16).fill(0xff), anchorPeer: 0n, anchorCounter: 0, anchorSide: 0, headPeer: 0n, headCounter: 0, ttlMs: 0 }, true);
    }
    private presenceId(): { nm: string; initials: string } {
      const name = (o.agent ?? o.deviceName).slice(0, 40);
      const initials = o.initials ? o.initials.replace(/[^\x20-\x7e]/g, "?").slice(0, 3).padEnd(3, " ") : (/^[\x20-\x7e]*$/.test(name) ? name.split(/\s+/).map((w) => w[0] ?? "").join("").replace(/[^A-Za-z]/g, "").slice(0, 3) : "?").padEnd(3, " ");
      let nm = name; while (A(nm).length > 40) nm = nm.slice(0, -1);
      return { nm, initials };
    }
    /** after a leave, this device's caret again (page visible, back from the bfcache or a suspend) */
    reannounce() { const m = this.mine; if (!m?.hb || this.presHbT) return; if (this.room.state === "live") this.room.sendPresence({ ...m.plain }); this.armHeartbeat(); }
    /** UTF-16 offset of a presence position in a loaded doc as the editor shows it (BOM and frontmatter first), or
     *  undefined when the doc or the op is not here. */
    offsetOf(docId: DocId, peer: bigint, counter: number, side: number): number | undefined {
      if (!this.docs.isHot(docId)) return undefined;
      const path = this.pathForDoc(docId);
      const n = path === undefined ? 0 : bodyPrefix(this.docs.get(docId), path)?.length ?? 0;
      const r = this.bodyOffsetOf(docId, peer, counter, side);
      return r === undefined ? undefined : r + n;
    }
    private bodyOffsetOf(docId: DocId, peer: bigint, counter: number, side: number): number | undefined {
      if (peer === 0n && counter === 0) return 0;
      let c: Cursor | undefined;
      try {
        const zz = (counter << 1) ^ (counter >> 31);
        c = Cursor.decode(cat(Uint8Array.of(1), varint(peer), varint(BigInt(zz >>> 0)), Uint8Array.of(0, 4), A("body"), Uint8Array.of(0, side === 1 ? 2 : 1, 0)));
        const d = this.docs.get(docId); const r = d.getCursorPos(c);
        // Loro reports the char's own offset; "after the char" is one past it
        return r && typeof r.offset === "number" ? Math.min(r.offset + (side === 1 ? 1 : 0), d.getText("body").length) : undefined;
      } catch { return undefined; } finally { c?.free(); }
    }
    onPresence(capId: Uint8Array, p: W.PresencePlain) {
      if (this.room.capRevoked(capId)) return;
      // P1-5: one entry per session of a cap (a 0.2.3 sender sends no tag: one entry per cap)
      const cap = b64u(capId), key = p.tag === undefined ? cap : `${cap}#${p.tag}`;
      // ttl 0 is a leave (0.2.4): the entry goes now, not at the sweep; a tagged leave drops only its own session, an
      // untagged one every session of the cap
      if (p.ttlMs === 0) {
        let gone = this.presencePeers.delete(key);
        if (p.tag === undefined) for (const [k, x] of [...this.presencePeers]) if (x.capIdB64u === cap) gone = this.presencePeers.delete(k) || gone;
        if (gone) this.emitPresence();
        return;
      }
      // flags bit 2: a view that never had focus, listed with no caret (0.2.4; a 0.2.3 sender leaves it 0)
      const at = (p.flags & 4) === 0 ? p : undefined;
      const { anchor, head } = this.resolvePresence(at);
      this.presencePeers.set(key, { capIdB64u: cap, name: p.name, initials: p.initials.trim(), colorIdx: C.presenceIndex(capId), shape: C.presenceIndex(capId), agent: (p.flags & 1) === 1, path: this.pathForDoc(p.docId), anchor, head, exp: o.clock.now() + Math.min(p.ttlMs, PRESENCE_TTL_MAX_MS), at });
      this.emitPresence();
    }
    /** offsets of a held caret in the doc as it is now: the frame carries op ids, so a caret follows edits around it */
    private resolvePresence(at: W.PresencePlain | undefined): { anchor?: number; head?: number } {
      if (!at) return {};
      return { anchor: this.offsetOf(at.docId, at.anchorPeer, at.anchorCounter, at.anchorSide), head: this.offsetOf(at.docId, at.headPeer, at.headCounter, 1) };
    }
    /** A doc changed: carets held on it move with the text (re-resolved and emitted at most every 100 ms). */
    presenceDocChanged(id: DocId) {
      if (this.presResolveT) return;
      let on = false; for (const x of this.presencePeers.values()) if (x.at && eq(x.at.docId, id)) { on = true; break; }
      if (!on) return;
      this.presResolveT = o.clock.setTimeout(() => {
        this.presResolveT = null;
        let moved = false;
        for (const x of this.presencePeers.values()) {
          const r = this.resolvePresence(x.at);
          if (r.anchor !== x.anchor || r.head !== x.head) { x.anchor = r.anchor; x.head = r.head; moved = true; }
        }
        if (moved) this.emitPresence();
      }, 100);
    }
    /** Offline or detached, this device cannot see who is here: the list empties. Live, a revoked cap's entry goes. */
    presenceOnStatus() {
      const before = this.presencePeers.size;
      if (this.room.state === "offline" || this.room.state === "detached") this.presencePeers.clear();
      else for (const [k, x] of [...this.presencePeers]) if (this.room.capRevoked(unb64u(x.capIdB64u))) this.presencePeers.delete(k);
      if (this.presencePeers.size !== before) this.emitPresence();
    }
    /** Drop expired entries, emit the rest, and arm the sweep for the next expiry: a peer whose frames stop goes at
     *  its ttl even when no other presence frame ever arrives. */
    emitPresence() {
      const now = o.clock.now();
      for (const [k, x] of this.presencePeers) if (x.exp <= now) this.presencePeers.delete(k);
      if (this.presSweepT) { o.clock.clearTimeout(this.presSweepT); this.presSweepT = null; }
      let next = Infinity; for (const x of this.presencePeers.values()) next = Math.min(next, x.exp);
      if (next !== Infinity) this.presSweepT = o.clock.setTimeout(() => { this.presSweepT = null; this.emitPresence(); }, next - now + 1);
      emit({ type: "presence", roomIdB64u: this.roomIdB64u, peers: [...this.presencePeers.values()].map(({ exp: _e, at: _a, ...rest }) => rest) });
    }
    /** An agent edit on the file's projected text (the bytes `read` returns): splices (Unicode scalar positions) apply
     *  right to left onto the projection, then the result goes in through the kind's ingest (E-A9 B3: ALGO = 1 for text
     *  bodies; frontmatter per key; CSV, Canvas, Base structured). Bytes that do not parse for the kind are refused. */
    applyAgentEdit(d: LoroDoc, path: string, edit: { splices?: Array<{ pos: number; del: number; insert: string }>; newText?: string }) {
      const rel = path;
      let text = edit.newText;
      if (text === undefined) {
        // U1: splices are UTF-16 offsets against the base (ports.ts Splice), as diffAlgo1 makes them
        const base = projectText(d, rel); const sps = edit.splices ?? [];
        const mid = (i: number) => i > 0 && i < base.length && /[\uDC00-\uDFFF]/.test(base[i]) && /[\uD800-\uDBFF]/.test(base[i - 1]);
        for (const sp of sps) {
          if (!Number.isInteger(sp.pos) || !Number.isInteger(sp.del) || sp.pos < 0 || sp.del < 0 || sp.pos + sp.del > base.length) throw new Error("splice out of range of the base text");
          if (mid(sp.pos) || mid(sp.pos + sp.del)) throw new Error("splice splits a surrogate pair");
        }
        text = applySplices(base, sps);
      }
      if (ingestText(d, rel, text).draft) throw new Error("DRAFT: the edit does not parse for this file kind");
    }
    async agentEdit(path: string, base: Frontiers, edit: { splices?: C.FrontierIds extends never ? never : Array<{ pos: number; del: number; insert: string }>; newText?: string }, mode: "direct" | "propose"): Promise<Frontiers> {
      if (this.role < 3) throw new Error("READ capability cannot edit");
      // C42 (UNIFIED-SPEC 5.x convention scope): a note share has no .agents/: proposals and handoffs need a folder share
      if (this.rec.kind === "note" && (mode === "propose" || (path !== this.rec.rootPath && /(^|\/)\.agents(\/|$)/.test(path))))
        throw new Error("AGENT_MODE: proposals and handoffs need a folder share (a note share has no .agents/)");
      await this.firstSync;
      const id = this.docIdFor(path, true);
      await this.docs.ensure(id);
      if (this.ownAgentFlag()) await this.governAgentWrite(id);
      this.g0(id);
      const doc = this.docs.get(id);
      // fast path: a direct edit at head on a doc no editor holds needs no fork (forkAt is linear in history, about
      // 1 ms at 3,000 changes): the edit runs on the doc under the agent peer, and the peer goes back after the commit
      if (mode === "direct" && !this.bound.has(hex(id)) && (!base.length || sameFr(fromFrontiers(base), doc.frontiers()))) {
        const own = this.docs.peer, peer = await this.agentPeer(doc, doc);
        doc.commit(); doc.setPeerId(peer);
        try {
          this.applyAgentEdit(doc, path, edit);
          doc.commit({ message: JSON.stringify({ kind: "agent", mode }) });
        } finally { doc.setPeerId(own); }
        return this.docs.frontiers(id);
      }
      // the fork and every handle taken from it are freed after (doc/scratch.ts; LOAD-01)
      const bag = new ScratchBag();
      let update: Uint8Array;
      try {
        const fork = bag.adopt(base.length ? doc.forkAt(fromFrontiers(base)) : forkHead(doc));
        const peer = await this.agentPeer(fork, doc);
        update = bag.run(() => {
          fork.setPeerId(peer);
          this.applyAgentEdit(fork, path, edit);
          fork.commit({ message: JSON.stringify({ kind: "agent", mode }) });
          return fork.export({ mode: "update", from: doc.oplogVersion() });
        });
      } finally { bag.free(); }
      // 2.7: proposal body pid 16 || u8(1) || canon_fr(base) || loro_update, sent as kind = 2 (B13)
      if (mode === "propose") { const blob = cat(rnd(o, 16), Uint8Array.of(1), W.encodeCanonVV(base.map((f) => [f.peer, f.counter] as [bigint, number])), update); this.keepProposal(id, blob); await this.room.submit(C.opPlain(id, 2, blob)); return this.docs.frontiers(id); }
      this.importOwn(id, update);
      return this.docs.frontiers(id);
    }
    /** Agent replica peer (2.5.1, AINV-05): tag32(cap_id) || H31("obmp-agent-v1" || cap_id || replica_id16), one per
     *  (cap, replica); replica_id lives in StorePort. Fork rule: a write on a fork at `base` uses peer p only when
     *  vv(base)[p] == vv(head)[p], else a secondary bound peer whose counter is still current at head. */
    replicaId: Uint8Array | null = null;
    secondary: bigint[] = [];
    /** a peer bound to this cap to write with on `fork` (fork rule above): agents use the replica peer, humans the
     *  device peer, else a secondary bound peer */
    humanSecondary: bigint[] = [];
    async forkPeer(fork: LoroDoc, head: LoroDoc): Promise<bigint> {
      if (this.ownAgentFlag()) return this.agentPeer(fork, head);
      const vb = vvOf(fork), vh = vvOf(head);
      const current = (p: bigint) => (vb.get(String(p)) ?? 0) === (vh.get(String(p)) ?? 0);
      if (current(this.docs.peer)) return this.docs.peer;
      const reuse = this.humanSecondary.find(current); if (reuse !== undefined) return reuse;
      const p = C.boundPeer(this.rec.capId, new DataView(rnd(o, 4).buffer).getUint32(0));
      this.humanSecondary.push(p); return p;
    }
    async agentPeer(fork: LoroDoc, head: LoroDoc): Promise<bigint> {
      if (x.mutant?.perEditRandomAgentPeer) return C.boundPeer(this.rec.capId, new DataView(rnd(o, 4).buffer).getUint32(0));   // null arm: one peer per edit
      if (!this.replicaId) {
        let r = await o.store.get("replica", this.roomIdB64u).catch(() => null);
        if (!r || r.length !== 16) { r = rnd(o, 16); await o.store.put("replica", this.roomIdB64u, r).catch(() => undefined); }
        this.replicaId = r;
      }
      const vb = vvOf(fork), vh = vvOf(head);
      const current = (p: bigint) => (vb.get(String(p)) ?? 0) === (vh.get(String(p)) ?? 0);
      const main = C.agentReplicaPeer(this.rec.capId, this.replicaId);
      if (current(main)) return main;
      const reuse = this.secondary.find(current); if (reuse !== undefined) return reuse;
      const p = C.boundPeer(this.rec.capId, new DataView(rnd(o, 4).buffer).getUint32(0));
      this.secondary.push(p); return p;
    }
    async read(path: string, at?: Frontiers) { return this.readAt(path, at); }
    policy(): PolicyView { return this.policyView(); }
    proposals(path: string): ProposalInfo[] { return this.proposalList(path); }
    claim(c: { agent: string; session: string; principal: string; path: string; resultHash: Uint8Array }): void {
      const roster = this.docs.index().getMap("roster");
      roster.set(`agent:${c.agent}:${c.session}`, JSON.stringify({ kind: "agent", name: c.agent, principal: c.principal, device: o.deviceName, cap_id: b64u(this.rec.capId), path: c.path, result: hex(c.resultHash) }));
      this.docs.index().commit();
    }
    fileState(path: string): FileSyncState {
      if (this.state === "detached") return "DETACHED";
      try { const id = this.docIdFor(path, false); if (this.disk && this.diskStarted) return this.disk.state(id); return this.docs.has(id) ? "CLEAN" : "BEHIND"; } catch { return "BEHIND"; }
    }
    safetyFingerprint(): string { return this.room.safetyFingerprint(); }
    safetySeq(): string { return this.room.head.seq.toString(); }
    files(): string[] {
      if (this.rec.kind === "note") return [basename(this.rec.rootPath)];
      return this.view().files.map((f) => f.rel).filter((p) => !CANARY_RE.test(p.slice(p.lastIndexOf("/") + 1))).sort();
    }
    lastFiles = "";
    /** the view key checkFiles last compared at: a change that kept the view (a blob key) skips the sort of every path */
    private filesAt: unknown = null; private filesKey = "";
    checkFiles() { const vw = this.rec.kind === "note" ? null : this.view(); if (vw && vw === this.filesAt && vw.key === this.filesKey) return; this.filesAt = vw; this.filesKey = vw?.key ?? ""; const f = JSON.stringify(this.files()); if (f !== this.lastFiles) { this.lastFiles = f; void o.store.put("docids", this.roomIdB64u, enc(this.allDocIds())).catch(() => undefined); this.emitStatus(); } }
    allDocIds(): Uint8Array[] { return this.docs.ids(); }
    emitStatus() { emit({ type: "status", roomIdB64u: this.roomIdB64u, state: this.state, epoch: this.room.curEpoch, headSeq: Number(this.room.head.seq) }); }
  }

  async function open(rec: ShareRec, isNew: boolean): Promise<Share> {
    const d = await dev();
    const roomB = b64u(rec.roomId);
    // 5.5: ctr per (device, room) in StorePort, best effort (never data.json, FM-09)
    const ctrB = o.platform === "web" ? null : await o.store.get("nonce", roomB).catch(() => null);
    const ctr = ctrB ? Number(new DataView(ctrB.buffer, ctrB.byteOffset).getUint32(0)) : 0;
    const hedger = new C.Hedger(C.nonceKey(d.nonceSecret, rec.roomId), o.random, ctr, o.platform === "web" ? undefined : (c) => { o.store.put("nonce", roomB, u32(c)).catch(() => undefined); });
    // PB (2.5.1): the device peer is tag32(cap_id) || random31; a stored peer of another form is replaced
    const peerB = await o.store.get("peer", roomB).catch(() => null);
    let peer = peerB && peerB.length === 8 ? new DataView(peerB.buffer, peerB.byteOffset).getBigUint64(0) : -1n;
    if (peer < 0n || !C.peerBoundTo(peer, rec.capId)) {
      let low = new DataView(rnd(o, 4).buffer).getUint32(0);
      if (low === 0) low = new DataView(C.sha256(cat(rec.capId, d.seed)).buffer).getUint32(0);
      peer = C.boundPeer(rec.capId, low); await o.store.put("peer", roomB, u64(peer)).catch(() => undefined);
    }
    const s = new Share(rec, hedger, peer);
    await s.room.load();
    if (o.disk) s.deviceTag = await key(`device-tag:${roomB}`, 16);
    if (!isNew) {
      const idsB = await o.store.get("docids", roomB).catch(() => null);
      // the note doc always loads: a doc list written before the note doc existed must not leave it behind
      const ids = [INDEX_DOC_ID, POLICY_DOC_ID, ...(idsB ? dec<Uint8Array[]>(idsB) : []), ...(rec.noteDocId ? [rec.noteDocId] : [])].filter((x, i, a) => a.findIndex((y) => eq(x, y)) === i);
      await s.loadDocs(ids);
      await s.loadProposals(); await s.loadMinted(); await s.loadLedger();
      // our ops still in the outbox may be newer than the last docs snapshot (a crash inside the persist debounce)
      for (const p of s.room.outbox) if (p.ftype === W.FT.OP_DELTA && p.plain.length > 17 && p.plain[16] === 1) { try { s.docs.importRemote(p.plain.subarray(0, 16).slice(), p.plain.subarray(17), true); } catch { /* a stale entry the doc already holds */ } }
      await s.disk?.loadShadows(ids).catch(() => undefined);
      s.armDiskFallback();
    }
    handles.set(roomB, s);
    if (C.csprngFault(o.random)) emit({ type: "alert", alert: { code: "ERR_CSPRNG_FAULT", roomIdB64u: roomB, detail: "random source returned repeated or zero bytes; hedged nonces stay unique (5.5)" } });
    return s;
  }

  x.docStats = () => {
    const r = { hot: 0, cold: 0, maxHot: 0, hydrations: 0, evictions: 0, heldBytes: 0 };
    for (const s of handles.values()) { const d = s.docs; r.hot += d.hotCount(); r.cold += d.cold.size; r.maxHot = Math.max(r.maxHot, d.stats.maxHot); r.hydrations += d.stats.hydrations; r.evictions += d.stats.evictions; r.heldBytes += d.heldBytes(); }
    return r;
  };
  const ready: Promise<void> = x.ready = (async () => {
    let list: string[] = [];
    try { const b = await o.keys.get("shares"); if (b) list = dec<string[]>(b); } catch { list = []; }
    for (const r of list) {
      try { const b = await o.keys.get(`share:${r}`); if (b && !handles.has(r)) await open(dec<ShareRec>(b), false); }
      catch (e) { emit({ type: "alert", alert: { code: "RESTORE_FAILED", roomIdB64u: r, detail: String((e as Error)?.message ?? e) } }); }
    }
  })();
  const engine: Engine = {
    async createShare(rootPath, kind) {
      await ready;
      refuseOverlap(rootPath);
      const d = await dev();
      const kRoot = rnd(o, 32); const roomId = C.roomIdFromRoot(kRoot); const adminPub = C.edPub(d.seed);
      const capId = rnd(o, 16);
      const self = C.signCert(d.seed, { roomId, capId, subjectPub: adminPub, subjectKxPub: C.xPub(d.kxPriv), role: 4, minEpoch: 0, expiresAt: 0n, flags: 0, issuerPub: adminPub });
      const res = await o.transport.http({ method: "POST", url: `${o.relayUrl.replace(/^ws/, "http")}/v1/rooms`, headers: { "content-type": "application/octet-stream" }, body: C.roomCreateBody(d.seed, roomId) });
      if (res.status !== 200 && res.status !== 201) throw new Error(`room create failed: ${res.status}`);
      const rec: ShareRec = { roomId, adminPub, role: 4, capId, chain: [self], seed: d.seed, kxPriv: d.kxPriv, keyring: [[0, C.epoch0Key(kRoot, roomId)]], rootPath, kind, kRoot, noteDocId: kind === "note" ? rnd(o, 16) : undefined };
      await saveRec(rec);
      const s = await open(rec, true);
      const meta = s.docs.index().getMap("meta");
      meta.set("K_dedup", rnd(o, 32)); meta.set("share_kind", kind); meta.set("created_by", b64u(capId));
      if (kind === "note") { const n = s.docs.tree().createNode(); n.data.set("name", basename(rootPath)); n.data.set("kind", "file"); n.data.set("doc_id", b64u(rec.noteDocId!)); }
      s.docs.index().commit();
      if (s.disk) await s.startDisk();
      s.room.connect();
      return s;
    },
    async mountShare(invite, rootPath, mo) {
      await ready;
      const d = await dev();
      const inv = C.parseInvite(invite);
      const f = inv.body;
      const leaf = W.decodeCapCert(f.certs[0]);
      const roomId = leaf.roomId;
      refuseExpired(f, o.clock.now());
      C.verifyChain(f.certs, { roomId, adminPub: f.adminPub, entryTsMs: BigInt(o.clock.now()) });
      // the outer role byte is not covered by any signature: the leaf cert's role is the role (design-gate plain 8)
      if (f.role !== leaf.role) throw new Error("link role does not match its cert");
      const existing = handles.get(b64u(roomId)); if (existing) return existing;
      refuseOverlap(rootPath);   // before the claim: a refused mount leaves a single-use link unspent
      let epoch = f.epoch, kEpoch = f.kEpoch, linkSeed = f.linkSeed;
      if (inv.kind === "link" && unopened(f)) ({ epoch, kEpoch, linkSeed } = await claimBox(o.transport, o.relayUrl, f, mo?.claimNonce ?? rnd(o, 16)));
      let seed = d.seed, kxPriv = d.kxPriv;
      if (inv.kind === "link") { const lk = C.linkKeys(linkSeed!); seed = lk.signSeed; kxPriv = lk.kxPriv; if (!eq(lk.pub, leaf.subjectPub)) throw new Error("link seed does not match its cert"); }
      else if (!eq(C.edPub(d.seed), leaf.subjectPub)) throw new Error("invite was issued to another device key");
      const rec: ShareRec = { roomId, adminPub: f.adminPub, role: f.role as Role, capId: leaf.capId, chain: f.certs, seed, kxPriv, keyring: [[epoch, kEpoch]], rootPath, kind: "folder", joined: false };
      await saveRec(rec);
      const s = await open(rec, true);
      s.armDiskFallback();
      s.room.connect();
      return s;
    },
    shares() { return [...handles.values()]; },
    async suspend(o?: { drainMs?: number }) { await ready; for (const s of handles.values()) { s.leave(false); await s.persistDocs().catch(() => undefined); await s.room.suspend(o); } },
    // Web Guest hidden, pagehide or beforeunload: every share sends its leave now, with no await before the sends; the
    // socket stays (a hidden tab keeps syncing) and resume() announces the caret again
    leave() { for (const s of handles.values()) s.leave(false); },
    async resume() { await ready; for (const s of handles.values()) { await s.room.resume(); s.reannounce(); } },
    async setSyncScope(s) { syncScope = s; for (const h of handles.values()) h.applyDual(); },
    setName(name, initials) { o.deviceName = name; o.initials = initials; },
    async dispose() { for (const s of handles.values()) { s.disk?.stop(); s.leave(true); for (const t of [s.reconcileT, s.fallbackT, s.persistT, s.expiryT, s.presSweepT, s.presResolveT, s.renewT]) if (t) o.clock.clearTimeout(t); await s.persistDocs().catch(() => undefined); await s.room.stop(); s.docs.free(); } handles.clear(); },
    on(ev, cb) { listeners[ev].add(cb); return () => listeners[ev].delete(cb); },
  };

  return engine;
}
export { toFrontiers };
