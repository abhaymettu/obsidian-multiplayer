// Design-gate U1 (0.1.2): the "op" event had no time, so the plugin stamped each op with the time it arrived. Ops a
// device catches up after hours offline then read as "just now" and Rollback's time windows picked the wrong range.
// Pass: every op event carries the relay's sequencing time (ms), also for ops caught up after a restart.
import { describe, expect, it } from "vitest";
import { FakeClock, makePeer, MemEditor, MemRelay } from "../harness/index.js";

const type = (ed: MemEditor, b: { local(d: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };

describe("U1 op events carry the sequencing time", () => {
  it("ops caught up two hours later keep the time they were sequenced", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const alice = makePeer(relay, clock, 871, { name: "alice" }), bob = makePeer(relay, clock, 872, { name: "bob" });
    const sa = await alice.engine.createShare("notes/t.md", "note"); await clock.advance(100);
    await bob.engine.mountShare(await sa.makeLink(3), "b/t.md"); await clock.advance(500);
    const live: Array<{ tsMs?: number }> = [];
    bob.engine.on("op", (e) => { if (e.type === "op") live.push(e.op as { tsMs?: number }); });
    const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("notes/t.md", ea);
    const t0 = clock.now();
    type(ea, ba, "live "); await clock.advance(500);
    expect(live.length).toBeGreaterThan(0);
    for (const op of live) expect(op.tsMs).toBeGreaterThanOrEqual(t0), expect(op.tsMs!).toBeLessThanOrEqual(t0 + 500);
    await bob.engine.dispose();
    const t1 = clock.now();
    type(ea, ba, "while bob is away"); await clock.advance(500);
    await clock.advance(2 * 3600_000);
    const bob2 = makePeer(relay, clock, 873, { name: "bob", keys: bob.keys, store: bob.store });
    const caught: Array<{ tsMs?: number }> = [];
    bob2.engine.on("op", (e) => { if (e.type === "op") caught.push(e.op as { tsMs?: number }); });
    await bob2.engine.resume(); await clock.advance(1500);
    expect(caught.length).toBeGreaterThan(0);
    for (const op of caught) expect(op.tsMs).toBeGreaterThanOrEqual(t1), expect(op.tsMs!).toBeLessThanOrEqual(t1 + 500);
  });
});
