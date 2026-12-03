// UI-thread side of the engine Worker (SPEC 4.3): an Engine with the 4.1 shape whose docs live in a Worker.
// 1. The Worker starts on the first createShare/mountShare (or resume() with persisted shares), never at load.
// 2. Every port the Worker lacks is served here: disk, editor, keys, store, transport, clock.
// 5. Decode watchdog: each remote import is announced by the Worker; one that has not finished after 300 ms gets the
//    Worker killed and respawned, and the respawned Worker imports it again. A second expiry on the same op (or a
//    trap) quarantines its op hash in StorePort before the respawn (the new Worker loads the quarantine and never
//    re-applies it) and fires an alert with its cap_id.
// 4. Recycle: when the Worker reports Loro memory over the threshold it persists, is terminated and starts fresh,
//    rehydrating only what the bound editors need.
import type {
  AgentKey, AgentMode, BoundDoc, DocId, EditorPort, Engine, EngineEvent, EngineOptions, FileSyncState, Frontiers, Invite, PolicyChange, PolicyView,
  AuthorRun, DurablePoint, PresenceIn, ProposalInfo, QuarantineInfo, Role, RollbackResult, ShareHandle, Socket, TextDelta, VersionInfo,
} from "../ports.js";
import { Rpc, type WorkerHandle } from "./rpc.js";
import type { ShareSnap, WorkerInit } from "./host.js";
import { cat, unhex, utf8 } from "../util/bytes.js";

export const DECODE_WATCHDOG_MS = 300;
export const RECYCLE_BYTES = { mobile: 24 * 1024 * 1024, desktop: 512 * 1024 * 1024 } as const;

/** `impMaxMs`: the longest watched remote import in this Worker generation, timed inside the Worker; `warmMs`: the
 *  init warm-up that compiles Loro's import paths before any watched import (SPEC 4.3 item 5) */
export interface WorkerStats { mem: number | null; memMax: number; impMaxMs: number; warmMs: number; docs: { hot: number; cold: number; maxHot: number; hydrations: number; evictions: number; heldBytes: number } | null }
export interface WorkerEngineOptions extends EngineOptions {
  /** start a Worker running serveEngine (worker_threads in Node, `new Worker(blobUrl)` in the plugin) */
  spawn: () => WorkerHandle;
  watchdogMs?: number;
  recycleBytes?: number;
  /** test override of the hydration cap (-1: off) */
  hydrationCap?: number;
}
export interface WorkerEngine extends Engine {
  /** Worker generations started so far (respawns + recycles + 1), for tests and the status bar */
  readonly generation: number;
  /** Loro WASM memory in the current Worker, bytes (null before start) */
  memory(): Promise<number | null>;
  /** current Worker: WASM bytes, most WASM bytes seen at a check point, doc counts (tests, status bar) */
  stats(): Promise<WorkerStats | null>;
  /** persist, terminate and restart the Worker (4.3 item 4) */
  recycle(): Promise<void>;
}

interface BindRec {
  room: string; path: string; editor: EditorPort; lsent: number; applied: number; stale: boolean; can: [boolean, boolean]; ready: Promise<void>;
  // rebase base for a rebind (host rebase3): the newest editor text the Worker held with every local batch in it
  // already in StorePort. `seq` orders the UI's text versions; `local` keeps the text after each unacked local batch.
  confirmed: string; cseq: number; seq: number; lacked: number; local: Map<number, { t: string; s: number }>; lastRemote: { t: string; s: number; lseen: number } | null;
}
const confirm = (b: BindRec, t: string, s: number) => { if (s > b.cseq) { b.confirmed = t; b.cseq = s; } };

