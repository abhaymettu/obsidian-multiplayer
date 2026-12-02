// KILL-11 core half (04 section 3, SPEC 12 FM-12 row; SPEC 4.3 item 5, 5.17, 5.19 E3, ADR-16). The guest #key half
// is BUILD-3's e2e spec; the 50-connection honest-peer p99 is BUILD-2's dos_limits.rs.
// 1. A decode that hangs inside a real node:worker_threads engine Worker: the UI thread's 300 ms watchdog kills the
//    thread and respawns; the op hangs the respawned thread too, so the second expiry quarantines the op hash with the
//    author's cap_id and respawns again, and the UI event loop never stalls.
// 2. The yjs#687 bomb on Loro: an authenticated writer sends valid-AEAD 140 B Loro blobs whose varints claim
//    2^30 (1,073,741,824), each with a correct xxhash32 checksum so the decoder reads past the header. Every one is
//    quarantined or applied as harmless ops, quickly, with no Worker respawn and no memory blow-up.
// 3. Frame caps: 50 unauthenticated sockets sending 10 MiB frames are cut with 0 bytes persisted; an authenticated
//    10 MiB OP_DELTA gets ERROR 3 and close; the client decoder refuses every over-cap frame a relay could send.
import { describe, expect, it } from "vitest";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { LoroDoc } from "loro-crdt";
import * as W from "../../../packages/core/src/wire/index.js";
import * as C from "../../../packages/core/src/crypto/index.js";
import { createWorkerEngine, type WorkerHandle } from "@obsidian-mp/core/worker";
import type { BoundDoc, EngineEvent } from "@obsidian-mp/core";
import {
  FakeClock, RealClock, MemRelay, MemTransport, MemKeys, MemStore, makePeer, makeWorkerPeer, MemEditor, cryptoRng, nodeWorkerSpawner,
} from "../harness/index.js";

type Room = { o: { roomId: Uint8Array; me: { capId: Uint8Array; seed: Uint8Array; chain: Uint8Array[] } }; submit(plain: Uint8Array): Promise<Uint8Array> };
const roomOf = (s: unknown) => (s as { room: Room }).room;
const type = (ed: MemEditor, b: BoundDoc, from: number, to: number, insert: string) => { ed.doc = ed.doc.slice(0, from) + insert + ed.doc.slice(to); b.local([{ from, to, insert }]); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await sleep(10); } return false; }
const alertsOf = (ev: EngineEvent[]) => ev.filter((e) => e.type === "alert").map((e) => (e as { alert: { code: string; detail?: string; capIdB64u?: string } }).alert);
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");

