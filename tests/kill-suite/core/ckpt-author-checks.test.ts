// SPEC 5.11 / 5.3 / ADR-08, design-gate reader 5: a SYNC_CHECKPOINT header is checked like an op author: room_id must be
// this room, the author's chain must not hold a cert revoked at or before covers_seq, and h.epoch must not be below the
// author's min_epoch. Before: only the signature and role were checked, so a header signed for another room, by a
// revoked writer, or under an epoch below min_epoch was kept for attest (live) or fetched and imported (join).
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";
import * as W from "../../../packages/core/src/wire/index.js";
import * as C from "../../../packages/core/src/crypto/index.js";

type Room = { head: { seq: bigint; hash: Uint8Array }; curEpoch: number; o: { roomId: Uint8Array; me: { capId: Uint8Array; seed: Uint8Array } }; liveHeaders: Map<string, unknown>; onSyncCheckpoint(f: W.Frame): Promise<void> };
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };
const room = (s: unknown) => (s as { room: Room }).room;

describe("checkpoint header author checks (reader 5)", () => {
  for (const arm of ["other room", "revoked author", "below min_epoch", "control"] as const) it(`live header: ${arm}`, async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 861, { name: "alice" }), bob = makePeer(relay, clock, 862, { name: "bob" }), mal = makePeer(relay, clock, 863, { name: "mallory" });
    const sa = await alice.engine.createShare("notes/k.md", "note"); await clock.advance(100);
    const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/k.md");
    const sm = await mal.engine.mountShare(await sa.makeLink(3), "m/k.md"); await clock.advance(500);
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/k.md", ea);
    for (let i = 0; i < 4; i++) { type(ea, ba, `a${i} `); await clock.advance(50); }
    await clock.advance(500);
    const rb = room(sb), rm = room(sm), ra = room(sa);
    let signer = ra.o.me;
    if (arm === "revoked author") { signer = { capId: rm.o.me.capId, seed: rm.o.me.seed }; await (rb as unknown as { queryCaps(c: Uint8Array[]): Promise<unknown> }).queryCaps([signer.capId]); await sa.revoke(signer.capId); await clock.advance(500); }
    if (arm === "below min_epoch") {                               // Dave's cert: min_epoch = the epoch after a rotation
      await sa.rotate(); await clock.advance(500);
      const dave = makePeer(relay, clock, 864, { name: "dave" }); const sd = await dave.engine.mountShare(await sa.makeLink(3), "d/k.md"); await clock.advance(500);
      signer = room(sd).o.me; await (rb as unknown as { queryCaps(c: Uint8Array[]): Promise<unknown> }).queryCaps([signer.capId]); await clock.advance(100);
    }
    const h: W.CheckpointHeader = {
      epoch: arm === "below min_epoch" ? rb.curEpoch - 1 : rb.curEpoch, roomId: arm === "other room" ? new Uint8Array(32).fill(7) : rb.o.roomId,
      checkpointId: new Uint8Array(16).fill(1), prevCheckpointId: new Uint8Array(16), coversSeq: rb.head.seq, coversChainHash: rb.head.hash,
      keyedStateDigest: new Uint8Array(32), blobId: new Uint8Array(16).fill(2), blobSha256: new Uint8Array(32), blobLen: 0n, authorCapId: signer.capId,
    };
    const header = W.encodeCkptHeader(h);
    await rb.onSyncCheckpoint({ type: W.FT.SYNC_CHECKPOINT, epoch: rb.curEpoch, requestId: 0, body: W.encodeSyncCheckpoint({ status: 1, header, authorSig: C.signCkptHeader(signer.seed, header) }) });
    await clock.advance(100);
    if (arm === "control") { expect(bob.alerts()).toEqual([]); expect(rb.liveHeaders.size).toBe(1); }
    else { expect(rb.liveHeaders.size).toBe(0); expect(bob.alerts()).toContain("ERR_RELAY_EQUIVOCATION"); }
  });
});
