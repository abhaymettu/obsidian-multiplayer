// rotate() resolves on acceptance, checkpoint elections after rotations never surface CAS errors, presence carries
// resolved caret offsets (driver requests 19:38 and 19:39).
import { describe, expect, it } from "vitest";
import type { EngineEvent } from "@obsidian-mp/core";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

const epochs = (ev: EngineEvent[]) => ev.filter((e) => e.type === "status").map((e) => (e as { epoch: number }).epoch);

async function pair(seedA: number, seedB: number) {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const a = makePeer(relay, clock, seedA), b = makePeer(relay, clock, seedB);
  const sa = await a.engine.createShare("notes/hello.md", "note");
  await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16));
  const ba = await sa.bind("notes/hello.md", ea);
  ba.local([{ from: 0, to: 0, insert: "Hello world, this is a note." }]); ea.doc = "Hello world, this is a note.";
  await clock.advance(100);
  const sb = await b.engine.mountShare(await sa.makeLink(3), "shared/hello.md");
  await clock.advance(200);
  const eb = new MemEditor(new Uint8Array(16));
  const bb = await sb.bind("shared/hello.md", eb);
  return { clock, relay, a, b, sa, sb, ea, eb, ba, bb };
}

describe("rotate() awaits acceptance", () => {
  it("resolves with the relay at e0+1 and a status event carrying the new epoch, with no clock advance", async () => {
    const { clock, relay, a, b, sa } = await pair(31, 32);
    const e0 = relay.room(sa.roomIdB64u)!.curEpoch;
    a.events.length = 0; b.events.length = 0;
    await sa.rotate();
    expect(relay.room(sa.roomIdB64u)!.curEpoch).toBe(e0 + 1);
    expect(epochs(a.events)).toContain(e0 + 1);
    await clock.flush();
    expect(epochs(b.events)).toContain(e0 + 1);
    expect(a.alerts()).toEqual([]); expect(b.alerts()).toEqual([]);
  });

  for (const withPresence of [false, true]) it(`six rotations in a row${withPresence ? " (presence flowing)" : ""}: all confirmed, no client alert, B keeps editing`, async () => {
    const { clock, relay, a, b, sa, sb, ba, bb, ea, eb } = await pair(41, 42);
    // real-network shape: 40 ms per inbound frame and 300 ms per HTTP call, so commits overlap later acks and statuses
    for (const p of [a, b]) {
      p.transport.inLag = (go) => { clock.setTimeout(go, 40); };
      p.transport.httpLag = () => new Promise((r) => { clock.setTimeout(r, 300); });
    }
    const e0 = relay.room(sa.roomIdB64u)!.curEpoch;
    const gaps = [0, 30, 0, 2500, 10, 6000];
    for (let i = 0; i < 6; i++) {
      const done = sa.rotate();
      for (let k = 0; k < 20; k++) {
        ba.local([{ from: 0, to: 0, insert: `${i}` }]); ea.doc = `${i}${ea.doc}`;
        if (withPresence && k % 4 === 0) { ba.presence({ anchor: 0, head: 0 }); bb.presence({ anchor: 0, head: 0 }); }
        await clock.advance(25);
      }
      await done;
      await clock.advance(gaps[i]!);
    }
    await clock.advance(8000);
    expect(relay.room(sa.roomIdB64u)!.curEpoch).toBe(e0 + 6);
    expect(sb.state).toBe("live");
    expect(eb.text()).toBe(ea.text());
    expect(a.alerts()).toEqual([]); expect(b.alerts()).toEqual([]);
    const ra = (sa as unknown as { room: { stats: { checkpointsCommitted: number } } }).room.stats;
    expect(ra.checkpointsCommitted).toBe(6);   // the admin commits after each rotation (5.10, ADR-01)
    const cas = relay.stats.errors.filter((e) => e.code === 6).length;
    // without presence B cannot see the admin online, elects itself (5.11) and loses the relay CAS at most once per
    // rotation; with presence B defers to the admin and no CAS is lost
    if (withPresence) expect(cas).toBe(0); else expect(cas).toBeLessThanOrEqual(6);
  });

  it("a refused rotation rejects instead of hanging (relay ERROR 6, socket stays open)", async () => {
    const { clock, relay, sa } = await pair(51, 52);
    const room = (sa as unknown as { room: { lastRecordHash: Uint8Array; state: string } }).room;
    room.lastRecordHash = new Uint8Array(32).fill(7);   // stale view: the record names the wrong prev_record_hash
    await expect(sa.rotate()).rejects.toThrow(/RELAY_ERROR_6/);
    await clock.advance(100);
    expect(room.state).toBe("live");
    expect(relay.stats.errors.map((e) => e.code)).toEqual([6]);
  });
});

describe("presence offsets", () => {
  it("a caret and a selection on A arrive on B as the same UTF-16 offsets", async () => {
    const { clock, b, ba } = await pair(61, 62);
    const last = () => { const p = b.events.filter((e) => e.type === "presence").at(-1) as Extract<EngineEvent, { type: "presence" }> | undefined; return p?.peers[0]; };
    ba.presence({ anchor: 10, head: 10 }); await clock.advance(100);
    expect(last()).toMatchObject({ anchor: 10, head: 10 });
    ba.presence({ anchor: 3, head: 12 }); await clock.advance(100);
    expect(last()).toMatchObject({ anchor: 3, head: 12 });
    ba.presence({ anchor: 0, head: 28 }); await clock.advance(100);   // start and end of the text
    expect(last()).toMatchObject({ anchor: 0, head: 28 });
  });

  it("colour and shape are one index, the first byte of SHA256(cap_id) mod 8 (SPEC 8 E7.3), across seeds", async () => {
    const { createHash } = await import("node:crypto"); const sha256 = (b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest());
    const b64 = (s: string) => Uint8Array.from(Buffer.from(s, "base64url"));
    for (const seed of [81, 83, 85, 87]) {
      const { clock, b, ba } = await pair(seed, seed + 1);
      ba.presence({ anchor: 0, head: 0 }); await clock.advance(100);
      const p = (b.events.filter((e) => e.type === "presence").at(-1) as Extract<EngineEvent, { type: "presence" }>).peers[0]!;
      const want = sha256(b64(p.capIdB64u))[0]! % 8;
      expect([p.colorIdx, p.shape]).toEqual([want, want]);   // before: shape from byte 1
    }
  });

  it("a remote insert before the caret shifts the resolved offset", async () => {
    const { clock, b, ba, bb, eb } = await pair(71, 72);
    bb.local([{ from: 0, to: 0, insert: ">> " }]); eb.doc = `>> ${eb.doc}`;
    await clock.advance(100);
    ba.presence({ anchor: 13, head: 13 }); await clock.advance(100);
    const p = b.events.filter((e) => e.type === "presence").at(-1) as Extract<EngineEvent, { type: "presence" }>;
    expect(p.peers[0]).toMatchObject({ anchor: 13, head: 13 });
  });
});
