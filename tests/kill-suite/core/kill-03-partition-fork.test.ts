// P0-10 B4: chain head bound inside the signed OP_DELTA. A byzantine relay forks Bob onto a shadow log, then
// cross-posts one of Bob's shadow ops into Alice's view re-sequenced to fit her chain: the entry verifies
// everywhere (signature, chain continuity, parents), and only the signed (last_seq, chain16) binding inside
// it mismatches her chain, so she detaches ERR_RELAY_EQUIVOCATION. The 6-word SAS over the live head differs
// across the fork and matches on an honest relay.
import { describe, expect, it } from "vitest";
import * as W from "../../../packages/core/src/wire/index.js";
import * as C from "../../../packages/core/src/crypto/index.js";
import { ByzRelay, FakeClock, MemEditor, makePeer } from "../harness/index.js";

type Room = {
  o: { roomId: Uint8Array; me: { capId: Uint8Array; seed: Uint8Array; chain: Uint8Array[] } };
  head: { seq: bigint; hash: Uint8Array }; state: string; curEpoch: number;
  keys(e: number): C.EpochKeys | null;
};
const roomOf = (s: unknown) => (s as { room: Room }).room;
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };

async function world(seedBase: number) {
  const clock = new FakeClock(); const byz = new ByzRelay({ now: () => clock.now() });
  const peer = (name: string, seed: number) => makePeer(byz.view(name), clock, seed, { name });
  const alice = peer("alice", seedBase + 1);
  const sa = await alice.engine.createShare("notes/plan.md", "note");
  await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/plan.md", ea);
  type(ea, ba, "Plan.\n");
  await clock.advance(100);
  return { clock, byz, peer, alice, sa, ea, ba };
}

describe("kill-03 partition fork: signed chain binding", () => {
  it("cross-posted op binding a diverged head trips ERR_RELAY_EQUIVOCATION; SAS differs across forks", async () => {
    const { clock, byz, peer, alice, sa, ea, ba } = await world(700);
    const bob = peer("bob", 702);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md");
    await clock.advance(300);
    expect(sb.state).toBe("live");
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/plan.md", eb);
    await clock.advance(100);
    expect(eb.text()).toBe("Plan.\n");
    // Bob writes once before the fork so Alice resolves his cap chain while they share the honest relay
    type(eb, bb, "bob before fork\n");
    await clock.advance(300);
    expect(alice.alerts()).toEqual([]);

    // the honest relay and the shadow diverge from the same shared head
    const shadow = byz.fork(["bob"]);
    await clock.advance(400);
    expect(sb.state).toBe("live");
    type(ea, ba, "alice on honest\n");
    await clock.advance(200);
    type(ea, ba, "alice again\n");
    await clock.advance(200);
    type(eb, bb, "bob on shadow\n");
    await clock.advance(200);
    const ra = roomOf(sa), rb = roomOf(sb);
    expect(ra.head.seq).toBeGreaterThan(0n);
    expect(rb.head.seq).toBeGreaterThan(0n);
    // the forks diverged: same seq range, different chain hashes
    const shadowRoom = shadow.room(sa.roomIdB64u)!;
    const honestRoom = byz.honest.room(sa.roomIdB64u)!;
    expect(shadowRoom.log.length).toBeGreaterThanOrEqual(2);
    expect(honestRoom.log.length).toBeGreaterThanOrEqual(2);

    // SAS over the live head differs across the fork
    const fpA = sa.safetyFingerprint(), fpB = sb.safetyFingerprint();
    expect(fpA).not.toBe(fpB);

    // the adversary cross-posts: Bob signs an op whose binding attests his shadow head, with empty parents
    // so nothing but the binding can trip. It is re-sequenced into Alice's view to fit her chain exactly.
    expect(ra.head.seq).toBeGreaterThanOrEqual(rb.head.seq);
    const keys = rb.keys(rb.curEpoch)!;
    const opId = new Uint8Array(16); crypto.getRandomValues(opId);
    const noteDocId = (sa as unknown as { rec: { noteDocId: Uint8Array } }).rec.noteDocId;
    const plain = C.opPlain(noteDocId, 1, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]));
    const built = C.buildOp({
      ftype: W.FT.OP_DELTA, roomId: ra.o.roomId, keys, authorSeed: rb.o.me.seed, capId: rb.o.me.capId,
      lastSeq: rb.head.seq, chain16: rb.head.hash.slice(0, 16), parents: [], opId, plain,
      hedger: new C.Hedger(new Uint8Array(32).fill(7), { fill: (b) => b.fill(9) }),
    });
    // the relay places it at the tip of Alice's chain: continuity, signature and parents all verify
    const seq = ra.head.seq + 1n;
    const chainHash = C.chainHash(ra.head.hash, seq, ra.curEpoch, W.FT.OP_DELTA, built.body);
    const entry = W.encodeSeqEntry({ seq, prevChainHash: ra.head.hash, chainHash, tsMs: BigInt(clock.now()), entryType: W.FT.OP_DELTA, epoch: ra.curEpoch, entry: built.body });
    expect(alice.alerts()).toEqual([]);
    byz.inject("alice", W.encodeFrame(W.FT.OP_FANOUT, ra.curEpoch, entry, 0));
    await clock.advance(300);
    expect(alice.alerts()).toContain("ERR_RELAY_EQUIVOCATION");
  });

  it("an op binding the correct shared head raises no alert; SAS matches on an honest relay", async () => {
    const { clock, byz, peer, alice, sa, ea, ba } = await world(750);
    const bob = peer("bob", 752);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md");
    await clock.advance(300);
    const eb = new MemEditor(new Uint8Array(16)); const bb = await sb.bind("b/plan.md", eb);
    await clock.advance(100);
    type(eb, bb, "bob writes\n");
    await clock.advance(300);
    // converged members of one honest relay show the same live-head SAS
    expect(sa.safetyFingerprint()).toBe(sb.safetyFingerprint());
    expect(sa.safetySeq()).toBe(sb.safetySeq()); expect(sa.safetySeq()).toBe(String(roomOf(sa).head.seq));
    // Bob's ordinary op, cross-delivered with correct chain position: no alert (control)
    expect(alice.alerts()).toEqual([]);
    expect(bob.alerts()).toEqual([]);
  });
});
