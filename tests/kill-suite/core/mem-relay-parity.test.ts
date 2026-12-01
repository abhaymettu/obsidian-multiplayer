// relay:mem parity with the Rust relay (driver 19:40): Q2 SYNC_REQ off our chain gets SYNC_DONE alone; the client
// does not loop on it. Q3 is covered in rotate-presence.test.ts (ERROR 6, socket open).
import { describe, expect, it } from "vitest";
import * as W from "../../../packages/core/src/wire/index.js";
import { FakeClock, MemRelay, makePeer } from "../harness/index.js";

describe("relay:mem SYNC_REQ since-hash check", () => {
  it("answers a SYNC_REQ whose since_chain_hash is off the chain with SYNC_DONE and no entries", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 81);
    const sa = await a.engine.createShare("vault/p", "folder");
    await clock.advance(100);
    await sa.agentEdit("vault/p/x.md", [], { newText: "x" }, "direct");
    await clock.advance(200);
    const seen: number[] = [];
    relay.outFilter = (_c, _r, f) => { seen.push(W.decodeFrame(f).type); return [f]; };
    const room = (sa as unknown as { room: { send(t: number, b: Uint8Array): number; head: { seq: bigint; hash: Uint8Array } } }).room;
    room.send(W.FT.SYNC_REQ, W.encodeSyncReq({ sinceSeq: 1n, sinceHash: new Uint8Array(32).fill(9) }));
    await clock.advance(50);
    expect(seen).toEqual([W.FT.SYNC_DONE]);
    seen.length = 0;
    room.send(W.FT.SYNC_REQ, W.encodeSyncReq({ sinceSeq: 0n, sinceHash: new Uint8Array(32) }));
    await clock.advance(50);
    expect(seen).toContain(W.FT.OP_BATCH);
    expect(sa.state).toBe("live");
  });

  it("a relay that answers SYNC_DONE ahead of us with no entries detaches us as equivocation after one re-ask", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 91);
    const sa = await a.engine.createShare("vault/q", "folder");
    await clock.advance(100);
    let reqs = 0;
    relay.inTap = (_c, f) => { if (W.decodeFrame(f).type === W.FT.SYNC_REQ) reqs++; };
    // hostile relay: every SYNC_DONE claims a head 5 entries past ours, entries never come
    relay.outFilter = (_c, _r, f) => {
      const fr = W.decodeFrame(f);
      if (fr.type !== W.FT.SYNC_DONE) return [f];
      const d = W.decodeSyncDone(fr.body);
      return [W.encodeFrame(W.FT.SYNC_DONE, fr.epoch, W.encodeSyncDone(d.headSeq + 5n, d.headHash), fr.requestId)];
    };
    await sa.agentEdit("vault/q/y.md", [], { newText: "y" }, "direct");
    await clock.advance(200);
    const room = (sa as unknown as { room: { send(t: number, b: Uint8Array): number; head: { seq: bigint; hash: Uint8Array } } }).room;
    room.send(W.FT.SYNC_REQ, W.encodeSyncReq({ sinceSeq: room.head.seq, sinceHash: room.head.hash }));
    await clock.advance(500);
    expect(a.alerts()).toContain("ERR_RELAY_EQUIVOCATION");
    expect(reqs).toBeLessThanOrEqual(3);
  });
});
