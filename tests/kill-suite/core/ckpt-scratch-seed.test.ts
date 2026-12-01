// R1 / R2 (BUILD-1 design-gate 04:03, room.ts attestWith / seedConfirmed).
// R1: attestWith read each bundled snapshot's version header with the checksum off and never imported it, so a
// bundle whose snapshot body was corrupted (header intact) was ATTESTED. Pass: the attester imports each snapshot
// into a scratch doc (checksum on, mode "snapshot") and DISPUTES a corrupt one; an honest bundle is attested.
// R2: seedConfirmed merged the Plan 2 tail (seq > covers_seq) into the bundle map before comparing the digest taken
// at covers_seq, so a joiner with a tail would mark its confirmed map approximate and never attest again. Closed
// before this pass: tail entries stay buffered behind the checkpoint import (C17, pendingFetch), so the confirmed map
// is empty when seedConfirmed runs. This guard passes at fb80344 and pins it: a joiner with 3 tail entries is exact
// (confirmedApprox false) and attests the next checkpoint.
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

type Room = { head: { seq: bigint }; commitCheckpoint(): Promise<boolean>; confirmedApprox: boolean; stats: { attests: number; disputes: number }; o: { compactSeqs?: number; hooks: { snapshotDocs(): Array<[Uint8Array, Uint8Array]> | Promise<Array<[Uint8Array, Uint8Array]>> } } };
const roomOf = (s: unknown) => (s as { room: Room }).room;
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };

async function world(seed: number, tail: number) {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const alice = makePeer(relay, clock, seed, { name: "alice" });
  const sa = await alice.engine.createShare("notes/plan.md", "note"); await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/plan.md", ea);
  const ra = roomOf(sa);
  for (let i = 0; i < 20; i++) { type(ea, ba, `line ${i} of the plan\n`); await clock.advance(30); }
  ra.o.compactSeqs = 1; expect(await ra.commitCheckpoint()).toBe(true); ra.o.compactSeqs = 1e9;
  await clock.advance(200);
  for (let i = 0; i < tail; i++) { type(ea, ba, `tail ${i}\n`); await clock.advance(30); }
  await clock.advance(500);
  const bob = makePeer(relay, clock, seed + 50, { name: "bob" });
  const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md"); await clock.advance(2000);
  expect(sb.state).toBe("live");
  return { clock, alice, bob, sa, sb, ra, rb: roomOf(sb), ea, ba };
}

describe("checkpoint scratch import and Plan 2 seed (R1, R2)", () => {
  it("R2: a Plan 2 joiner with a tail is exact and attests the next checkpoint", async () => {
    const w = await world(611, 3);
    expect(w.rb.confirmedApprox).toBe(false);
    for (let i = 0; i < 5; i++) { type(w.ea, w.ba, `more ${i}\n`); await w.clock.advance(30); }
    await w.clock.advance(500);
    const a0 = w.rb.stats.attests;
    w.ra.o.compactSeqs = 1; expect(await w.ra.commitCheckpoint()).toBe(true); w.ra.o.compactSeqs = 1e9;
    await w.clock.advance(2000);
    expect(w.rb.stats.attests).toBe(a0 + 1);
    expect(w.rb.stats.disputes).toBe(0);
  });
  it("R1: a bundle with a corrupt snapshot body is disputed; the honest one before it was attested", async () => {
    const w = await world(621, 0);
    expect(w.rb.confirmedApprox).toBe(false);
    for (let i = 0; i < 5; i++) { type(w.ea, w.ba, `more ${i}\n`); await w.clock.advance(30); }
    await w.clock.advance(500);
    const real = w.ra.o.hooks.snapshotDocs.bind(w.ra.o.hooks);
    w.ra.o.hooks.snapshotDocs = async () => (await real()).map(([d, s]) => { const c = s.slice(); const i = Math.floor(c.length * 0.6); c[i] = c[i]! ^ 0x5a; return [d, c]; });
    const d0 = w.rb.stats.disputes, a0 = w.rb.stats.attests;
    w.ra.o.compactSeqs = 1; await w.ra.commitCheckpoint(); w.ra.o.compactSeqs = 1e9;
    await w.clock.advance(2000);
    expect(w.rb.stats.disputes).toBe(d0 + 1);
    expect(w.rb.stats.attests).toBe(a0);
  });
});
