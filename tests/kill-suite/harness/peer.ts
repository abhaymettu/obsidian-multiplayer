// Test peer factory: one engine with memory ports on a shared relay and fake clock.
import { Gate } from "./gate.js";
import { createWorkerEngine, memWorker, serveEngine, type WorkerHandle } from "@obsidian-mp/core/worker";
import { createEngine, type EditorPort, type EngineEvent, type TextDelta, type Engine, type DiskPort, type EngineInternals } from "@obsidian-mp/core";
import { MemKeys, MemStore } from "./memports.js";
import { MemTransport, type RelayLike } from "./transport.js";
import { SeededRng } from "./rng.js";
import type { FakeClock } from "./clock.js";
import type { RandomPort } from "@obsidian-mp/core";

export class MemEditor implements EditorPort {
  docId: Uint8Array; doc: string;
  constructor(docId: Uint8Array, doc = "") { this.docId = docId; this.doc = doc; }
  remote: TextDelta[][] = [];
  applyRemote(changes: TextDelta[]): void {
    let out = this.doc, shift = 0;
    for (const c of [...changes].sort((a, b) => a.from - b.from)) { out = out.slice(0, c.from + shift) + c.insert + out.slice(c.to + shift); shift += c.insert.length - (c.to - c.from); }
    this.doc = out; this.remote.push(changes);
  }
  text(): string { return this.doc; }
}
export interface Peer { gate?: Gate; engine: Engine; keys: MemKeys; store: MemStore; transport: MemTransport; events: EngineEvent[]; alerts: () => string[] }
export function makePeer(relay: RelayLike, clock: FakeClock, seed: number, o: { random?: RandomPort; disk?: DiskPort; platform?: "desktop" | "mobile" | "web" | "node"; name?: string; gate?: Gate; keys?: MemKeys; store?: MemStore; internals?: EngineInternals } = {}): Peer {
  const keys = o.keys ?? new MemKeys(), store = o.store ?? new MemStore(), transport = new MemTransport(relay);
  const g = o.gate;
  const engine = createEngine({
    transport: g ? g.port(transport) : transport, keys: g ? g.port(keys) : keys, store: g ? g.port(store) : store, clock: g ? g.clock(clock) : clock,
    random: o.random ?? new SeededRng(seed), platform: o.platform ?? "node", relayUrl: "ws://relay", deviceName: o.name ?? `Peer ${seed}`, disk: g && o.disk ? g.port(o.disk) : o.disk,
  }, o.internals);
  const events: EngineEvent[] = [];
  for (const ev of ["status", "presence", "alert"] as const) engine.on(ev, (x) => events.push(x));
  return { gate: g, engine, keys, store, transport, events, alerts: () => events.filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string } }).alert.code) };
}

/** Hard-kill a gated peer and boot a fresh engine on the same keys and store (no dispose, no final persist). */
export async function crashPeer(p: Peer, relay: RelayLike, clock: FakeClock, seed: number, o: { disk?: DiskPort; name?: string } = {}): Promise<Peer> {
  p.gate?.crash(); p.transport.zombify();
  const n = makePeer(relay, clock, seed, { keys: p.keys, store: p.store, gate: new Gate(), disk: o.disk, name: o.name });
  await n.engine.resume(); await clock.advance(0);
  return n;
}

/** A peer whose engine runs behind the Worker protocol (SPEC 4.3) in an in-thread Worker (memWorker). `ctl.hangNext = n`
 *  freezes the next n remote imports, each in the Worker generation that runs it: no message from that Worker arrives
 *  any more, as with a stuck decode. */
export function makeWorkerPeer(relay: RelayLike, clock: FakeClock, seed: number, o: { disk?: DiskPort; platform?: "desktop" | "mobile" | "web" | "node"; name?: string; keys?: MemKeys; store?: MemStore; recycleBytes?: number } = {}) {
  const keys = o.keys ?? new MemKeys(), store = o.store ?? new MemStore(), transport = new MemTransport(relay);
  let spawned = 0;
  const ctl = { hangNext: 0, spawned: () => spawned };
  const spawn = (): WorkerHandle => {
    spawned++;
    const h = memWorker((ep) => serveEngine(ep, { random: new SeededRng(seed * 31 + spawned) }));
    let frozen = false;
    return { post: (m) => h.post(m), terminate: () => h.terminate(), onMessage: (cb) => h.onMessage((m) => {
      if (frozen) return;
      const w = m as { k: string; m?: string };
      if (ctl.hangNext > 0 && w.k === "e" && w.m === "imp") { ctl.hangNext--; frozen = true; cb(m); return; }
      cb(m);
    }) };
  };
  const engine = createWorkerEngine({ spawn, transport, keys, store, clock, random: new SeededRng(seed), platform: o.platform ?? "node", relayUrl: "ws://relay", deviceName: o.name ?? `Peer ${seed}`, disk: o.disk, recycleBytes: o.recycleBytes });
  const events: EngineEvent[] = [];
  for (const ev of ["status", "presence", "alert"] as const) engine.on(ev, (x) => events.push(x));
  return { engine, keys, store, transport, events, ctl, alerts: () => events.filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string } }).alert.code) };
}
