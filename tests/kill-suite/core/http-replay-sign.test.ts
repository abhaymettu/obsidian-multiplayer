// The relay refuses an HTTP signature it has seen (signature over method, path, body hash and the second; ed25519 is
// deterministic), so a second request for one path inside one second must carry another second. Two ways it went wrong:
// - a Worker that replaced another asked for the checkpoint the last one fetched in the same second: 401 REPLAY, the
//   share detached (lane CI 46910456089, attest-trap-dispute: "checkpoint blob status 401");
// - the fix that waited for the next second on the engine clock hung every test on a FakeClock that does not advance
//   (KILL-10 and its mutants: 120 s timeouts in the same run).
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemRelay } from "../harness/index.js";

type Room = { roomB64u: string; signedAt: Map<string, bigint>; http(method: "GET", path: string, body: Uint8Array): Promise<{ status: number }> };
const roomOf = (s: unknown) => (s as { room: Room }).room;
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<"hung">((r) => setTimeout(() => r("hung"), ms))]);

describe("HTTP signing inside one second", () => {
  it("same path twice in one second on a clock that does not move: both answered, neither refused as a replay", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 801, { name: "alice" });
    const sa = await alice.engine.createShare("notes/a.md", "note");
    await clock.advance(100);
    const room = roomOf(sa);
    const path = `/v1/rooms/${room.roomB64u}/checkpoints/AAAAAAAAAAAAAAAAAAAAAA`;
    const r1 = await within(room.http("GET", path, new Uint8Array(0)), 2000);
    const r2 = await within(room.http("GET", path, new Uint8Array(0)), 2000);
    expect(r1, "first request").not.toBe("hung");
    expect(r2, "second request in the same second").not.toBe("hung");
    expect((r1 as { status: number }).status).toBe(404);
    expect((r2 as { status: number }).status).toBe(404);
  });

  it("a replaced Worker (no record of the last one's signatures) asks for the same path in the same second", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 802, { name: "alice" });
    const sa = await alice.engine.createShare("notes/b.md", "note");
    await clock.advance(100);
    const room = roomOf(sa);
    const path = `/v1/rooms/${room.roomB64u}/checkpoints/AAAAAAAAAAAAAAAAAAAAAA`;
    expect((await room.http("GET", path, new Uint8Array(0))).status).toBe(404);
    room.signedAt.clear();                                       // the next Worker starts with none
    const r = await within(room.http("GET", path, new Uint8Array(0)), 2000);
    expect(r).not.toBe("hung");
    expect((r as { status: number }).status, "not refused as a replay").toBe(404);
  });
});
