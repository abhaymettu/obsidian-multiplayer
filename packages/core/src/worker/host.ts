// Worker side of the engine (SPEC 4.3): runs createEngine inside the Worker, so every LoroDoc lives here and the UI
// thread never holds one. Ports the Worker has natively (WebSocket, IndexedDB, crypto) may be passed in `local`;
// every other port is proxied to the UI thread over the RPC.
import "./wasm-probe.js";
import type {
  BoundDoc, ClockPort, DiskPort, EditorPort, Engine, EngineEvent, KeyPort, PolicyView, ProposalInfo, RandomPort, ShareHandle, Socket, StorePort, TextDelta, TransportPort,
} from "../ports.js";
import { createEngine, type EngineInternals } from "../engine.js";
import { diffAlgo1 } from "../disk/algo1.js";
import { wasmMemoryBytes } from "./wasm-probe.js";
import { Rpc, type Endpoint } from "./rpc.js";

export interface WorkerLocal { transport?: TransportPort; store?: StorePort; keys?: KeyPort; random?: RandomPort; clock?: ClockPort; /** test probes run inside the Worker (PB K-case) */ internals?: Pick<EngineInternals, "onScratch"> }
export interface WorkerInit {
  platform: "desktop" | "mobile" | "web" | "node"; relayUrl: string; deviceName: string; agent?: string; initials?: string;
  disk: null | { caseInsensitive: boolean; illegal: string; illegalFlags: string };
  /** recycle threshold in bytes of Loro WASM memory (4.3 item 4) */
  recycleBytes: number;
  /** test override of the hydration cap */
  hydrationCap?: number;
  /** a catch-up batch hung or trapped in an earlier Worker: import one by one so the watchdog can name the op */
  noBatch?: boolean;
}
export interface ShareSnap {
  roomIdB64u: string; role: ShareHandle["role"]; state: ShareHandle["state"]; files: string[]; fingerprint: string; rootPath: string; kind: "note" | "folder";
  states: Record<string, string>;
  /** agent drive: policy view and open proposals by path (sync reads on the UI side) */
  policy?: PolicyView; proposals?: Record<string, ProposalInfo[]>;
  /** this device's leaf cert expiry (unix s, 0: none) */
  ownCertExpiry?: number;
}
/** Local commits between memory reads (4.3 item 4, E4). */
export const RECYCLE_CHECK_COMMITS = 1000;

/** Apply CM6 changes given in pre-change offsets to a string. */
export function applyTD(s: string, cs: TextDelta[]): string {
  let out = s, shift = 0;
  for (const c of [...cs].sort((a, b) => a.from - b.from)) { out = out.slice(0, c.from + shift) + c.insert + out.slice(c.to + shift); shift += c.insert.length - (c.to - c.from); }
  return out;
}
/** Splices from a to b as CM6 changes in a's offsets. */
export const diffTD = (a: string, b: string): TextDelta[] => diffAlgo1(a, b).map((s) => ({ from: s.pos, to: s.pos + s.del, insert: s.insert }));

/**
 * Three-way rebase for a rebind after a Worker fault: `base` is the last text the old Worker confirmed (its ops were in
 * StorePort), `ed` the editor's text now, `doc` the doc after the new Worker caught up. Returns the editor's own changes
 * since `base` as TextDeltas on `doc`. A change the doc already has (same splice at the same base offset: an op that
 * reached the outbox before the fault) is skipped, so nothing doubles; one that overlaps a doc change keeps both sides
 * (its insert goes after the doc's replacement, its delete is dropped).
 */
