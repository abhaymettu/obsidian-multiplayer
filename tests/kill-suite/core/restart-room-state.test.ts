// A cold restart (Plan 1 resume from DELTA_TAIL, no replay of the records or checkpoint frames) keeps the room state
// the checks depend on (design-gate open R3, R4): the revoked set (ADR-08 rejection of a revoked cap's ops) and the
// active checkpoint (status, covers_seq, covers_chain_hash: the 5.8 safety fingerprint). Before: both lived in memory,
// so after a restart `revoked` was empty and the fingerprint hashed zeros(32).
import { describe, expect, it } from "vitest";
import { crashPeer, FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

type R = { revoked: Map<string, bigint>; activeCkptStatus: number; coversSeq: bigint; o: { compactSeqs?: number }; commitCheckpoint(): Promise<boolean> };
const roomOf = (s: unknown) => (s as { room: R }).room;
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };

describe("room state across a cold restart", () => {
  it("revoked set and the active checkpoint survive; the safety fingerprint matches Alice's", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 851, { name: "alice" });
    const sa = await alice.engine.createShare("notes/a.md", "note"); await clock.advance(200);
    const bob = makePeer(relay, clock, 852, { name: "bob" });
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/a.md"); await clock.advance(800);
    const mal = makePeer(relay, clock, 853, { name: "mallory" });
    const sm = await mal.engine.mountShare(await sa.makeLink(3), "m/a.md"); await clock.advance(800);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/a.md", ea);
    for (let i = 0; i < 4; i++) { type(ea, ba, `a${i} `); await clock.advance(50); }
    await clock.advance(500);
    const ra = roomOf(sa); ra.o.compactSeqs = 1; expect(await ra.commitCheckpoint()).toBe(true); ra.o.compactSeqs = 1e9;
    await clock.advance(2000);
    const malCap = (sm as unknown as { rec: { capId: Uint8Array } }).rec.capId;
    await sa.revoke(malCap); await clock.advance(1000);
    const before = { rev: [...roomOf(sb).revoked.keys()], st: roomOf(sb).activeCkptStatus, cs: roomOf(sb).coversSeq, fp: sb.safetyFingerprint() };
    expect(before.rev.length).toBe(1);
    expect(before.st).toBeGreaterThan(0);
    expect(before.fp).toBe(sa.safetyFingerprint());
    await clock.advance(2000);                                   // docs and hwm persisted
    const bob2 = await crashPeer(bob, relay, clock, 854, { name: "bob" }); await clock.advance(2000);
    const sb2 = bob2.engine.shares()[0]!;
    expect([...roomOf(sb2).revoked.keys()]).toEqual(before.rev);           // before: []
    expect(roomOf(sb2).activeCkptStatus).toBe(before.st);
    expect(roomOf(sb2).coversSeq).toBe(before.cs);
    expect(sb2.safetyFingerprint()).toBe(sa.safetyFingerprint());          // before: hashed zeros(32)
    // offline cold boot: nothing from the relay, the persisted state alone
    bob2.transport.zombify(); bob2.transport.offline = true;
    const bob3 = makePeer(relay, clock, 855, { name: "bob", keys: bob2.keys, store: bob2.store });
    bob3.transport.offline = true; await bob3.engine.resume(); await clock.advance(2000);
    const sb3 = bob3.engine.shares()[0]!;
    expect(sb3.state).toBe("offline");
    expect([...roomOf(sb3).revoked.keys()]).toEqual(before.rev);
    expect(sb3.safetyFingerprint()).toBe(sa.safetyFingerprint());
  });
});
