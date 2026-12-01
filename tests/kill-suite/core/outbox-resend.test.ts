// SPEC 4.4 outbox: an op that ever left the device is resent under its own op_id after a reconnect, never merged into
// a new op (design-gate C17). Before: AUTH_OK cleared `sent`, coalesceOutbox treated the unacked ops as unsent and
// merged them under a fresh op_id, so the relay's (room, op_id) dedup missed and the log held the edit twice.
import { describe, expect, it } from "vitest";
import * as W from "../../../packages/core/src/wire/index.js";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };

describe("outbox resend after reconnect", () => {
  it("3 sent, unacked ops of one doc are resent with their op_ids: relay log holds 3 OP_DELTAs, 0 coalesced", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 811, { name: "alice" });
    const sa = await a.engine.createShare("notes/a.md", "note"); await clock.advance(200);
    const ed = new MemEditor(new Uint8Array(16)); const b = await sa.bind("notes/a.md", ed); await clock.advance(200);
    const room = relay.room(sa.roomIdB64u)!;
    const before = room.log.filter((r) => r.entryType === W.FT.OP_DELTA).length;
    relay.outFilter = (_c, _r, f) => (W.decodeFrame(f).type === W.FT.OP_ACK ? [] : [f]);   // acks lost on the way back
    for (const s of ["one ", "two ", "three "]) { type(ed, b, s); await clock.advance(30); }
    await clock.advance(200);
    expect(room.log.filter((r) => r.entryType === W.FT.OP_DELTA).length - before).toBe(3);
    relay.outFilter = (_c, _r, f) => [f];
    a.transport.sockets.at(-1)!.close(1000);
    await clock.advance(10_000);
    const r = (sa as unknown as { room: { stats: { coalesced: number }; outbox: unknown[] } }).room;
    expect(r.stats.coalesced).toBe(0);
    expect(room.log.filter((x) => x.entryType === W.FT.OP_DELTA).length - before).toBe(3);   // before: 4
    expect(r.outbox.length).toBe(0);
  });
});
