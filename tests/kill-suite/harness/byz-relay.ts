// ByzRelay: an adversarial relay for KILL-03 and friends. It owns an honest MemRelay and hands each peer a named
// view (a RelayLike). Byzantine modes act per view:
// - fork(names):      split brain. The named views move to a shadow MemRelay holding a copy of every room; each side
//                     sequences its own history from there. Their sockets on the honest relay are cut so they reconnect.
// - rollback(name):   the view is served a stale copy of a room (from snapshot()): an old head, an old checkpoint.
// - drop(pred):       frames the pred matches never reach that view.
// - rewrite(f):       frames to a view pass through f (polyglot headers, forged checkpoint signatures).
// - replay / inject:  an earlier frame, or any bytes, delivered again on the view's live socket.
// - httpRewrite(f):   HTTP replies to a view pass through f (swapped checkpoint blobs).
// - bridge(type):     frames of `type` that one side sends to its peers are also copied to the other side's views
//                     (awareness heartbeats crossing a fork).
import type { HttpReq, HttpRes, Socket } from "@obsidian-mp/core";
import * as W from "@obsidian-mp/core/wire";
import { MemRelay, type MemRelayOptions } from "./mem-relay.js";
import type { RelayLike } from "./transport.js";

type Room = ReturnType<MemRelay["snapshotRoom"]>;
type ConnLike = { id: number; room: Room; open: boolean; deliver(f: Uint8Array): void; kill(code: number): void };

export class ByzRelay {
  readonly honest: MemRelay;
  shadow: MemRelay | null = null;
  private routes = new Map<string, MemRelay>();
  private conns = new Map<string, ConnLike[]>();
  private drops: Array<(view: string, f: W.Frame) => boolean> = [];
  private rewrites: Array<(view: string, f: Uint8Array) => Uint8Array[]> = [];
  private httpRewrites: Array<(view: string, req: HttpReq, res: HttpRes) => HttpRes> = [];
  private bridged = new Set<number>();
  private crossed = new WeakSet<Uint8Array>();
  /** Every frame delivered to a view, in order (for replay). */
  readonly seen = new Map<string, Uint8Array[]>();
  /** Frames a view sent (connection-level), for "0 ops after detection" counts. */
  readonly sent = new Map<string, Array<{ at: number; frame: Uint8Array }>>();

  private o: MemRelayOptions;
  constructor(o: MemRelayOptions = {}) {
    this.o = o;
    this.honest = this.wire(new MemRelay(o));
  }

  private wire(r: MemRelay): MemRelay {
    const fwd = r.outFilter;
    r.outFilter = (connId, roomId, frame) => {
      const view = this.viewOf(r, connId);
      if (view === null) return fwd(connId, roomId, frame);
      let out = fwd(connId, roomId, frame);
      for (const rw of this.rewrites) out = out.flatMap((g) => rw(view, g));
      out = out.filter((g) => { let fr: W.Frame; try { fr = W.decodeFrame(g); } catch { return true; } return !this.drops.some((d) => d(view, fr)); });
      for (const g of out) (this.seen.get(view) ?? this.seen.set(view, []).get(view)!).push(g);
      if (out.length) this.maybeBridge(r, view, out);
      return out;
    };
    const tap = r.inTap;
    r.inTap = (connId, frame) => {
      tap?.(connId, frame);
      const view = this.viewOf(r, connId);
      if (view !== null) (this.sent.get(view) ?? this.sent.set(view, []).get(view)!).push({ at: this.o.now?.() ?? Date.now(), frame });
    };
    return r;
  }
  private ids = new WeakMap<MemRelay, Map<number, string>>();
  private pending: string | null = null;
  private viewOf(r: MemRelay, connId: number): string | null {
    const m = this.ids.get(r) ?? this.ids.set(r, new Map()).get(r)!;
    // the AUTH_CHALLENGE goes out inside connect(), before the view knows its conn: claim the new id then
    if (!m.has(connId) && this.pending !== null) m.set(connId, this.pending);
    return m.get(connId) ?? null;
  }
  private relayOf(view: string): MemRelay { return this.routes.get(view) ?? this.honest; }
  /** A frame one side delivered to one of its views goes to the other side's views too, once per frame. */
  private maybeBridge(from: MemRelay, view: string, frames: Uint8Array[]) {
    if (!this.bridged.size) return;
    for (const g of frames) {
      let fr: W.Frame; try { fr = W.decodeFrame(g); } catch { continue; }
      if (!this.bridged.has(fr.type) || this.crossed.has(g)) continue;
      this.crossed.add(g);
      for (const [v, cs] of this.conns) {
        if (v === view || this.relayOf(v) === from) continue;
        for (const c of cs) if (c.open) c.deliver(g);
      }
    }
  }

