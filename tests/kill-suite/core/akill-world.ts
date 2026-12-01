// AKILL core halves (UNIFIED-SPEC 6.3): one relay, one fake clock, Alice (ADMIN, disk), Bob (role 3 member, disk) and
// agent engines that mount with keys from makeAgentKey. Every engine gets the same null-arm map (6.2 `mutant?`).
import { createEngine, type Engine, type EngineEvent, type ShareHandle } from "@obsidian-mp/core";
import * as C from "@obsidian-mp/core/crypto";
import { unb64u } from "../../../packages/core/src/util/bytes.js";
import type { EngineMutant } from "../../../packages/core/src/engine.js";
import { FakeClock, MemKeys, MemRelay, MemStore, MemTransport, SeededRng, VirtualFS, type MemRelayOptions } from "../harness/index.js";

export type Mutants = Partial<Record<EngineMutant, boolean>>;
export interface Actor { name: string; engine: Engine; store: MemStore; share: ShareHandle; vfs?: VirtualFS; root: string; events: EngineEvent[]; transport: MemTransport; alerts(code?: string): string[]; path(rel: string): string }
export interface AgentWorld { clock: FakeClock; relay: MemRelay; alice: Actor; bob: Actor; actors: Actor[]; agent(key: string, name: string, o?: { mutant?: Mutants; disk?: boolean }): Promise<Actor>;
  /** a late human member (role 3, own device keys, own disk) joining by invite from Alice */
  member(name: string): Promise<Actor>; settle(ms?: number): Promise<void>;
  /** run a call that waits on fake-clock timers (OP_ACK waits): advance the clock until it settles */
  drive<T>(p: Promise<T>, maxMs?: number): Promise<T> }

let seq = 0;
function actor(relay: MemRelay, clock: FakeClock, name: string, root: string, o: { mutant?: Mutants; disk?: VirtualFS; agent?: string; seed: number; keys?: MemKeys }) {
  const transport = new MemTransport(relay);
  const store = new MemStore();
  const engine = createEngine({
    transport, keys: o.keys ?? new MemKeys(), store, clock, random: new SeededRng(o.seed), platform: "node", relayUrl: "ws://relay",
    deviceName: name, disk: o.disk, agent: o.agent,
  }, { mutant: o.mutant });
  const events: EngineEvent[] = [];
  for (const ev of ["status", "presence", "alert", "policy", "op"] as const) engine.on(ev, (e) => events.push(e));
  const a: Actor = {
    name, engine, store, share: null as unknown as ShareHandle, vfs: o.disk, root, events, transport,
    alerts: (code) => events.filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string } }).alert.code).filter((c) => !code || c === code),
    path: (rel) => `${root}/${rel}`,
  };
  return a;
}

/** `relay`: MemRelay limits and null arms. The agentCheckpointQuorum arm lifts E-A3 on the relay too (the Rust relay's
 *  limits.mutant() of the same name), so the arm tests the whole system without the rule. */
