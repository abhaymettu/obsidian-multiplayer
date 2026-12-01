// SPEC 5.10, ADR-08/09, design-gate R2: a rotation wraps the new key to every cap whose chain holds no revoked cert.
// Before: rotateWith filtered only against the rotation's own revoked list and CAP_QUERY (client cache and relay)
// only against the leaf, so after Alice revoked her delegated ADMIN Dan, the next plain rotation still wrapped the new
// epoch key to Eve, whom Dan had invited. After: the whole chain is checked against every revocation so far.
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemRelay } from "../harness/index.js";
import * as W from "../../../packages/core/src/wire/index.js";
import * as C from "../../../packages/core/src/crypto/index.js";

type Room = { curEpoch: number; records: Map<number, W.EpochRecord>; o: { me: { capId: Uint8Array } } };
const room = (s: unknown) => (s as { room: Room }).room;

describe("revoked delegated ADMIN (R2)", () => {
  it("after Dan is revoked, a later rotation wraps nothing to Eve (Dan's invitee); Bob still gets his wrap", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 881, { name: "alice" }), dan = makePeer(relay, clock, 882, { name: "dan" });
    const eve = makePeer(relay, clock, 883, { name: "eve" }), bob = makePeer(relay, clock, 884, { name: "bob" });
    const sa = await alice.engine.createShare("notes/d.md", "note"); await clock.advance(100);
    const keysOf = async (p: typeof dan, n: number) => { const sign = new Uint8Array(32).fill(n), kx = new Uint8Array(32).fill(n + 100); await p.keys.set("device:sign", sign); await p.keys.set("device:kx", kx); return { sign: C.edPub(sign), kx: C.xPub(kx) }; };
    const dk = await keysOf(dan, 21), ek = await keysOf(eve, 22);
    const sd = await dan.engine.mountShare(await sa.invite(dk.kx, dk.sign, 4), "d/d.md"); await clock.advance(500);
    const se = await eve.engine.mountShare(await sd.invite(ek.kx, ek.sign, 3), "e/d.md"); await clock.advance(500);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/d.md"); await clock.advance(500);
    const eveCap = room(se).o.me.capId, bobCap = room(sb).o.me.capId;
    await sa.revoke(room(sd).o.me.capId); await clock.advance(500);
    await sa.rotate(); await clock.advance(500);
    const ra = room(sa); const rec = ra.records.get(ra.curEpoch)!;
    expect(rec.wraps.some((w) => w.capId.every((b, i) => b === eveCap[i]))).toBe(false);
    expect(rec.wraps.some((w) => w.capId.every((b, i) => b === bobCap[i]))).toBe(true);
  });
});