// ---- the bomb corpus: Loro 1.19 blob = "loro" || 12 B || xxh32(bytes[20..], seed "LORO") LE || mode u16 || body ----
function xxh32(b: Uint8Array, seed: number): number {
  const P1 = 2654435761, P2 = 2246822519, P3 = 3266489917, P4 = 668265263, P5 = 374761393;
  const mul = (a: number, c: number) => Math.imul(a, c) >>> 0, rotl = (x: number, r: number) => ((x << r) | (x >>> (32 - r))) >>> 0;
  const r32 = (o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
  let i = 0, h: number; const n = b.length;
  if (n >= 16) {
    let v1 = (seed + P1 + P2) >>> 0, v2 = (seed + P2) >>> 0, v3 = seed >>> 0, v4 = (seed - P1) >>> 0;
    const rd = (v: number, x: number) => mul(rotl((v + mul(x, P2)) >>> 0, 13), P1);
    for (; i + 16 <= n; i += 16) { v1 = rd(v1, r32(i)); v2 = rd(v2, r32(i + 4)); v3 = rd(v3, r32(i + 8)); v4 = rd(v4, r32(i + 12)); }
    h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) >>> 0;
  } else h = (seed + P5) >>> 0;
  h = (h + n) >>> 0;
  for (; i + 4 <= n; i += 4) h = mul(rotl((h + mul(r32(i), P3)) >>> 0, 17), P4);
  for (; i < n; i++) h = mul(rotl((h + mul(b[i]!, P5)) >>> 0, 11), P1);
  h ^= h >>> 15; h = mul(h, P2); h ^= h >>> 13; h = mul(h, P3); h ^= h >>> 16; return h >>> 0;
}
const SEED_LORO = 0x4f524f4c;   // u32 LE of ASCII "LORO"
const BIG = [0x80, 0x80, 0x80, 0x80, 0x04];   // LEB128 of 2^30
function bombCorpus(): Uint8Array[] {
  const base = (len: number) => { const d = new LoroDoc(); d.setPeerId(5n); d.getText("body").insert(0, "x".repeat(len)); d.commit(); const u = d.export({ mode: "update" }); d.free(); return u; };
  let L = 1; while (base(L).length + 4 < 140) L++;
  const u = base(L);
  expect(xxh32(u.subarray(20), SEED_LORO)).toBe(new DataView(u.buffer, u.byteOffset).getUint32(16, true));   // the checksum we forge is Loro's
  expect(u[22]).toBeLessThan(0x80);   // one block, one-byte length
  const block = [...u.subarray(23)], out: Uint8Array[] = [];
  for (let p = 0; p < block.length - L; p++) {           // every single-byte varint position before the text bytes
    if (block[p]! >= 0x80) continue;
    const nb = [...block.slice(0, p), ...BIG, ...block.slice(p + 1)];
    const blob = Uint8Array.from([...u.subarray(0, 22), nb.length, ...nb]);
    new DataView(blob.buffer).setUint32(16, xxh32(blob.subarray(20), SEED_LORO), true);
    out.push(blob);
  }
  return out;
}

