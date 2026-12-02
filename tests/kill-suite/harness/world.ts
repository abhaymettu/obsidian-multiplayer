// A small multi-device world for disk scenarios: one relay, one fake clock, N engines each with its own VirtualFS.
// Device 0 creates a folder share from its disk; the others mount it through a WRITE link.
import { Gate } from "./gate.js";
import type { ShareHandle, SyncScope } from "@obsidian-mp/core";
import * as C from "@obsidian-mp/core/crypto";
import { FakeClock } from "./clock.js";
import { MemRelay } from "./mem-relay.js";
import { makePeer, type Peer } from "./peer.js";
import { createEngine, type EngineInternals } from "@obsidian-mp/core";
import { MemTransport } from "./transport.js";
import { SeededRng } from "./rng.js";
import { VirtualFS, type VfsOptions } from "./vfs.js";

export interface Device { name: string; peer: Peer; vfs: VirtualFS; share: ShareHandle; root: string; path(rel: string): string; text(rel: string): string | null; offline(): void; online(): Promise<void>; restart(o?: { offline?: boolean; syncScope?: SyncScope | null }): Promise<void>; crash(o?: { offline?: boolean }): Promise<void>; gate: Gate }
export interface World { clock: FakeClock; relay: MemRelay; dev: Device[]; settle(ms?: number): Promise<void> }

export async function makeWorld(o: { names?: string[]; files?: Record<string, string | Uint8Array>; seed?: number; vfs?: VfsOptions[]; kind?: "folder" | "note"; root?: string; preMount?: Array<Record<string, string | Uint8Array>>; internals?: Array<EngineInternals | undefined> } = {}): Promise<World> {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const names = o.names ?? ["Alice", "Bob"];
  const seed = o.seed ?? 1;
  const dev: Device[] = [];
  const kind = o.kind ?? "folder";
  let boots = 0;
  for (let i = 0; i < names.length; i++) {
    const vfs = new VirtualFS({ ...(o.vfs?.[i] ?? {}), now: () => clock.now() });
    const root = kind === "note" ? (o.root ?? `${names[i].toLowerCase()}/Note.md`) : `${names[i].toLowerCase()}/share`;
    if (i === 0) { if (kind === "note") vfs.offlineWrite(root, o.files?.[""] ?? ""); else for (const [rel, body] of Object.entries(o.files ?? {})) vfs.offlineWrite(`${root}/${rel}`, body); }
    else for (const [rel, body] of Object.entries(o.preMount?.[i] ?? {})) vfs.offlineWrite(`${root}/${rel}`, body);
    const gate = new Gate();
    const peer = makePeer(relay, clock, seed * 100 + i, { disk: vfs, name: names[i], gate, internals: o.internals?.[i] });
    const d: Device = {
      name: names[i], peer, vfs, gate, share: null as unknown as ShareHandle, root,
      path: (rel) => (kind === "note" ? root : `${root}/${rel}`),
      text: (rel) => vfs.text(kind === "note" ? root : `${root}/${rel}`),
      offline: () => { d.peer.transport.offline = true; for (const s of d.peer.transport.sockets) s.close(1006); },
      online: async () => { d.peer.transport.offline = false; await d.peer.engine.resume(); },
      // cold boot: the app quits and starts again with the same keys, store and disk (6.2, ADR-19)
      restart: async (ro = {}) => { await d.peer.engine.dispose(); await boot(ro); },
      // hard kill: no dispose, no final persist; whatever the old instance had in flight never lands
      crash: async (ro = {}) => { d.gate.crash(); d.peer.transport.zombify(); await boot(ro); },
    };
    const boot = async (ro: { offline?: boolean; syncScope?: SyncScope | null }) => {
        const transport = new MemTransport(relay); transport.offline = !!ro.offline;
        const g = d.gate = new Gate();
        const engine = createEngine({ transport: g.port(transport), keys: g.port(d.peer.keys), store: g.port(d.peer.store), clock: g.clock(clock), random: new SeededRng(seed * 100 + i + 7919 * ++boots), platform: "node", relayUrl: "ws://relay", deviceName: names[i], disk: g.port(vfs), syncScope: ro.syncScope ?? null }, o.internals?.[i]);
        for (const ev of ["status", "presence", "alert"] as const) engine.on(ev, (x) => d.peer.events.push(x));
        d.peer.engine = engine; d.peer.transport = transport;
        await engine.resume(); await clock.advance(0);
        d.share = engine.shares()[0]!;
    };
    dev.push(d);
  }
  dev[0].share = await dev[0].peer.engine.createShare(dev[0].root, kind);
  await clock.advance(500);
  for (let i = 1; i < dev.length; i++) {
    // member invite to this device's own keys (a link cap cannot publish stamps, 5.19)
    const sign = new Uint8Array(32).fill(i + 1), kx = new Uint8Array(32).fill(i + 101); sign[0] = seed & 0xff; kx[0] = seed & 0xff;
    await dev[i].peer.keys.set("device:sign", sign); await dev[i].peer.keys.set("device:kx", kx);
    const inv = await dev[0].share.invite(C.xPub(kx), C.edPub(sign), 3);
    dev[i].share = await dev[i].peer.engine.mountShare(inv, dev[i].root); await clock.advance(500);
  }
  await clock.advance(3000);
  return { clock, relay, dev, settle: (ms = 3000) => clock.advance(ms) };
}

/** Disk-peer internals of a share (tests and null-arm mutants only). */
export function diskOf(share: ShareHandle): { h: { mutant?: Record<string, boolean> }; stats: Record<string, number>; dual: boolean; detached: string | null } {
  return (share as unknown as { disk: never }).disk;
}
export const realAlerts = (d: Device) => d.peer.alerts().filter((x) => x !== "DUAL_CHANNEL");
