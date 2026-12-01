// Carbon S2 (SPEC 5.10): one EPOCH_ROTATE revoking two caps. Every revoked cap is left out of the wraps (the record
// with a wrap for a revoked cap is BAD_FRAME at the relay), both revoked members lose the room, the rest move on.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

type Room = { o: { me: { capId: Uint8Array }; keyring: Map<number, Uint8Array> }; curEpoch: number };
const roomOf = (s: unknown) => (s as { room: Room }).room;

describe("batch revocation", () => {
  it("rotateWith([capB, capC]) is accepted; Bob and Carol cut off, Dave keeps editing at the new epoch", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 701), bob = makePeer(relay, clock, 702), carol = makePeer(relay, clock, 703), dave = makePeer(relay, clock, 704);
    const sa = await alice.engine.createShare("n/plan.md", "note");
    await clock.advance(100);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/plan.md", ea);
    ba.local([{ from: 0, to: 0, insert: "hello\n" }]); ea.doc += "hello\n";
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md");
    const sc = await carol.engine.mountShare(await sa.makeLink(3), "c/plan.md");
    const sd = await dave.engine.mountShare(await sa.makeLink(3), "d/plan.md");
    await clock.advance(300);
    for (const s of [sb, sc, sd]) expect(s.state).toBe("live");
    const rk = relay.room(sa.roomIdB64u)!; const e0 = rk.curEpoch;
    const errs0 = relay.stats.errors.length;
    const bSock = bob.transport.sockets.at(-1)!, cSock = carol.transport.sockets.at(-1)!, dSock = dave.transport.sockets.at(-1)!;
    // capB > capC or not: the engine must accept any input order
    await (sa as unknown as { rotateWith(r: Uint8Array[]): Promise<void> }).rotateWith([roomOf(sc).o.me.capId, roomOf(sb).o.me.capId]);
    await clock.advance(300);
    expect(relay.stats.errors.slice(errs0).map((e) => e.code)).not.toContain(5);
    expect(rk.curEpoch).toBe(e0 + 1);
    expect(bSock.open).toBe(false); expect(cSock.open).toBe(false); expect(dSock.open).toBe(true);
    expect(roomOf(sd).curEpoch).toBe(e0 + 1);
    expect(roomOf(sd).o.keyring.has(e0 + 1)).toBe(true);
    expect(roomOf(sb).o.keyring.has(e0 + 1)).toBe(false); expect(roomOf(sc).o.keyring.has(e0 + 1)).toBe(false);
    expect(bob.alerts()).toContain("REVOKED"); expect(carol.alerts()).toContain("REVOKED");
    expect(sb.state).toBe("detached"); expect(sc.state).toBe("detached"); expect(sd.state).toBe("live");
    const ed = new MemEditor(new Uint8Array(16)); const bd = await sd.bind("d/plan.md", ed);
    bd.local([{ from: ed.doc.length, to: ed.doc.length, insert: "dave\n" }]); ed.doc += "dave\n";
    await clock.advance(300);
    expect(ea.text()).toBe("hello\ndave\n");
  });
});
