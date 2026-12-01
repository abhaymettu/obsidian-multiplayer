// SPEC 5.10, design-gate plain 2: epoch records form a hash chain (prev_record_hash). Before: the check ran only when
// the record for new_epoch - 1 was in memory, so a relay that withheld record e+1 (and its revocations) and served e+2
// moved a client two epochs ahead with no alert. After: the record tip (epoch, hash) persists with the room, a record
// above it must be exactly tip + 1 and name the tip's hash; records at or below it (a replay after restart) are skipped.
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";
import { cryptoRng } from "../harness/rng.js";
import * as W from "../../../packages/core/src/wire/index.js";
import * as C from "../../../packages/core/src/crypto/index.js";

type Room = { head: { seq: bigint; hash: Uint8Array }; curEpoch: number; lastRecordHash: Uint8Array; o: { roomId: Uint8Array; me: { seed: Uint8Array }; keyring: Map<number, Uint8Array> }; applyRecord(e: W.SequencedEntry): Promise<void> };
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };
const room = (s: unknown) => (s as { room: Room }).room;

async function world(seed: number) {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const alice = makePeer(relay, clock, seed, { name: "alice" }), bob = makePeer(relay, clock, seed + 1, { name: "bob" });
  const sa = await alice.engine.createShare("notes/r.md", "note"); await clock.advance(100);
  const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/r.md"); await clock.advance(500);
  const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/r.md", ea);
  type(ea, ba, "x "); await clock.advance(300);
  return { clock, relay, alice, bob, sa, sb };
}

describe("epoch record chain (plain 2)", () => {
  for (const withheld of [true, false]) it(`${withheld ? "a withheld record e+1 before e+2 detaches" : "control: e+1 then e+2 applies"}`, async () => {
    const { bob, sa, sb } = await world(871 + Number(withheld) * 10);
    const ra = room(sa), rb = room(sb); const cur = rb.curEpoch;
    const k1 = new Uint8Array(32).fill(11), k2 = new Uint8Array(32).fill(12);
    const r1 = C.buildEpochRecord({ roomId: ra.o.roomId, newEpoch: cur + 1, prevRecordHash: ra.lastRecordHash, revoked: [], recipients: [], kNew: k1, kPrev: ra.o.keyring.get(cur)!, issuerSeed: ra.o.me.seed, random: cryptoRng });
    const r2 = C.buildEpochRecord({ roomId: ra.o.roomId, newEpoch: cur + 2, prevRecordHash: C.sha256(r1), revoked: [], recipients: [], kNew: k2, kPrev: k1, issuerSeed: ra.o.me.seed, random: cryptoRng });
    const ent = (entry: Uint8Array, d: bigint): W.SequencedEntry => ({ seq: rb.head.seq + d, prevChainHash: new Uint8Array(32), chainHash: new Uint8Array(32), tsMs: 0n, entryType: W.FT.EPOCH_ROTATE, epoch: cur, entry });
    if (!withheld) await rb.applyRecord(ent(r1, 1n));
    await rb.applyRecord(ent(r2, withheld ? 1n : 2n));
    if (withheld) { expect(bob.alerts()).toContain("ERR_RELAY_EQUIVOCATION"); expect(rb.curEpoch).toBe(cur); }
    else { expect(bob.alerts()).toEqual([]); expect(rb.curEpoch).toBe(cur + 2); }
  });

  it("restart between rotations: the next record chains onto the persisted tip, no alert", async () => {
    const { clock, relay, bob, sa, sb } = await world(901);
    await sa.rotate(); await clock.advance(500);
    const e1 = room(sb).curEpoch;
    await bob.engine.dispose();
    const bob2 = makePeer(relay, clock, 903, { name: "bob", keys: bob.keys, store: bob.store });
    await bob2.engine.resume(); await clock.advance(1000);
    await sa.rotate(); await clock.advance(1000);
    const sb2 = bob2.engine.shares()[0]!;
    expect(room(sb2).curEpoch).toBe(e1 + 1);
    expect(bob2.alerts()).toEqual([]);
    expect(sb2.state).toBe("live");
  });
});
