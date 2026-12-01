// SPEC 5.11 B22, design-gate reader 4: confirmed_vv[doc] covers every kind-1 entry with seq <= covers_seq. A device that
// joined from a checkpoint (Plan 2) never sees the entries below it, and a restarted device resumed with an empty map,
// so both computed a partial state fingerprint and DISPUTEd honest checkpoints. After: a checkpoint join seeds
// confirmed_vv from the bundle's snapshot versions (checked against keyed_state_digest), and it is persisted with the
// applied chain point and restored on restart.
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

type Room = { head: { seq: bigint }; contStart: bigint; commitCheckpoint(): Promise<boolean>; o: { compactSeqs?: number }; stats: { attests: number; disputes: number } };
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };
const room = (s: unknown) => (s as { room: Room }).room;

describe("confirmed_vv after a checkpoint join and after a restart", () => {
  for (const restart of [false, true]) it(`Carol joins from a checkpoint${restart ? " and restarts" : ""}, then attests the next checkpoint: 0 disputes`, async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 811 + Number(restart) * 10, { name: "alice" });
    const bob = makePeer(relay, clock, 812 + Number(restart) * 10, { name: "bob" });
    const sa = await alice.engine.createShare("notes/c.md", "note"); await clock.advance(100);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/c.md"); await clock.advance(500);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/c.md", ea);
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/c.md", eb);
    for (let i = 0; i < 6; i++) { type(ea, ba, `a${i} `); type(eb, bb, `b${i} `); await clock.advance(50); }
    await clock.advance(1000);
    const ra = room(sa), rb = room(sb);
    rb.o.compactSeqs = 1e9;
    ra.o.compactSeqs = 1; expect(await ra.commitCheckpoint()).toBe(true); ra.o.compactSeqs = 1e9; await clock.advance(1000);
    const carol = makePeer(relay, clock, 813 + Number(restart) * 10, { name: "carol" });
    let sc = await carol.engine.mountShare(await sa.makeLink(3), "c/c.md"); await clock.advance(1500);
    expect(room(sc).contStart > 1n).toBe(true);
    for (let i = 0; i < 4; i++) { type(ea, ba, `x${i} `); type(eb, bb, `y${i} `); await clock.advance(50); }
    await clock.advance(1500);
    let c = carol;
    if (restart) {
      await carol.engine.dispose();
      c = makePeer(relay, clock, 913, { name: "carol", keys: carol.keys, store: carol.store });
      await c.engine.resume(); await clock.advance(1500);
      sc = c.engine.shares()[0]!;
    }
    room(sc).o.compactSeqs = 1e9;
    expect(room(sc).head.seq).toBe(ra.head.seq);
    // Bob (WRITE) commits: Alice and Carol both check it (ADR-15)
    rb.o.compactSeqs = 1; expect(await rb.commitCheckpoint()).toBe(true); rb.o.compactSeqs = 1e9; await clock.advance(2000);
    expect(room(sc).stats.disputes).toBe(0);
    expect(room(sc).stats.attests).toBe(1);
    expect(ra.stats.disputes).toBe(0);
    expect(c.alerts()).toEqual([]);
  });

  it("an attester whose head moved past covers_seq (Bob types while Alice's commit is in flight) attests: 0 disputes, 0 rollbacks", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 841, { name: "alice" }), bob = makePeer(relay, clock, 842, { name: "bob" });
    const sa = await alice.engine.createShare("notes/f.md", "note"); await clock.advance(100);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/f.md"); await clock.advance(500);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/f.md", ea);
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/f.md", eb);
    for (let i = 0; i < 6; i++) { type(ea, ba, `a${i} `); type(eb, bb, `b${i} `); await clock.advance(50); }
    await clock.advance(1000);
    const ra = room(sa), rb = room(sb); rb.o.compactSeqs = 1e9;
    const covers = ra.head.seq;
    ra.o.compactSeqs = 1; const p = ra.commitCheckpoint();
    for (let i = 0; i < 5; i++) type(eb, bb, `late${i} `);     // sequenced after covers_seq, before Bob attests
    await clock.advance(50);
    expect(await p).toBe(true); ra.o.compactSeqs = 1e9;
    await clock.advance(2000);
    expect(rb.head.seq > covers).toBe(true);
    expect(rb.stats.disputes).toBe(0);                          // before: 2 disputes (confirmed_vv taken at Bob's head)
    expect(rb.stats.attests).toBeGreaterThanOrEqual(1);          // the relay counts distinct cap_ids, so a repeat is harmless
    expect(alice.alerts()).toEqual([]); expect(bob.alerts()).toEqual([]);
    expect(eb.text()).toBe(ea.text());
  });
});