export function createWorkerEngine(o: WorkerEngineOptions): WorkerEngine {
  const listeners = { status: new Set<(x: EngineEvent) => void>(), presence: new Set<(x: EngineEvent) => void>(), alert: new Set<(x: EngineEvent) => void>(),
    policy: new Set<(x: EngineEvent) => void>(), op: new Set<(x: EngineEvent) => void>() };
  const emit = (e: EngineEvent) => { for (const cb of listeners[e.type]) { try { cb(e); } catch { /* listener errors stay out */ } } };
  const watchdogMs = o.watchdogMs ?? DECODE_WATCHDOG_MS;
  let syncScope = o.syncScope ?? null;   // P0-5: latest Sync scope, handed to every Worker generation
  const recycleBytes = o.recycleBytes ?? (o.platform === "mobile" ? RECYCLE_BYTES.mobile : RECYCLE_BYTES.desktop);
  const snaps = new Map<string, ShareSnap>();
  const proxies = new Map<string, ShareProxy>();
  const binds = new Map<number, BindRec>(); let bseq = 0;
  let gen: Gen | null = null; let starting: Promise<Gen> | null = null; let generation = 0; let disposed = false;

  interface Gen { w: WorkerHandle; rpc: Rpc; socks: Map<number, Socket>; timers: Map<number, unknown>; unwatch: Map<number, () => void>; imp: Map<string, unknown>; dead: boolean }

  function kill(g: Gen, reason?: string) {
    if (g.dead) return; g.dead = true;
    g.rpc.close(reason); g.w.terminate();
    for (const s of g.socks.values()) { try { s.close(1001); } catch { /* already closed */ } }
    for (const t of g.timers.values()) o.clock.clearTimeout(t);
    for (const t of g.imp.values()) o.clock.clearTimeout(t);
    for (const u of g.unwatch.values()) u();
    if (gen === g) gen = null;
  }

  let noBatch = false;
  async function quarantine(room: string, opHash: string) {
    if (!/^[0-9a-f]{64}$/.test(opHash)) return;
    const cur = (await o.store.get("quarantine", room).catch(() => null)) ?? new Uint8Array(0);
    const h = unhex(opHash);
    for (let i = 0; i + 32 <= cur.length; i += 32) if (cur.subarray(i, i + 32).every((b, j) => b === h[j])) return;
    await o.store.put("quarantine", room, cat(cur, h)).catch(async () => { await o.store.reopen(); await o.store.put("quarantine", room, cat(cur, h)); });
  }
  // ops whose import outlived the watchdog once (4.3 item 5): a second expiry quarantines. An impEnd does not clear one:
  // the respawned Worker may first only queue the op on a cold doc (a quick watched step) and stall on it at hydration
  const stalled = new Map<string, string | undefined>();   // op hash -> the cap_id its first expiry named
  async function restartAfterFault(g: Gen, room: string, opHash: string, cap: string | undefined, why: string, timeout = false) {
    if (g.dead) return;
    kill(g);
    // a catch-up batch names no single op: respawn with batching off; the one-by-one replay finds and quarantines it
    if (opHash === "batch") { noBatch = true; if (!disposed) await start().then(() => gen?.rpc.call("resume")).catch(() => undefined); return; }
    // a first expiry is a retry: a Worker starved of CPU looks the same as a stuck decode from here, and a quarantine
    // is permanent. The respawned Worker imports the op again; a decode that is really stuck expires a second time.
    if (timeout && !stalled.has(opHash)) { stalled.set(opHash, cap); if (!disposed) await start().then(() => gen?.rpc.call("resume")).catch(() => undefined); return; }
    cap ??= stalled.get(opHash); stalled.delete(opHash);   // a cold doc's deferred import names no cap_id
    await quarantine(room, opHash);
    emit({ type: "alert", alert: { code: "ERR_DECODE_QUARANTINED", roomIdB64u: room, capIdB64u: cap, detail: `${why}; op ${opHash.slice(0, 16)} quarantined, engine worker respawned` } });
    if (!disposed) await start().then(() => gen?.rpc.call("resume")).catch(() => undefined);
  }

  // P1-10: a Worker that dies on its own (payload, crash) closes its RPC with the reason, so pending calls reject;
  // the first death respawns, the second leaves the engine failed with one ENGINE_FAILED alert
  let deaths = 0; let failed: string | null = null;
  function onDeath(g: Gen, reason: string) {
    if (g.dead || disposed) return;
    kill(g, reason);
    if (++deaths > 1) {
      failed = reason;
      emit({ type: "alert", alert: { code: "ENGINE_FAILED", roomIdB64u: "", detail: reason } });
      return;
    }
    void Promise.resolve(starting).catch(() => undefined).then(() => start()).then(() => gen?.rpc.call("resume")).catch(() => undefined);
  }

  function start(): Promise<Gen> {
    if (failed) return Promise.reject(Object.assign(new Error(failed), { name: "WorkerGone" }));
    if (gen && !gen.dead) return Promise.resolve(gen);
    if (starting) return starting;
    starting = (async () => {
      const w = o.spawn();
      const g: Gen = { w, rpc: null as unknown as Rpc, socks: new Map(), timers: new Map(), unwatch: new Map(), imp: new Map(), dead: false };
      let sseq = 0;
      g.rpc = new Rpc(w, {
        "clk.set": (id: number, ms: number) => { g.timers.set(id, o.clock.setTimeout(() => { g.timers.delete(id); g.rpc.emit("clk.fire", id); }, ms)); },
        "clk.clear": (id: number) => { const t = g.timers.get(id); if (t !== undefined) { o.clock.clearTimeout(t); g.timers.delete(id); } },
        "keys.get": (n: string) => o.keys.get(n), "keys.set": (n: string, v: Uint8Array) => o.keys.set(n, v),
        "store.get": (s: string, k: string) => o.store.get(s, k), "store.put": (s: string, k: string, v: Uint8Array) => o.store.put(s, k, v),
        "store.del": (s: string, k: string) => o.store.del(s, k), "store.reopen": () => o.store.reopen(),
        "net.open": async (url: string) => {
          const s = await o.transport.open(url); const sid = ++sseq;
          if (g.dead) { s.close(1001); return sid; }
          g.socks.set(sid, s);
          s.onMessage((f) => g.rpc.emit("sock.msg", sid, f));
          s.onClose((c) => { g.socks.delete(sid); g.rpc.emit("sock.closed", sid, c); });
          return sid;
        },
        "net.http": (req: Parameters<EngineOptions["transport"]["http"]>[0]) => o.transport.http(req),
        "sock.send": (sid: number, f: Uint8Array) => { g.socks.get(sid)?.send(f); },
        "sock.close": (sid: number, c?: number) => { g.socks.get(sid)?.close(c); },
        "disk.list": (p: string) => o.disk!.list(p), "disk.read": (p: string) => o.disk!.read(p),
        "disk.process": (p: string, h: Uint8Array | null, n: Uint8Array) => o.disk!.process(p, h, n),
        "disk.rename": (a: string, b: string) => o.disk!.rename(a, b), "disk.trash": (p: string) => o.disk!.trash(p),
        "disk.exists": (p: string) => o.disk!.exists!(p),
        "disk.watch": (id: number) => { g.unwatch.set(id, o.disk!.watch((ev) => g.rpc.emit("disk.ev", id, ev))); },
        "disk.unwatch": (id: number) => { g.unwatch.get(id)?.(); g.unwatch.delete(id); },
        ev: (e: EngineEvent) => emit(e),
        snap: (v: ShareSnap[]) => { for (const s of v) snaps.set(s.roomIdB64u, s); },
        imp: (room: string, oh: string, cap: string | undefined) => {
          // On expiry, give messages already queued one turn first: a busy UI thread runs due timers before the
          // Worker's queued impEnd (Node runs timers before the poll phase), which would quarantine an honest op.
          g.imp.set(oh, o.clock.setTimeout(() => {
            g.imp.set(oh, o.clock.setTimeout(() => { if (g.imp.delete(oh)) void restartAfterFault(g, room, oh, cap, `remote import did not finish in ${watchdogMs} ms, twice`, true); }, 0));
          }, watchdogMs));
        },
        impEnd: (_room: string, oh: string) => { const t = g.imp.get(oh); if (t !== undefined) { o.clock.clearTimeout(t); g.imp.delete(oh); } },
        trap: (room: string, oh: string, cap: string | undefined) => { void restartAfterFault(g, room, oh, cap, "remote import trapped in WASM"); },
        recycle: () => { if (g === gen) void recycle(); },   // plain 10: a dying Worker's late emission never recycles its replacement
        "b.remote": (bid: number, k: number, changes: TextDelta[], anchor: boolean, lseen: number, resync: boolean) => {
          const b = binds.get(bid); if (!b) return;
          // a batch computed before the Worker saw all our local edits does not fit the editor: drop it, wait for the
          // Worker's corrective batch (it sends one when our next edit names the batch we last applied)
          if (lseen !== b.lsent) { b.stale = true; return; }
          if (b.stale && !resync) return;
          b.editor.applyRemote(changes, anchor); b.applied = k; b.stale = false;
          const t = b.editor.text(), s = ++b.seq; b.lastRemote = { t, s, lseen };
          if (lseen <= b.lacked) confirm(b, t, s);
          g.rpc.emit("b.ack", bid, k);
        },
        "b.lack": (bid: number, n: number) => {
          const b = binds.get(bid); if (!b || n > b.lsent) return;
          b.lacked = Math.max(b.lacked, n);
          const l = b.local.get(n); if (l) confirm(b, l.t, l.s);
          if (b.lastRemote && b.lastRemote.lseen <= b.lacked) confirm(b, b.lastRemote.t, b.lastRemote.s);
          for (const k of [...b.local.keys()]) if (k <= n) b.local.delete(k);
        },
        "b.can": (bid: number, can: [boolean, boolean]) => { const b = binds.get(bid); if (b) b.can = can; },
      }, { stamp: () => o.clock.now() });
      w.onError?.((reason) => onDeath(g, reason));
      const init: WorkerInit = {
        platform: o.platform, relayUrl: o.relayUrl, deviceName: o.deviceName, agent: o.agent, initials: o.initials, recycleBytes, hydrationCap: o.hydrationCap, noBatch, syncScope,
        disk: o.disk ? { caseInsensitive: o.disk.caseInsensitive, normInsensitive: o.disk.normInsensitive, illegal: o.disk.illegalChars.source, illegalFlags: o.disk.illegalChars.flags, exists: typeof o.disk.exists === "function" } : null,
      };
      const restored = await g.rpc.call<ShareSnap[]>("init", init);
      for (const s of restored) { snaps.set(s.roomIdB64u, s); if (!proxies.has(s.roomIdB64u)) proxies.set(s.roomIdB64u, new ShareProxy(s.roomIdB64u)); }
      generation++;
      gen = g;
      // rebind every editor that was bound in the previous Worker
      // with the last confirmed text as base: the new Worker waits for catch-up and rebases the editor's changes since
      // (typed during the fault, or committed in the old Worker but never stored) instead of overwriting the editor
      for (const [bid, b] of binds) {
        b.lsent = 0; b.applied = 0; b.stale = false; b.lacked = 0; b.local.clear(); b.lastRemote = null;
        b.ready = g.rpc.call("bind", b.room, b.path, bid, b.editor.text(), b.confirmed).then(() => undefined, () => undefined);
      }
      return g;
    })().finally(() => { starting = null; });
    return starting;
  }
  // plain 10: one recycle at a time; repeated checkMemory() emissions while one runs join it
  let recycling: Promise<void> | null = null;
  function recycle(): Promise<void> {
    if (!recycling) recycling = recycleIn().finally(() => { recycling = null; });
    return recycling;
  }
  async function recycleIn() {
    const g = gen; if (!g || g.dead) return;
    await g.rpc.call("persist").catch(() => undefined);
    await g.rpc.call("suspend").catch(() => undefined);
    kill(g);
    if (!disposed) { await start(); await gen?.rpc.call("resume").catch(() => undefined); }
  }
  const rpcNow = async () => (await start()).rpc;

  class ShareProxy implements ShareHandle {
    readonly roomIdB64u: string;
    constructor(room: string) { this.roomIdB64u = room; }
    private get s(): ShareSnap | undefined { return snaps.get(this.roomIdB64u); }
    get role(): Role { return (this.s?.role ?? 1); }
    get state(): ShareHandle["state"] { return this.s?.state ?? "offline"; }
    get rootPath(): string | undefined { return this.s?.rootPath; }
    private async call<T>(m: string, ...a: unknown[]): Promise<T> { return (await rpcNow()).call<T>("call", this.roomIdB64u, m, a); }
    makeLink(role: 1 | 3, origin?: string) { return this.call<string>("makeLink", role, origin); }
    invite(kx: Uint8Array, sign: Uint8Array, role: Role) { return this.call<Invite>("invite", kx, sign, role); }
    revoke(capId: Uint8Array) { return this.call<void>("revoke", capId); }
    rotate() { return this.call<void>("rotate"); }
    rejoin() { return this.call<void>("rejoin"); }
    agentEdit(path: string, base: Frontiers, edit: { splices?: Array<{ pos: number; del: number; insert: string }>; newText?: string }, mode: "direct" | "propose") { return this.call<Frontiers>("agentEdit", path, base, edit, mode); }
    read(path: string, at?: Frontiers) { return this.call<{ text: string; version: Frontiers }>("read", path, at); }
    makeAgentKey(q: { name: string; slug: string; role?: 1 | 3; expiresInS?: number; mode?: AgentMode; origin?: string }) { return this.call<AgentKey>("makeAgentKey", q); }
    revokeMany(capIds: Uint8Array[]) { return this.call<void>("revokeMany", capIds); }
    policy(): PolicyView { return this.s?.policy ?? { agents: [], all_agents: "live", protected_extra: [], settings: {} }; }
    setPolicy(c: PolicyChange) { return this.call<void>("setPolicy", c); }
    restore(path: string, to: Frontiers) { return this.call<Frontiers>("restore", path, to); }
    awaitAck(docIds?: DocId[]) { return this.call<void>("awaitAck", docIds); }
    presence(path: string, p?: PresenceIn) { return this.call<void>("presence", path, p); }
    proposals(path: string): ProposalInfo[] { return [...(this.s?.proposals?.[path] ?? [])]; }
    acceptProposal(path: string, pidHex: string) { return this.call<Frontiers>("acceptProposal", path, pidHex); }
    rejectProposal(path: string, pidHex: string) { return this.call<void>("rejectProposal", path, pidHex); }
    proposalText(path: string, pidHex: string): string | undefined { return this.s?.proposals?.[path]?.find((p) => p.pidHex === pidHex)?.text; }
    listVersions(path: string) { return this.call<VersionInfo[]>("listVersions", path); }
    ownCertExpiry(): number { return this.s?.ownCertExpiry ?? 0; }
    renewedCaps(): string[] { return this.s?.renewedCaps ?? []; }
    awaitDurable(docIds?: DocId[]) { return this.call<DurablePoint>("awaitDurable", docIds); }
    authorship(path: string, from?: number, to?: number) { return this.call<AuthorRun[]>("authorship", path, from, to); }
    quarantined() { return this.call<QuarantineInfo[]>("quarantined"); }
    diverged() { return this.call<Array<{ docIdB64u: string; path?: string }>>("diverged"); }
    setDual(on: boolean) { return this.call<void>("setDual", on); }
    heldDeletes() { return this.call<string[]>("heldDeletes"); }
    shareDeletes() { return this.call<number>("shareDeletes"); }
    undoDeletes() { return this.call<number>("undoDeletes"); }
    rollbackCap(capId: Uint8Array, q: { fromSeq: number; toSeq?: number; revokeFirst?: boolean }) { return this.call<RollbackResult>("rollbackCap", capId, q); }
    claim(c: { agent: string; session: string; principal: string; path: string; resultHash: Uint8Array }) { void this.call("claim", c).catch(() => undefined); }
    fileState(path: string): FileSyncState {
      const s = this.s; if (!s) return "BEHIND";
      return (s.states[path] ?? s.states[`${s.rootPath}/${path}`] ?? (s.kind === "note" && path === s.rootPath ? s.states[s.rootPath] : undefined) ?? "BEHIND") as FileSyncState;
    }
    safetyFingerprint() { return this.s?.fingerprint ?? ""; }
    safetySeq() { return this.s?.fingerprintSeq ?? ""; }
    files() { return [...(this.s?.files ?? [])]; }
    async bind(path: string, editor: EditorPort): Promise<BoundDoc> {
      const r = await rpcNow();
      const bid = ++bseq;
      const t0 = editor.text();
      const b: BindRec = { room: this.roomIdB64u, path, editor, lsent: 0, applied: 0, stale: false, can: [false, false], ready: Promise.resolve(), confirmed: t0, cseq: 0, seq: 0, lacked: 0, local: new Map(), lastRemote: null };
      binds.set(bid, b);
      const id = await r.call<number[]>("bind", this.roomIdB64u, path, bid, editor.text());
      try { (editor as { docId: Uint8Array }).docId = Uint8Array.from(id); } catch { /* read-only docId */ }
      const g = () => gen;
      return {
        local(tr) { b.lsent++; b.local.set(b.lsent, { t: editor.text(), s: ++b.seq }); g()?.rpc.emit("b.local", bid, tr, b.applied, b.lsent); },
        undo() { const ok = b.can[0]; g()?.rpc.emit("b.undo", bid); return ok; },
        redo() { const ok = b.can[1]; g()?.rpc.emit("b.redo", bid); return ok; },
        presence(p) { g()?.rpc.emit("b.presence", bid, p); },
        unbind() { binds.delete(bid); g()?.rpc.emit("b.unbind", bid); },
      };
    }
  }

  const engine: WorkerEngine = {
    get generation() { return generation; },
    async createShare(rootPath, kind) {
      const s = await (await rpcNow()).call<ShareSnap>("createShare", rootPath, kind);
      snaps.set(s.roomIdB64u, s); const p = proxies.get(s.roomIdB64u) ?? new ShareProxy(s.roomIdB64u); proxies.set(s.roomIdB64u, p); return p;
    },
    async mountShare(invite, rootPath, mo) {
      const s = await (await rpcNow()).call<ShareSnap>("mountShare", invite, rootPath, mo);
      snaps.set(s.roomIdB64u, s); const p = proxies.get(s.roomIdB64u) ?? new ShareProxy(s.roomIdB64u); proxies.set(s.roomIdB64u, p); return p;
    },
    shares() { return [...proxies.values()]; },
    async suspend(o?: { drainMs?: number }) { if (gen) await gen.rpc.call("suspend", o).catch(() => undefined); },
    leave() { gen?.rpc.emit("leave"); },
    setName(n, i) { o.deviceName = n; o.initials = i; gen?.rpc.emit("setName", n, i); },   // a respawn starts with it too
    async setSyncScope(s) { syncScope = s; if (gen) await gen.rpc.call("setSyncScope", s).catch(() => undefined); },
    async resume() {
      if (!gen) {
        // start only when there is a share to run (4.3 item 1: nothing instantiates at plugin load)
        let any: boolean;
        try { const b = await o.keys.get("shares"); any = !!b && (JSON.parse(utf8(b)) as unknown[]).length > 0; } catch { any = false; }
        if (!any) return;
      }
      await (await rpcNow()).call("resume");
    },
    async dispose() {
      disposed = true; const g = gen; if (!g) return;
      // a Worker stuck in a decode never answers: give it 1 s to persist, then terminate it anyway
      let t: unknown; const late = new Promise<void>((r) => { t = o.clock.setTimeout(r, 1000); });
      await Promise.race([g.rpc.call("dispose").catch(() => undefined), late]); o.clock.clearTimeout(t); kill(g);
    },
    on(ev, cb) { listeners[ev].add(cb); return () => listeners[ev].delete(cb); },
    async memory() { return gen ? gen.rpc.call<number | null>("memory") : null; },
    async stats() { return gen ? gen.rpc.call<WorkerStats>("stats") : null; },
    recycle,
  };
  return engine;
}
