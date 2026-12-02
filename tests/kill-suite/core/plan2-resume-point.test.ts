// SPEC 4.3 item 4 / 5.6: a device served plan 2 whose checkpoint is the relay head (empty tail) takes the checkpoint
// header as its chain head; the high-water mark must follow, or the next start throws the saved resume point away
// (load keeps "applied" only when it is <= the HWM) and the device re-downloads the whole checkpoint (plan 2 again).
// KILL-05 on CI: Bob's recycled Worker rejoined with head 0 and imported the 2,502-doc bundle: 11.4 MiB, hydrated 0.
import { describe, expect, it, vi } from "vitest";
import { DocSet } from "../../../packages/core/src/doc/docs.js";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";
import type { RelayLike } from "../harness/transport.js";

type Room = { head: { seq: bigint }; hwm: { seq: bigint }; plan: number; commitCheckpoint(): Promise<boolean>; coversSeq: bigint; o: { compactSeqs?: number } };
const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };
const roomOf = (s: unknown) => (s as { room: Room }).room;

describe("plan 2 resume point", () => {
  for (const tailEdits of [0, 3]) {
    it(`joined by checkpoint, ${tailEdits} entries after it: restart resumes at the head with plan 1`, async () => {
      const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
      const alice = makePeer(relay, clock, 501 + tailEdits, { name: "alice" });
      const sa = await alice.engine.createShare("notes/plan.md", "note");
      await clock.advance(100);
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/plan.md", ea);
      const ra = roomOf(sa);
      for (let i = 0; i < 20; i++) { type(ea, ba, `line ${i}\n`); await clock.advance(30); }
      ra.o.compactSeqs = 1;
      expect(await ra.commitCheckpoint()).toBe(true);
      ra.o.compactSeqs = 1e9;
      await clock.advance(200);
      for (let i = 0; i < tailEdits; i++) { type(ea, ba, `tail ${i}\n`); await clock.advance(30); }
      await clock.advance(500);
      const bob = makePeer(relay, clock, 551 + tailEdits, { name: "bob" });
      const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md");
      await clock.advance(2000);
      const rb = roomOf(sb);
      expect(sb.state).toBe("live");
      expect(rb.plan).toBe(2);
      const head = rb.head.seq;
      expect(head).toBe(ra.head.seq);
      expect(rb.hwm.seq, "HWM follows the head the checkpoint gave").toBe(head);
      await bob.engine.dispose();
      const bob2 = makePeer(relay, clock, 561 + tailEdits, { name: "bob", keys: bob.keys, store: bob.store });
      await bob2.engine.resume(); await clock.advance(2000);
      const s2 = bob2.engine.shares()[0]!;
      const r2 = roomOf(s2);
      expect(s2.state).toBe("live");
      expect(r2.plan, "restart resumes from the saved point").toBe(1);
      expect(r2.head.seq).toBe(head);
      expect(bob2.alerts()).toEqual([]);
      expect((await s2.read("b/plan.md")).text).toBe(ea.text());
    });
  }

  // design-gate C23/C24/U9 on cee7ed5: the head, the HWM and the saved "applied" point pass covers_seq only once the
  // checkpoint is in. A device whose checkpoint download fails must not go live on empty docs, and must not save a
  // resume point past the checkpoint it never imported: its next start is served plan 2 again and rebuilds the share.
  for (const tailEdits of [0, 3]) {
    it(`checkpoint download fails, ${tailEdits} entries after it: not live, nothing saved past it, restart rebuilds`, async () => {
      const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
      const alice = makePeer(relay, clock, 701 + tailEdits, { name: "alice" });
      const sa = await alice.engine.createShare("notes/plan.md", "note");
      await clock.advance(100);
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/plan.md", ea);
      const ra = roomOf(sa);
      for (let i = 0; i < 20; i++) { type(ea, ba, `line ${i}\n`); await clock.advance(30); }
      ra.o.compactSeqs = 1;
      expect(await ra.commitCheckpoint()).toBe(true);
      ra.o.compactSeqs = 1e9;
      await clock.advance(200);
      for (let i = 0; i < tailEdits; i++) { type(ea, ba, `tail ${i}\n`); await clock.advance(30); }
      await clock.advance(500);
      let failCkpt = true;
      const flaky: RelayLike = {
        connect: (r) => relay.connect(r),
        http: async (req) => (failCkpt && req.method === "GET" && /\/checkpoints\//.test(req.url) ? { status: 500, headers: {}, body: new Uint8Array(0) } : relay.http(req)),
      };
      const bob = makePeer(flaky as MemRelay, clock, 751 + tailEdits, { name: "bob" });
      const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md");
      await clock.advance(2000);
      const rb = roomOf(sb);
      expect(rb.plan).toBe(2);
      expect(sb.state, "a share without its checkpoint is not live").not.toBe("live");
      expect(rb.hwm.seq < ra.coversSeq, `HWM ${rb.hwm.seq} stays below the unimported checkpoint ${ra.coversSeq}`).toBe(true);
      await bob.engine.dispose();
      failCkpt = false;
      const bob2 = makePeer(flaky as MemRelay, clock, 761 + tailEdits, { name: "bob", keys: bob.keys, store: bob.store });
      await bob2.engine.resume(); await clock.advance(2000);
      const s2 = bob2.engine.shares()[0]!;
      expect(roomOf(s2).plan, "the next start is served the checkpoint again").toBe(2);
      expect(s2.state).toBe("live");
      expect((await s2.read("b/plan.md")).text).toBe(ea.text());
    });
  }

  // design-gate C12/U2 on a12185f: a checkpoint doc whose import fails (a trap, or any other error) leaves the share
  // without its state before covers_seq. Before: the error was alerted and run() still returned true, so the share went
  // live, flushed the tail onto the incomplete docs and saved its HWM past covers_seq. After: a non-trap error detaches
  // (as a failed download does); a trap reaches the window and the share waits for the next Worker, not live.
  for (const kind of ["error", "trap"] as const) {
    it(`checkpoint doc import ${kind}: not live, HWM stays below covers_seq`, async () => {
      const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
      const alice = makePeer(relay, clock, 801 + (kind === "trap" ? 1 : 0), { name: "alice" });
      const sa = await alice.engine.createShare("notes/plan.md", "note");
      await clock.advance(100);
      const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/plan.md", ea);
      const ra = roomOf(sa);
      for (let i = 0; i < 20; i++) { type(ea, ba, `line ${i}\n`); await clock.advance(30); }
      ra.o.compactSeqs = 1;
      expect(await ra.commitCheckpoint()).toBe(true);
      ra.o.compactSeqs = 1e9;
      await clock.advance(200);
      for (let i = 0; i < 3; i++) { type(ea, ba, `tail ${i}\n`); await clock.advance(30); }
      await clock.advance(500);
      const spy = vi.spyOn(DocSet.prototype, "importSnapshot").mockImplementation(() => { throw kind === "trap" ? new WebAssembly.RuntimeError("unreachable") : new Error("checkpoint doc import failed"); });
      try {
        const bob = makePeer(relay, clock, 851 + (kind === "trap" ? 1 : 0), { name: "bob" });
        const sb = await bob.engine.mountShare(await sa.makeLink(3), "b/plan.md").catch(() => null);
        await clock.advance(2000);
        const s = sb ?? bob.engine.shares()[0];
        if (s) {
          const rb = roomOf(s);
          expect(rb.plan).toBe(2);
          expect(s.state, "a share whose checkpoint did not import is not live").not.toBe("live");
          expect(rb.hwm.seq < ra.coversSeq, `HWM ${rb.hwm.seq} stays below covers_seq ${ra.coversSeq}`).toBe(true);
        }
        expect(spy).toHaveBeenCalled();
      } finally { spy.mockRestore(); }
    });
  }
});
