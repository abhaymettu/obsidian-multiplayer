// In-memory TransportPort onto a MemRelay (or any relay with connect/http), with a blackhole switch for FM-13.
import type { HttpReq, HttpRes, Socket, TransportPort } from "@obsidian-mp/core";
export interface RelayLike { connect(roomB64u: string): Socket; http(req: HttpReq): Promise<HttpRes> }
export class MemTransport implements TransportPort {
  blackhole = false;
  offline = false;
  opened = 0;
  /** Network latency hooks (fake clock): inbound frames and HTTP replies pass through them when set; order is kept. */
  inLag: ((deliver: () => void, frame: Uint8Array) => void) | null = null;
  httpLag: (() => Promise<void>) | null = null;
  sockets: Socket[] = [];
  relay: RelayLike;
  private kill: Array<() => void> = [];
  private fires: Array<(f: Uint8Array) => void> = [];
  /** Deliver a frame to every socket opened so far as if the relay had sent it (hostile-relay injection). */
  inject(f: Uint8Array) { for (const fire of this.fires) fire(f); }
  /** Turn every socket opened so far into a zombie: readyState stays OPEN, frames vanish both ways. New sockets work. */
  zombify() { for (const k of this.kill) k(); this.kill = []; }
  constructor(relay: RelayLike) { this.relay = relay; }
  async open(url: string): Promise<Socket> {
    if (this.offline) throw new Error("network unreachable");
    const room = new URL(url).searchParams.get("room") ?? "";
    const inner = this.relay.connect(room);
    this.opened++;
    const self = this;
    // Blackhole wrapper: when on, frames in both directions vanish but the socket still claims to be open.
    const msgCbs: Array<(f: Uint8Array) => void> = [];
    let dead = false;
    const early: Uint8Array[] = [];
    const fire = (f: Uint8Array) => { if (self.blackhole || dead) return; if (!msgCbs.length) { early.push(f); return; } for (const cb of msgCbs) cb(f); };
    inner.onMessage((f) => { if (self.inLag) self.inLag(() => fire(f), f); else fire(f); });
    const s: Socket = {
      get open() { return inner.open; },
      send(f) { if (!self.blackhole && !dead) inner.send(f); },
      close(c) { inner.close(c); },
      onMessage(cb) { msgCbs.push(cb); while (early.length) cb(early.shift()!); },
      onClose(cb) { inner.onClose(cb); },
    };
    this.sockets.push(s); this.kill.push(() => { dead = true; }); this.fires.push(fire);
    return s;
  }
  async http(req: HttpReq): Promise<HttpRes> {
    if (this.offline) throw new Error("network unreachable");
    if (this.httpLag) await this.httpLag();
    return this.relay.http(req);
  }
}