export function rebase3(base: string, ed: string, doc: string): TextDelta[] {
  if (ed === base) return [];
  const asc = (x: ReturnType<typeof diffAlgo1>) => [...x].sort((a, b) => a.pos - b.pos);
  const he = asc(diffAlgo1(base, ed)), hd = asc(diffAlgo1(base, doc));
  const out: TextDelta[] = [];
  for (const e of he) {
    if (hd.some((d) => d.pos === e.pos && d.del === e.del && d.insert === e.insert)) continue;
    let shift = 0, anchor = -1;
    for (const d of hd) {
      if (d.pos + d.del <= e.pos && !(d.del > 0 && e.del === 0 && d.pos === e.pos)) { shift += d.insert.length - d.del; continue; }
      if (d.pos < e.pos + e.del || (d.pos <= e.pos && d.pos + d.del > e.pos)) { anchor = d.pos + shift + d.insert.length; break; }
      break;
    }
    const from = anchor >= 0 ? anchor : e.pos + shift;
    const prev = out[out.length - 1];
    const f = prev && from < prev.to ? prev.to : from;
    out.push({ from: f, to: anchor >= 0 ? f : Math.max(f, from + e.del), insert: e.insert });
  }
  return out;
}
/** Map an offset of `a` through the changes a -> b; assoc < 0 keeps it before an insert at the same offset. */
export function mapPos(p: number, cs: TextDelta[], assoc: number): number {
  let d = 0;
  for (const c of [...cs].sort((x, y) => x.from - y.from)) {
    if (c.from > p) break;
    if (c.from === p && c.to === p) { if (assoc < 0) break; d += c.insert.length; continue; }
    if (c.to > p) return c.from + d + (assoc > 0 ? c.insert.length : 0);
    d += c.insert.length - (c.to - c.from);
  }
  return p + d;
}