export async function agentWorld(o: { mutant?: Mutants; files?: Record<string, string>; seed?: number; relay?: Omit<MemRelayOptions, "now"> } = {}): Promise<AgentWorld> {
  const clock = new FakeClock();
  const relay = new MemRelay({ ...o.relay, now: () => clock.now(), mutant: { agentCheckpointQuorum: o.mutant?.agentCheckpointQuorum, ...o.relay?.mutant } });
  const seed = (o.seed ?? 7) * 1000 + ++seq;
  const av = new VirtualFS({ now: () => clock.now() }), bv = new VirtualFS({ now: () => clock.now() });
  for (const [rel, body] of Object.entries(o.files ?? { "Welcome.md": "hello\n" })) av.offlineWrite(`alice/share/${rel}`, body);
  const alice = actor(relay, clock, "Alice", "alice/share", { mutant: o.mutant, disk: av, seed });
  alice.share = await drive(clock, alice.engine.createShare("alice/share", "folder")); await clock.advance(500);
  // member invite to Bob's own device keys (a link cap cannot publish stamps, 5.19)
  const sign = new Uint8Array(32).fill(3), kx = new Uint8Array(32).fill(103); sign[0] = seed & 0xff; kx[0] = seed & 0xff;
  const bobKeys = new MemKeys(); await bobKeys.set("device:sign", sign); await bobKeys.set("device:kx", kx);
  const inv = await alice.share.invite(C.xPub(kx), C.edPub(sign), 3);
  const bob = actor(relay, clock, "Bob", "bob/share", { mutant: o.mutant, disk: bv, seed: seed + 1, keys: bobKeys });
  bob.share = await drive(clock, bob.engine.mountShare(inv, "bob/share")); await clock.advance(1500);
  const actors: Actor[] = [alice, bob];
  let n = 0;
  return {
    clock, relay, alice, bob, actors,
    async agent(key, name, ao = {}) {
      const a = actor(relay, clock, name, `agents/${name}`, { mutant: ao.mutant ?? o.mutant, agent: name, seed: seed + 50 + ++n, disk: ao.disk ? new VirtualFS({ now: () => clock.now() }) : undefined });
      a.share = await drive(clock, a.engine.mountShare(key, a.root)); await clock.advance(1000);
      actors.push(a);
      return a;
    },
    async member(name) {
      const s2 = new Uint8Array(32).fill(5 + n), k2 = new Uint8Array(32).fill(105 + n); s2[0] = (seed + n) & 0xff; k2[0] = (seed + n) & 0xff; n++;
      const keys = new MemKeys(); await keys.set("device:sign", s2); await keys.set("device:kx", k2);
      const inv2 = await alice.share.invite(C.xPub(k2), C.edPub(s2), 3);
      const v = new VirtualFS({ now: () => clock.now() });
      const a = actor(relay, clock, name, `${name.toLowerCase()}/share`, { mutant: o.mutant, disk: v, seed: seed + 90 + n, keys });
      a.share = await drive(clock, a.engine.mountShare(inv2, a.root)); await clock.advance(1500);
      actors.push(a);
      return a;
    },
    settle: (ms = 2000) => clock.advance(ms),
    drive: (p, maxMs) => drive(clock, p, maxMs),
  };
}

/** text of a share path, "" when absent */
export async function textOf(a: Actor, rel: string): Promise<string | null> {
  try { return (await a.share.read(a.path(rel))).text; } catch { return null; }
}
export const capOf = (k: { capIdB64u: string }) => unb64u(k.capIdB64u);

export async function drive<T>(clock: FakeClock, p: Promise<T>, maxMs = 30000): Promise<T> {
  let done = false, val: T | undefined, err: unknown, failed = false;
  p.then((v) => { done = true; val = v; }, (e) => { done = true; failed = true; err = e; });
  for (let t = 0; !done && t < maxMs; t += 50) await clock.advance(50);
  if (!done) throw new Error(`call did not settle within ${maxMs} ms of fake time`);
  if (failed) throw err;
  return val as T;
}

/** "op" events (accepted remote entries) a device saw from one cap */
export const opsFrom = (a: Actor, capB64u: string) => a.events.filter((e) => e.type === "op" && (e as { op: { capIdB64u?: string } }).op.capIdB64u === capB64u).map((e) => (e as { op: { seq: number; docIdB64u: string } }).op);
type TNode = { data: { set(k: string, v: unknown): void; get(k: string): unknown }; createNode(): TNode; id: string; children(): TNode[] | undefined };
interface TreeKit { byName(n: string): TNode | undefined; roots(): TNode[]; create(parent?: TNode): TNode }
/** write the index tree straight from a (rogue) engine and commit it as one entry */
export function rogueTree(a: Actor, f: (t: TreeKit) => void) {
  const docs = (a.share as unknown as { docs: { tree(): { roots(): TNode[]; createNode(): TNode }; index(): { commit(o?: unknown): void } } }).docs;
  const t = docs.tree();
  f({ roots: () => t.roots(), byName: (n) => t.roots().find((x) => x.data.get("name") === n), create: (p) => (p ? p.createNode() : t.createNode()) });
  docs.index().commit();
}
/** the LoroDoc behind a share path on one device */
export function docOf(a: Actor, rel: string): import("loro-crdt").LoroDoc {
  const s = a.share as unknown as { docs: { get(id: Uint8Array): import("loro-crdt").LoroDoc }; docIdFor(p: string, c: boolean): Uint8Array };
  return s.docs.get(s.docIdFor(a.path(rel), false));
}
