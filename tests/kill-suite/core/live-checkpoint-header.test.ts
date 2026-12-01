// SPEC 5.11 with the driver's ruling (2026-11-30 01:45): on CHECKPOINT_COMMIT the relay also sends SYNC_CHECKPOINT
// (status, header, author_sig) to every other live socket, before CHECKPOINT_STATUS. Before: a live peer got only the
// checkpoint id and status, so its safety fingerprint (5.8, built from covers_chain_hash of the VERIFIED checkpoint)
// stayed zeros-based while the committer's used covers_chain_hash: two honest peers showed different fingerprints until
// one reconnected. After: the live peer checks the header against its own chain and adopts it without a refetch.
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";
import * as W from "../../../packages/core/src/wire/index.js";

type Room = { head: { seq: bigint }; coversSeq: bigint; commitCheckpoint(): Promise<boolean>; o: { compactSeqs?: number }; stats: { attests: number; disputes: number } };
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };
const room = (s: unknown) => (s as { room: Room }).room;

describe("live checkpoint header", () => {
  for (const bobWrites of [false, true]) {
    it(`a live peer adopts a checkpoint committed by another peer${bobWrites ? " (both wrote)" : ""}: same safety fingerprint, 0 alerts, 0 disputes`, async () => {
      const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
      const alice = makePeer(relay, clock, 611 + Number(bobWrites), { name: "alice" });
      const bob = makePeer(relay, clock, 621 + Number(bobWrites), { name: "bob" });
      const sa = await alice.engine.createShare("notes/live.md", "note");
      await clock.advance(100);
      const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/live.md");
      await clock.advance(500);
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/live.md", ea);
      const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/live.md", eb);
      for (let i = 0; i < 10; i++) { type(ea, ba, `alice ${i}\n`); if (bobWrites) type(eb, bb, `bob ${i}\n`); await clock.advance(30); }
      await clock.advance(1000);
      const ra = room(sa), rb = room(sb);
      ra.o.compactSeqs = 1; rb.o.compactSeqs = 1e9;
      expect(await ra.commitCheckpoint()).toBe(true);
      ra.o.compactSeqs = 1e9;
      await clock.advance(2000);
      expect(ra.coversSeq > 0n).toBe(true);
      expect(rb.coversSeq).toBe(ra.coversSeq);
      expect(sb.safetyFingerprint()).toBe(sa.safetyFingerprint());
      expect(bob.alerts()).toEqual([]); expect(alice.alerts()).toEqual([]);
      expect(rb.stats.disputes).toBe(0); expect(ra.stats.disputes).toBe(0);
      expect(rb.stats.attests).toBe(1);                         // the live editor attested (ADR-15) with the header it was sent
      expect(eb.text()).toBe(ea.text());
    });
  }

  it("a lagging live peer (its last fanouts dropped) keeps a header past its head, catches up, then attests: 0 alerts, 0 disputes", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 631, { name: "alice" });
    const bob = makePeer(relay, clock, 641, { name: "bob" });
    const sa = await alice.engine.createShare("notes/lag.md", "note");
    await clock.advance(100);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/lag.md");
    await clock.advance(500);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/lag.md", ea);
    const eb = new MemEditor(new Uint8Array(16)); await sb.bind("b/lag.md", eb);
    for (let i = 0; i < 5; i++) { type(ea, ba, `alice ${i}\n`); await clock.advance(30); }
    await clock.advance(1000);
    const ra = room(sa), rb = room(sb);
    ra.o.compactSeqs = 1e9; rb.o.compactSeqs = 1e9;
    let dropping = true; const fwd = relay.outFilter;
    relay.outFilter = (c, r, f) => (dropping && W.decodeFrame(f).type === W.FT.OP_FANOUT ? [] : fwd(c, r, f));
    for (let i = 5; i < 10; i++) { type(ea, ba, `alice ${i}\n`); await clock.advance(30); }
    await clock.advance(500);
    expect(rb.head.seq < ra.head.seq).toBe(true);
    ra.o.compactSeqs = 1;
    expect(await ra.commitCheckpoint()).toBe(true);
    ra.o.compactSeqs = 1e9;
    await clock.advance(500);
    expect(bob.alerts()).toEqual([]);                           // before: ERR_RELAY_EQUIVOCATION "live checkpoint header does not match"
    expect(rb.stats.attests).toBe(0);
    dropping = false;
    ba.presence({ anchor: ea.doc.length, head: ea.doc.length }); // the writer's presence shows the tail gap
    await clock.advance(2000);
    expect(rb.head.seq).toBe(ra.head.seq);
    expect(eb.text()).toBe(ea.text());
    expect(bob.alerts()).toEqual([]); expect(alice.alerts()).toEqual([]);
    expect(rb.stats.disputes).toBe(0); expect(rb.stats.attests).toBe(1);
    expect(sb.safetyFingerprint()).toBe(sa.safetyFingerprint());
  });

  it("a header from a writer whose cap the peer has not cached: CAP_QUERY first, then attest; no detach", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 651, { name: "alice" });
    const bob = makePeer(relay, clock, 661, { name: "bob" });
    const sa = await alice.engine.createShare("notes/cap.md", "note");
    await clock.advance(100);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/cap.md");
    await clock.advance(500);
    const ea = new MemEditor(new Uint8Array(16)); await sa.bind("notes/cap.md", ea);
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/cap.md", eb);
    const ra = room(sa) as Room & { caps: Map<string, unknown> }, rb = room(sb);
    for (let i = 0; i < 6; i++) { type(eb, bb, `bob ${i}\n`); await clock.advance(30); }
    await clock.advance(1000);
    ra.o.compactSeqs = 1e9;
    // alice forgets every cap but her own, so bob's checkpoint header names an author she must ask for
    for (const [k, v] of [...ra.caps]) if ((v as { role: number }).role < 4) ra.caps.delete(k);
    rb.o.compactSeqs = 1;
    expect(await rb.commitCheckpoint()).toBe(true);
    rb.o.compactSeqs = 1e9;
    await clock.advance(2000);
    expect(alice.alerts()).toEqual([]);                         // before: ERR_RELAY_EQUIVOCATION "checkpoint header signature"
    expect(ra.coversSeq).toBe(rb.coversSeq);
    expect(ra.stats.attests).toBe(1); expect(ra.stats.disputes).toBe(0);
    expect(sa.safetyFingerprint()).toBe(sb.safetyFingerprint());
  });

  it("a writer's checkpoint whose bundle omits the docs (honest digest): the live admin disputes, the relay rolls back, both peers follow it and the author is flagged", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 671, { name: "alice" });
    const bob = makePeer(relay, clock, 681, { name: "bob" });
    const sa = await alice.engine.createShare("notes/omit.md", "note");
    await clock.advance(100);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/omit.md");
    await clock.advance(500);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/omit.md", ea);
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/omit.md", eb);
    for (let i = 0; i < 6; i++) { type(ea, ba, `alice ${i}\n`); type(eb, bb, `bob ${i}\n`); await clock.advance(30); }
    await clock.advance(1000);
    const ra = room(sa) as Room & { activeCkpt: Uint8Array; o: { hooks: { snapshotDocs?: () => Promise<unknown[]> } } }, rb = room(sb) as typeof ra;
    ra.o.compactSeqs = 1e9;
    const real = rb.o.hooks.snapshotDocs!;
    rb.o.hooks.snapshotDocs = async () => [];                   // an empty bundle under an honest keyed_state_digest
    rb.o.compactSeqs = 1;
    expect(await rb.commitCheckpoint()).toBe(true);
    rb.o.compactSeqs = 1e9; rb.o.hooks.snapshotDocs = real;
    await clock.advance(2000);
    expect(ra.stats.disputes).toBe(1); expect(ra.stats.attests).toBe(0);   // before: attests 1 (C41)
    expect(rb.coversSeq).toBe(0n); expect(ra.coversSeq).toBe(0n);          // rolled back to no checkpoint
    expect([...rb.activeCkpt].every((x) => x === 0)).toBe(true);
    expect(bob.alerts()).toContain("ERR_COMMIT_MISMATCH");
    expect(sb.safetyFingerprint()).toBe(sa.safetyFingerprint());
    expect(eb.text()).toBe(ea.text());
  });
});
