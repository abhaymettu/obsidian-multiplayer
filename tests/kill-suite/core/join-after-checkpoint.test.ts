// SPEC 5.19 / 4.4: a cold joiner served plan 2 (verified checkpoint) gets CAP_CERTS for the checkpoint author before
// SYNC_CHECKPOINT, so it verifies the header and goes live with 0 alerts. Regression: the relay sent caps only for
// the authors of entries after the checkpoint, so a quiet room made the joiner detach with ERR_RELAY_EQUIVOCATION.
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

type Room = { head: { seq: bigint }; commitCheckpoint(): Promise<boolean>; coversSeq: bigint; o: { compactSeqs?: number } };
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };

describe("join after checkpoint", () => {
  for (const tailEdits of [0, 3]) {
    it(`cold joiner after a verified checkpoint, ${tailEdits} entries after it: live, 0 alerts, same text`, async () => {
      const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
      const alice = makePeer(relay, clock, 401 + tailEdits, { name: "alice" });
      const sa = await alice.engine.createShare("notes/plan.md", "note");
      await clock.advance(100);
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/plan.md", ea);
      const ra = (sa as unknown as { room: Room }).room;
      for (let i = 0; i < 20; i++) { type(ea, ba, `line ${i}\n`); await clock.advance(30); }
      ra.o.compactSeqs = 1;
      expect(await ra.commitCheckpoint()).toBe(true);
      ra.o.compactSeqs = 1e9;
      await clock.advance(200);
      for (let i = 0; i < tailEdits; i++) { type(ea, ba, `tail ${i}\n`); await clock.advance(30); }
      await clock.advance(500);
      const bob = makePeer(relay, clock, 451 + tailEdits, { name: "bob" });
      const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md");
      await clock.advance(2000);
      expect(bob.alerts()).toEqual([]);
      expect(sb.state).toBe("live");
      expect((await sb.read("b/plan.md")).text).toBe(ea.text());
    });
  }
});