describe("KILL-11 decoder bomb and frame floods (core)", () => {
  it("a decode stuck in a real Worker thread: killed by the 300 ms watchdog, quarantined, respawned, UI loop never stalls", async () => {
    const clock = new RealClock(); const relay = new MemRelay({ now: () => Date.now() });
    const a = makePeer(relay, clock as unknown as FakeClock, 1101, { name: "Alice", random: cryptoRng });
    const MARK = "XHANGX-7f3a";
    const w = nodeWorkerSpawner({ bundled: true, hangMarker: MARK });   // the shipped shape (design-gate U5): no TS loader in the spawn
    // per Worker generation: when each watched import began (the Worker's "imp") and when the UI thread killed it
    const imps: Array<{ gen: number; oh: string; t: number }> = [], kills = new Map<number, number>();
    const spawn = (): WorkerHandle => {
      const gen = w.spawned() + 1, h = w.spawn();
      return { post: (m) => h.post(m), terminate: () => { kills.set(gen, Date.now()); h.terminate(); }, onMessage: (cb) => h.onMessage((m) => {
        const x = m as { k?: string; m?: string; a?: unknown[] }; if (x.k === "e" && x.m === "imp") imps.push({ gen, oh: String(x.a?.[1]), t: Date.now() }); cb(m);
      }) };
    };
    const keys = new MemKeys(), store = new MemStore();
    const bob = createWorkerEngine({ spawn, transport: new MemTransport(relay), keys, store, clock, random: cryptoRng, platform: "desktop", relayUrl: "ws://relay", deviceName: "Bob" });
    const bev: EngineEvent[] = []; for (const ev of ["status", "presence", "alert"] as const) bob.on(ev, (x) => bev.push(x));
    try {
      const sa = await a.engine.createShare("n/k11.md", "note");
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/k11.md", ea);
      type(ea, ba, 0, 0, "hello world");
      const sb = await bob.mountShare(await sa.makeLink(3), "m/k11.md");
      const eb = new MemEditor(new Uint8Array(16));
      const bb = await sb.bind("m/k11.md", eb);
      expect(await until(() => eb.text() === "hello world")).toBe(true);
      expect(w.spawned()).toBe(1);

      // The UI thread's own noise floor (Alice, the relay and vitest share it): an identical edit window, no hang.
      const win = async (insert: string, done: () => Promise<boolean>) => {
        const h = monitorEventLoopDelay({ resolution: 5 }); h.enable();
        let ticks = 0, last = performance.now(), maxGap = 0;
        const iv = setInterval(() => { ticks++; const n = performance.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 4);
        const t0 = Date.now();
        type(ea, ba, 0, 0, insert);
        const ok = await done();
        const ms = Date.now() - t0;
        clearInterval(iv); h.disable();
        return { ok, ms, ticks, maxGap, p99: h.percentile(99) / 1e6 };
      };
      const base = await win("plain ", async () => { await until(() => eb.text() === "plain hello world"); await sleep(320); return eb.text() === "plain hello world"; });
      expect(base.ok).toBe(true);
      const hang = await win(`${MARK} `, () => until(() => alertsOf(bev).length > 0, 5000));
      expect(hang.ok).toBe(true);
      const tAlert = hang.ms;
      expect(await until(() => w.spawned() === 3 && sb.state === "live", 5000)).toBe(true);
      console.log(`KILL-11 real Worker: alert after ${tAlert} ms; UI loop during hang: ${hang.ticks} ticks, max gap ${hang.maxGap.toFixed(1)} ms, delay p99 ${hang.p99.toFixed(1)} ms; no-hang window: max gap ${base.maxGap.toFixed(1)} ms, p99 ${base.p99.toFixed(1)} ms`);

      const al = alertsOf(bev);
      expect(al.map((x) => x.code)).toEqual(["ERR_DECODE_QUARANTINED"]);
      expect(al[0]!.capIdB64u).toBe(b64u(roomOf(sa).o.me.capId));       // reported with the author's cap_id
      // each of the two generations that hung was killed 300 ms (plus timer and message slack) after its import began;
      // tAlert also holds the respawn between them, which the harness pays in TypeScript loading a shipped bundle skips
      const op = /op ([0-9a-f]{16})/.exec(al[0]!.detail ?? "")![1]!;
      for (const gen of [1, 2]) {
        const began = imps.filter((x) => x.gen === gen && x.oh.startsWith(op)).at(-1)?.t, killed = kills.get(gen);
        expect(began !== undefined && killed !== undefined, `gen ${gen}: imp ${began}, kill ${killed}`).toBe(true);
        expect(killed! - began!).toBeGreaterThanOrEqual(300);
        expect(killed! - began!).toBeLessThan(1500);
      }
      // The hang lives on the Worker: the UI loop keeps ticking through it. A decode on the UI thread would show one
      // gap of >= 300 ms and ~0 ticks. Single-window p99 is not asserted: on this shared test thread (Alice, the relay,
      // vitest, GC) one 20 to 50 ms GC pause sets it, with or without a hang (4 runs: no-hang max gap 12 to 50 ms,
      // hang-window max gap 9 to 21 ms). The browser 16.7 ms frame-time half is BUILD-3's e2e.
      expect(hang.ticks).toBeGreaterThan(tAlert / 4 / 2);
      expect(hang.maxGap).toBeLessThan(100);
      expect((await store.get("quarantine", sb.roomIdB64u))!.length).toBe(32);
      expect(eb.text()).toBe("plain hello world");
      // the respawned Worker never re-applies the op and keeps working: Bob's edit reaches Alice
      type(eb, bb, 17, 17, "!");
      expect(await until(() => ea.text() === `${MARK} plain hello world!`)).toBe(true);
      expect((await sb.read("m/k11.md")).text).toBe("plain hello world!");
      expect(w.spawned()).toBe(3);
      expect(alertsOf(bev).length).toBe(1);
    } finally {
      await bob.dispose?.(); await a.engine.dispose?.();
      for (const t of w.threads) await t.terminate();
    }
  }, 60000);

  it("2^30 varint bombs in valid-AEAD 140 B ops from a writer: contained before or by the decoder, no respawn, no blow-up", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 1111, { name: "Alice" });
    const bob = makeWorkerPeer(relay, clock, 1112, { name: "Bob" });
    const mal = makePeer(relay, clock, 1113, { name: "Mallory" });
    const sa = await a.engine.createShare("n/b.md", "note"); await clock.advance(100);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/b.md", ea);
    type(ea, ba, 0, 0, "hello world"); await clock.advance(300);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "m/b.md"); await clock.advance(1000);
    const eb = new MemEditor(new Uint8Array(16)); await sb.bind("m/b.md", eb); await clock.advance(200);
    const sm = await mal.engine.mountShare(await sa.makeLink(3), "x/b.md"); await clock.advance(1000);
    expect(eb.text()).toBe("hello world");
    const noteDocId = (sm as unknown as { rec: { noteDocId: Uint8Array } }).rec.noteDocId;
    const malCap = b64u(roomOf(sm).o.me.capId);

    const bombs = bombCorpus();
    expect(bombs.length).toBeGreaterThanOrEqual(20);
    for (const bl of bombs) { expect(bl.length).toBe(140); expect(Buffer.from(bl).includes(Buffer.from(BIG))).toBe(true); }
    const rss0 = process.memoryUsage().rss, t0 = performance.now();
    for (const bl of bombs) { await roomOf(sm).submit(C.opPlain(noteDocId, 1, bl)); await clock.advance(20); }
    await clock.advance(1000);
    const ms = performance.now() - t0, rssMiB = (process.memoryUsage().rss - rss0) / 2 ** 20;
    const al = alertsOf(bob.events);
    console.log(`KILL-11 bombs: ${bombs.length} sent, ${al.length} quarantined by Bob, ${ms.toFixed(0)} ms, rss +${rssMiB.toFixed(1)} MiB`);

    expect(bob.ctl.spawned()).toBe(1);                                   // no decode ever needed the watchdog
    expect(al.length).toBeGreaterThan(0);
    // a bomb that still decodes carries its changes on peer 5, not bound to Mallory: PB (UNIFIED-SPEC 2.5.1) refuses
    // it before import ("contained before the decoder"); every undecodable one is the decoder's quarantine
    const q = al.filter((x) => x.code === "ERR_DECODE_QUARANTINED");
    expect(q.length).toBeGreaterThan(0);
    for (const x of al) { expect(["ERR_DECODE_QUARANTINED", "ERR_PEER_UNBOUND"]).toContain(x.code); expect(x.capIdB64u).toBe(malCap); }
    expect((await bob.store.get("quarantine", sb.roomIdB64u))!.length).toBe(32 * q.length);
    expect(ms).toBeLessThan(bombs.length * 100);
    expect(rssMiB).toBeLessThan(64);
    // the room keeps working, and the peers agree on what the accepted (harmless) bomb ops did
    type(ea, ba, ea.doc.length, ea.doc.length, "!"); await clock.advance(500);
    expect(eb.text()).toContain("hello world!");
    expect(eb.text()).toBe(ea.text());
    expect(sb.state).toBe("live");
    expect(a.alerts().every((c) => c === "ERR_DECODE_QUARANTINED" || c === "ERR_PEER_UNBOUND")).toBe(true);
  }, 60000);

  it("10 MiB frames: 50 unauthenticated sockets cut with 0 bytes persisted, an authenticated one gets ERROR 3, the client decoder refuses them", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 1121, { name: "Alice" }), b = makePeer(relay, clock, 1122, { name: "Bob" }), mal = makePeer(relay, clock, 1123, { name: "Mallory" });
    const sa = await a.engine.createShare("n/f.md", "note"); await clock.advance(100);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/f.md", ea);
    type(ea, ba, 0, 0, "hello"); await clock.advance(300);
    const sb = await b.engine.mountShare(await sa.makeLink(3), "m/f.md"); await clock.advance(1000);
    const eb = new MemEditor(new Uint8Array(16)); await sb.bind("m/f.md", eb); await clock.advance(200);
    const sm = await mal.engine.mountShare(await sa.makeLink(3), "x/f.md"); await clock.advance(1000);
    const TEN = 10 * 1024 * 1024;
    const junk = new Uint8Array(TEN); for (let i = 0; i < TEN; i += 65536) crypto.getRandomValues(junk.subarray(i, Math.min(TEN, i + 65536)));
    const persisted0 = relay.stats.persistedBytes;

    // (a) unauthenticated bot: 50 sockets, each streams a 10 MiB random frame
    const bots = await Promise.all(Array.from({ length: 50 }, () => new MemTransport(relay).open(`ws://relay/v1/ws?room=${sa.roomIdB64u}`)));
    for (const s of bots) s.send(junk);
    await clock.advance(50);
    expect(bots.filter((s) => s.open).length).toBe(0);
    expect(relay.stats.persistedBytes).toBe(persisted0);
    type(ea, ba, 5, 5, " world"); await clock.advance(300);
    expect(eb.text()).toBe("hello world");                                // honest peers unaffected

    // (b) authenticated writer: one 10 MiB OP_DELTA frame
    const persisted1 = relay.stats.persistedBytes;
    expect(persisted1 - persisted0).toBeLessThan(4096);                 // only Alice's honest op since (a)
    const me = roomOf(sm).o.me, roomId = roomOf(sm).o.roomId;
    const s = await new MemTransport(relay).open(`ws://relay/v1/ws?room=${sa.roomIdB64u}`);
    const got: W.Frame[] = [];
    s.onMessage((f) => {
      const fr = W.decodeFrame(f); got.push(fr);
      if (fr.type === W.FT.AUTH_CHALLENGE) { const ch = W.decodeAuthChallenge(fr.body); s.send(W.encodeFrame(W.FT.AUTH_RESPONSE, ch.curEpoch, W.encodeAuthResponse({ certs: me.chain, proofSig: C.authProof(me.seed, roomId, ch.nonce, ch.curEpoch), lastEpoch: 0, lastSeq: 0n, lastHash: new Uint8Array(32) }))); }
    });
    await clock.advance(20);
    expect(got.some((f) => f.type === W.FT.AUTH_OK)).toBe(true);
    s.send(W.encodeFrame(W.FT.OP_DELTA, 0, junk));
    await clock.advance(50);
    expect(got.filter((f) => f.type === W.FT.ERROR).map((f) => W.decodeError(f.body).code)).toEqual([3]);
    expect(s.open).toBe(false);
    expect(relay.stats.persistedBytes).toBe(persisted1);

    // (c) the client decoder refuses every over-cap frame a hostile relay could push (5.1 body caps, ADR-16)
    for (const t of [W.FT.OP_FANOUT, W.FT.OP_BATCH, W.FT.CAP_CERTS, W.FT.EPOCH_ROTATE, W.FT.OP_DELTA, W.FT.OP_COMMENT, W.FT.ERROR, W.FT.STAMP_PUT, W.FT.STAMP_FANOUT]) {
      expect(() => W.decodeFrame(W.encodeFrame(t, 0, junk)), `type 0x${t.toString(16)}`).toThrow(/type/);
    }
    for (const t of [W.FT.EPHEMERAL, W.FT.AUTH_CHALLENGE, W.FT.OP_ACK, W.FT.SYNC_CHECKPOINT]) expect(() => W.decodeFrame(W.encodeFrame(t, 0, junk))).toThrow(/fixed size/);
    const before = alertsOf(b.events).length;
    b.transport.inject(W.encodeFrame(W.FT.OP_FANOUT, 0, junk));
    await clock.advance(50);
    expect(eb.text()).toBe("hello world");
    expect(sb.state).toBe("live");
    expect(alertsOf(b.events).slice(before).map((x) => x.code)).toEqual(["ERR_BAD_FRAME"]);
  }, 60000);
});
