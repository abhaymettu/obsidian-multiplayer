// P0-3 tail recovery: a relay that loses its newest acked rows but keeps the same chain at its head
// is repaired by a client that still holds the tail. A changed head hash remains equivocation.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer } from "../harness/index.js";

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

function rollbackTail(relay: MemRelay, roomB64u: string, n: number, tamper = false) {
  const room = relay.rooms.get(roomB64u)!;
  for (let i = 0; i < n; i++) {
    const row = room.log.pop();
    if (!row) throw new Error("log too short");
    room.chainAt.delete(row.seq);
    if (row.opId) room.opIds.delete(hex(row.opId));
  }
  const tail = room.log.at(-1);
  room.headSeq = tail?.seq ?? 0n;
  room.headHash = tail?.chainHash.slice() ?? new Uint8Array(32);
  if (tamper) room.headHash[0]! ^= 0xff;
}

async function setup() {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const a = makePeer(relay, clock, 131);
  const sa = await a.engine.createShare("v/p", "folder");
  await clock.advance(100);
  for (let i = 0; i < 3; i++) {
    await sa.agentEdit("v/p/x.md", [], { newText: `tail ${i}\n` }, "direct");
    await clock.advance(150);
  }
  const room = (sa as unknown as { room: { roomB64u: string } }).room;
  return { clock, relay, a, sa, roomB64u: room.roomB64u };
}

describe("relay tail recovery", () => {
  it("re-uploads a lost matching tail instead of detaching", async () => {
    const { clock, relay, a, sa, roomB64u } = await setup();
    const before = relay.rooms.get(roomB64u)!.log.length;
    rollbackTail(relay, roomB64u, 3);
    for (const s of [...a.transport.sockets]) s.close(1006);
    await clock.advance(1000);
    expect(a.alerts()).not.toContain("ERR_RELAY_ROLLBACK");
    expect(a.alerts()).not.toContain("ERR_RELAY_EQUIVOCATION");
    expect(relay.rooms.get(roomB64u)!.log.length).toBe(before);
    const r = await sa.read("v/p/x.md");
    expect(r.text).toContain("tail 2");
  });

  it("re-uploads entries signed by another member without changing their bytes", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 141), b = makePeer(relay, clock, 142);
    const sa = await a.engine.createShare("v/p", "folder");
    await clock.advance(100);
    await sa.agentEdit("v/p/x.md", [], { newText: "" }, "direct");
    await clock.advance(100);
    const sb = await b.engine.mountShare(await sa.makeLink(3), "b/p");
    await clock.advance(300);
    for (let i = 0; i < 2; i++) {
      const v = await sb.read("b/p/x.md");
      await sb.agentEdit("b/p/x.md", v.version, { newText: `${v.text}bob ${i}\n` }, "direct");
      await clock.advance(150);
    }
    const roomB64u = (sa as unknown as { room: { roomB64u: string } }).room.roomB64u;
    const before = relay.rooms.get(roomB64u)!.log.length;
    b.transport.offline = true; for (const s of [...b.transport.sockets]) s.close(1006);
    rollbackTail(relay, roomB64u, 2);
    for (const s of [...a.transport.sockets]) s.close(1006);
    await clock.advance(1500);
    expect(a.alerts()).not.toContain("ERR_RELAY_ROLLBACK");
    expect(relay.rooms.get(roomB64u)!.log.length).toBe(before);
    // Bob comes back after Alice's repair: both devices converge on the cross-member tail.
    b.transport.offline = false; await b.engine.resume();
    while ((sb.state as string) !== "live") await clock.advance(50);
    await clock.advance(1000);
    const ta = await sa.read("v/p/x.md"), tb = await sb.read("b/p/x.md");
    expect(tb.text).toBe(ta.text);
    expect(tb.text).toContain("bob 1");
  });

  it("still detaches when the relay head hash at that seq was tampered with", async () => {
    const { clock, relay, a, roomB64u } = await setup();
    rollbackTail(relay, roomB64u, 3, true);
    for (const s of [...a.transport.sockets]) s.close(1006);
    await clock.advance(1000);
    expect(a.alerts().some((x) => x === "ERR_RELAY_EQUIVOCATION" || x === "ERR_RELAY_ROLLBACK")).toBe(true);
  });
});