export function serveEngine(ep: Endpoint, local: WorkerLocal = {}): void {
  let now = 0;
  const timers = new Map<number, () => void>(); let tseq = 0;
  const rpc: Rpc = new Rpc(ep, handlers(), { onStamp: (n) => { now = Math.max(now, n); } });
  const clock: ClockPort = local.clock ?? {
    now: () => now,
    setTimeout: (f, ms) => { const id = ++tseq; timers.set(id, f); rpc.emit("clk.set", id, ms); return id; },
    clearTimeout: (h) => { if (timers.delete(h as number)) rpc.emit("clk.clear", h); },
  };
  const keys: KeyPort = local.keys ?? { get: (n) => rpc.call("keys.get", n), set: (n, v) => rpc.call("keys.set", n, v) };
  const store: StorePort = local.store ?? {
    get: (s, k) => rpc.call("store.get", s, k), put: (s, k, v) => rpc.call("store.put", s, k, v), del: (s, k) => rpc.call("store.del", s, k), reopen: () => rpc.call("store.reopen"),
  };
  const random: RandomPort = local.random ?? { fill: (b) => { globalThis.crypto.getRandomValues(b); } };
  const socks = new Map<number, { msg: Array<(f: Uint8Array) => void>; close: Array<(c: number) => void>; open: boolean; early: Uint8Array[] }>();
  const transport: TransportPort = local.transport ?? {
    async open(url) {
      const sid = await rpc.call<number>("net.open", url);
      const st = socks.get(sid) ?? { msg: [], close: [], open: true, early: [] }; socks.set(sid, st);
      const s: Socket = {
        get open() { return st.open; },
        send: (f) => rpc.emit("sock.send", sid, f),
        close: (c) => { rpc.emit("sock.close", sid, c); },
        onMessage: (cb) => { st.msg.push(cb); while (st.early.length) cb(st.early.shift()!); },
        onClose: (cb) => { st.close.push(cb); },
      };
      return s;
    },
    http: (req) => rpc.call("net.http", req),
  };
  const watches = new Map<number, Parameters<DiskPort["watch"]>[0]>(); let wseq = 0;
  let engine: Engine | null = null;
  const x: EngineInternals = {};
  let cfg: WorkerInit | null = null;
  const handles = new Map<string, ShareHandle>();
  let lastSnap = "";
  let commits = 0;

  const snap = (s: ShareHandle): ShareSnap => {
    const r = (s as unknown as { rec: { rootPath: string; kind: "note" | "folder" } }).rec;
    const files = s.files();
    const states: Record<string, string> = {};
    for (const f of files) { const full = r.kind === "note" ? r.rootPath : `${r.rootPath}/${f}`; states[full] = s.fileState(full); }
    let policy: PolicyView | undefined; try { policy = s.policy(); } catch { policy = undefined; }
    const proposals: Record<string, ProposalInfo[]> = {};
    // U3: adopted proposals live in the doc's map, so an empty propStore (Plan 2 joiner, restarted Worker) says nothing
    const has = (s as unknown as { hasProposals?: (p: string) => boolean }).hasProposals;
    for (const f of files) { const full = r.kind === "note" ? r.rootPath : `${r.rootPath}/${f}`; try { if (has ? !has.call(s, full) : false) continue; const v = s.proposals(full); if (v.length) proposals[full] = v; } catch { /* no doc */ } }
    let ownCertExpiry: number | undefined; try { ownCertExpiry = s.ownCertExpiry?.(); } catch { ownCertExpiry = undefined; }
    return { roomIdB64u: s.roomIdB64u, role: s.role, state: s.state, files, fingerprint: s.safetyFingerprint(), rootPath: r.rootPath, kind: r.kind, states, policy, proposals, ownCertExpiry };
  };
  const snaps = () => { for (const s of engine?.shares() ?? []) handles.set(s.roomIdB64u, s); return [...handles.values()].map(snap); };
  const pushSnaps = () => { const v = snaps(); const j = JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? `${x}n` : x)); if (j !== lastSnap) { lastSnap = j; rpc.emit("snap", v); } };
  const poll = () => { pushSnaps(); clock.setTimeout(poll, 250); };
  let memMax = 0;
  const checkMemory = () => { const b = wasmMemoryBytes(); if (b !== null) memMax = Math.max(memMax, b); if (cfg && b !== null && b > cfg.recycleBytes) rpc.emit("recycle", b); };

  // ---------- bound editors (4.3 item 2: the UI thread keeps the CM6 view, the Worker keeps the doc) ----------
  interface Bind { inner: BoundDoc; ed: EdProxy; room: string }
  const binds = new Map<number, Bind>();
  const pendingBinds = new Map<number, Array<() => void>>();
  class EdProxy implements EditorPort {
    docId = new Uint8Array(16);
    model: string;            // the text the engine believes the editor holds
    rv = 0;                   // remote batches sent
    lseen = 0;                // local batches applied
    textAt = new Map<number, string>();
    view = ""; viewBase = -1; // the UI thread's text after its last local edit, valid while it has applied batch viewBase
    silent = false;           // during a rebase rebind: the engine's initial sync only moves the model
    readonly bid: number;
    constructor(bid: number, text: string) { this.bid = bid; this.model = text; this.textAt.set(0, text); }
    applyRemote(changes: TextDelta[], scrollAnchor: boolean) {
      if (this.silent) { this.model = applyTD(this.model, changes); return; }
      this.model = applyTD(this.model, changes); this.rv++; this.textAt.set(this.rv, this.model);
      rpc.emit("b.remote", this.bid, this.rv, changes, scrollAnchor, this.lseen, false);
    }
    text() { return this.model; }
  }

  function handlers() {
    return {
      async init(c: WorkerInit) {
        cfg = c;
        const disk: DiskPort | undefined = c.disk ? {
          list: (p) => rpc.call("disk.list", p), read: (p) => rpc.call("disk.read", p), process: (p, h, n) => rpc.call("disk.process", p, h, n),
          rename: (a, b) => rpc.call("disk.rename", a, b), trash: (p) => rpc.call("disk.trash", p),
          watch: (cb) => { const id = ++wseq; watches.set(id, cb); rpc.emit("disk.watch", id); return () => { watches.delete(id); rpc.emit("disk.unwatch", id); }; },
          caseInsensitive: c.disk.caseInsensitive, illegalChars: new RegExp(c.disk.illegal, c.disk.illegalFlags),
        } : undefined;
        x.onImport = (phase, room, oh, cap) => { rpc.emit(phase === 0 ? "imp" : "impEnd", room, oh, cap); if (phase === 1) checkMemory(); };
        x.onTrap = (room, oh, cap) => rpc.emit("trap", room, oh, cap);
        x.onEvict = () => checkMemory();
        if (c.noBatch) x.noBatch = true;
        if (local.internals?.onScratch) x.onScratch = local.internals.onScratch;
        if (c.hydrationCap !== undefined) x.hydrationCap = c.hydrationCap === -1 ? Infinity : c.hydrationCap;
        engine = createEngine({ disk, transport, keys, store, clock, random, platform: c.platform, relayUrl: c.relayUrl, deviceName: c.deviceName, agent: c.agent, initials: c.initials }, x);
        for (const ev of ["status", "presence", "alert", "policy", "op"] as const) engine.on(ev, (e: EngineEvent) => { if (e.type === "status" || e.type === "policy") pushSnaps(); rpc.emit("ev", e); });
        await x.ready;
        clock.setTimeout(poll, 250);
        return snaps();
      },
      "clk.fire": (id: number) => { const f = timers.get(id); timers.delete(id); f?.(); },
      "sock.msg": (sid: number, f: Uint8Array) => { const st = socks.get(sid) ?? (socks.set(sid, { msg: [], close: [], open: true, early: [] }), socks.get(sid)!); if (!st.msg.length) st.early.push(f); else for (const cb of st.msg) cb(f); },
      "sock.closed": (sid: number, code: number) => { const st = socks.get(sid); if (!st) return; st.open = false; socks.delete(sid); for (const cb of st.close) cb(code); },
      "disk.ev": (id: number, ev: Parameters<Parameters<DiskPort["watch"]>[0]>[0]) => { watches.get(id)?.(ev); },
      async createShare(root: string, kind: "note" | "folder") { const s = await engine!.createShare(root, kind); handles.set(s.roomIdB64u, s); return snap(s); },
      async mountShare(inv: string, root: string) { const s = await engine!.mountShare(inv, root); handles.set(s.roomIdB64u, s); return snap(s); },
      snaps: () => snaps(),
      suspend: () => engine!.suspend(), resume: () => engine!.resume(), dispose: async () => { await engine?.dispose(); },
      /** persist every doc before a recycle (4.3 item 4) */
      persist: async () => { for (const s of handles.values()) await (s as unknown as { persistDocs(): Promise<void> }).persistDocs().catch(() => undefined); },
      async call(room: string, m: string, args: unknown[]) {
        const s = handles.get(room); if (!s) throw new Error(`no share ${room}`);
        const allowed = ["makeLink", "invite", "revoke", "rotate", "rejoin", "agentEdit", "read", "claim",
          "makeAgentKey", "revokeMany", "setPolicy", "restore", "awaitAck", "presence", "acceptProposal", "rejectProposal", "rollbackCap",
          "listVersions", "awaitDurable", "authorship", "quarantined", "diverged"];
        if (!allowed.includes(m)) throw new Error(`not callable: ${m}`);
        const v = await (s as unknown as Record<string, (...a: unknown[]) => unknown>)[m]!(...args);
        pushSnaps();
        return v;
      },
      /** `base` set: a rebind after a Worker fault or recycle; wait for catch-up, then rebase the editor's own
       *  changes since `base` onto the doc (rebase3). Local batches that arrive meanwhile queue behind the bind. */
      async bind(room: string, path: string, bid: number, text: string, base?: string) {
        const s = handles.get(room); if (!s) throw new Error(`no share ${room}`);
        const queue: Array<() => void> = []; pendingBinds.set(bid, queue);
        try {
          const ed = new EdProxy(bid, text);
          if (base === undefined) {
            const inner = await s.bind(path, ed);
            binds.set(bid, { inner, ed, room });
          } else {
            // R9: the first catch-up, or the relay out of reach before it: offline, the rebind goes ahead on the stored
            // state and the editor's edits commit (and persist) instead of queueing until a relay answers
            const sh = s as unknown as { rebindReady?: Promise<void>; bootSync?: Promise<void> };
            await (sh.rebindReady ?? sh.bootSync);
            ed.silent = true;
            const inner = await s.bind(path, ed);
            const doc = ed.model, tr = rebase3(base, text, doc);
            if (tr.length) { inner.local(tr); ed.model = applyTD(doc, tr); }
            ed.silent = false; ed.textAt.clear(); ed.textAt.set(0, text);
            binds.set(bid, { inner, ed, room });
            if (ed.model !== text) { ed.rv = 1; ed.textAt.set(1, ed.model); rpc.emit("b.remote", bid, 1, diffTD(text, ed.model), false, 0, true); }
          }
          return Array.from(ed.docId);
        } finally {
          pendingBinds.delete(bid);
          for (const f of queue) f();
        }
      },
      "b.local": function local(bid: number, tr: TextDelta[], applied: number, n: number) {
        const q = pendingBinds.get(bid); if (q) { q.push(() => local(bid, tr, applied, n)); return; }
        const b = binds.get(bid); if (!b) return;
        const ed = b.ed; ed.lseen = n;
        for (const k of ed.textAt.keys()) if (k < applied) ed.textAt.delete(k);
        if (applied === ed.rv) {
          // the UI thread had every batch: its offsets are ours
          b.inner.local(tr); ed.model = applyTD(ed.model, tr); ed.view = ed.model; ed.viewBase = applied;
        } else {
          // a remote batch crossed this edit: the UI thread dropped it (or has not seen it). Re-base the edit from
          // the UI's text onto ours, then send one corrective batch computed from the UI's exact text.
          if (ed.viewBase !== applied) { ed.view = ed.textAt.get(applied) ?? ed.model; ed.viewBase = applied; }
          const pre = ed.view, post = applyTD(pre, tr); ed.view = post;
          const toModel = diffTD(pre, ed.model);
          const tr2 = tr.map((c) => { const from = mapPos(c.from, toModel, -1); return { from, to: Math.max(from, mapPos(c.to, toModel, -1)), insert: c.insert }; });
          b.inner.local(tr2); ed.model = applyTD(ed.model, tr2);
          ed.rv++; ed.textAt.set(ed.rv, ed.model);
          rpc.emit("b.remote", bid, ed.rv, diffTD(post, ed.model), false, ed.lseen, true);
        }
        if (++commits % RECYCLE_CHECK_COMMITS === 0) checkMemory();
        rpc.emit("b.can", bid, canOf(b));
        // local ack once the batch's ops are in StorePort: the UI's rebase base for a later rebind
        const room = (handles.get(b.room) as unknown as { room?: { settled(): Promise<void> } } | undefined)?.room;
        void (async () => { await Promise.resolve(); await Promise.resolve(); await room?.settled(); rpc.emit("b.lack", bid, n); })();
      },
      "b.ack": (bid: number, k: number) => { const b = binds.get(bid); if (b) for (const key of b.ed.textAt.keys()) if (key < k) b.ed.textAt.delete(key); },
      "b.undo": (bid: number) => { const b = binds.get(bid); if (!b) return false; const r = b.inner.undo(); rpc.emit("b.can", bid, canOf(b)); return r; },
      "b.redo": (bid: number) => { const b = binds.get(bid); if (!b) return false; const r = b.inner.redo(); rpc.emit("b.can", bid, canOf(b)); return r; },
      "b.presence": (bid: number, p: Parameters<BoundDoc["presence"]>[0]) => { binds.get(bid)?.inner.presence(p); },
      "b.unbind": (bid: number) => { const b = binds.get(bid); binds.delete(bid); b?.inner.unbind(); },
      memory: () => wasmMemoryBytes(),
      /** WASM bytes now and the most seen at any check point (import, eviction, 1,000 commits), and doc counts */
      stats: () => { checkMemory(); return { mem: wasmMemoryBytes(), memMax, docs: x.docStats?.() ?? null }; },
    };
  }
  const canOf = (b: Bind): [boolean, boolean] => {
    const u = (b.inner as unknown as { undoManager?: { canUndo(): boolean; canRedo(): boolean } }).undoManager;
    return u ? [u.canUndo(), u.canRedo()] : [true, true];
  };
}