  /** The RelayLike a peer's transport uses. */
  view(name: string): RelayLike {
    return {
      connect: (roomB64u: string): Socket => {
        const r = this.relayOf(name);
        const before = new Set(r.conns);
        this.pending = name;
        let s: Socket;
        try { s = r.connect(roomB64u); } finally { this.pending = null; }
        for (const c of r.conns) if (!before.has(c)) (this.conns.get(name) ?? this.conns.set(name, []).get(name)!).push(c as unknown as ConnLike);
        return s;
      },
      http: async (req: HttpReq): Promise<HttpRes> => {
        let res = await this.relayOf(name).http(req);
        for (const f of this.httpRewrites) res = f(name, req, res);
        return res;
      },
    };
  }
  /** Live connections of a view on the relay it is routed to. */
  live(name: string): ConnLike[] { return (this.conns.get(name) ?? []).filter((c) => c.open); }
  private cut(name: string) { for (const c of this.conns.get(name) ?? []) c.kill(1006); this.conns.set(name, []); }

  /** Split brain: the named views reconnect to a shadow relay that starts as a copy of every honest room. */
  fork(names: string[]): MemRelay {
    const sh = this.wire(new MemRelay(this.o));
    for (const k of this.honest.rooms.keys()) sh.restoreRoom(k, this.honest.snapshotRoom(k));
    this.shadow = sh;
    for (const n of names) this.routes.set(n, sh);
    for (const n of names) this.cut(n);
    return sh;
  }
  /** A copy of a room as it is now, for a later rollback. */
  snapshot(roomB64u: string): Room { return this.honest.snapshotRoom(roomB64u); }
  /** Serve `name` a stale room: its next connection sees only what the room held at snapshot time. */
  rollback(name: string, roomB64u: string, stale: Room): MemRelay {
    const r = this.wire(new MemRelay(this.o));
    for (const k of this.honest.rooms.keys()) r.restoreRoom(k, k === roomB64u ? { ...stale, log: [...stale.log], chainAt: new Map(stale.chainAt), ckpts: new Map(stale.ckpts), ckptBlobs: new Map(stale.ckptBlobs) } : this.honest.snapshotRoom(k));
    this.cut(name);
    this.routes.set(name, r);
    return r;
  }
  drop(pred: (view: string, f: W.Frame) => boolean) { this.drops.push(pred); }
  rewrite(f: (view: string, frame: Uint8Array) => Uint8Array[]) { this.rewrites.push(f); }
  httpRewrite(f: (view: string, req: HttpReq, res: HttpRes) => HttpRes) { this.httpRewrites.push(f); }
  bridge(frameType: number) { this.bridged.add(frameType); }
  /** Deliver bytes on the view's live socket(s) as if its relay sent them. */
  inject(name: string, frame: Uint8Array) { for (const c of this.live(name)) c.deliver(frame); }
  /** Deliver again the i-th frame this view received (negative i counts from the end). */
  replay(name: string, i: number) { const s = this.seen.get(name) ?? []; const f = s.at(i); if (f) this.inject(name, f); }
  /** Frames of `type` the view sent at or after `since` (fake-clock ms). */
  sentSince(name: string, type: number, since: number): number {
    return (this.sent.get(name) ?? []).filter((x) => x.at >= since && (() => { try { return W.decodeFrame(x.frame).type === type; } catch { return false; } })()).length;
  }
}
