// A hard kill inside the 1 s docs-persist debounce (a crashed app, or the Worker the decode watchdog terminates,
// SPEC 4.3 item 5) must lose nothing: remote ops resync from the chain point the persisted docs cover, our own acked
// ops come back from the relay without a peer-id alert, and unacked ops come back from the outbox.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, crashPeer, MemEditor, Gate } from "../harness/index.js";

async function pair() {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const a = makePeer(relay, clock, 41, { gate: new Gate() }), b = makePeer(relay, clock, 42, { gate: new Gate() });
  const sa = await a.engine.createShare("n/x.md", "note"); await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16)); const ba = await sa.bind("n/x.md", ea);
  ba.local([{ from: 0, to: 0, insert: "base" }]); ea.doc = "base"; await clock.advance(2000);
  const sb = await b.engine.mountShare(await sa.makeLink(3), "m/x.md"); await clock.advance(2000);
  return { clock, relay, a, b, sa, sb, ea, ba };
}
const text = async (p: { engine: { shares(): Array<{ read(p: string): Promise<{ text: string }> }> } }, path: string) => (await p.engine.shares()[0]!.read(path)).text;

describe("crash inside the persist debounce", () => {
  it("remote ops received just before a hard kill are not lost", async () => {
    const { clock, relay, b, ea, ba } = await pair();
    ba.local([{ from: 4, to: 4, insert: " +alice" }]); ea.doc = "base +alice";
    await clock.advance(50);
    expect(await text(b, "m/x.md")).toBe("base +alice");
    const b2 = await crashPeer(b, relay, clock, 43);
    await clock.advance(2000);
    expect(await text(b2, "m/x.md")).toBe("base +alice");
    expect(b2.alerts()).toEqual([]);
  });
  it("own acked ops come back without a peer-id collision; unacked ones from the outbox", async () => {
    const { clock, relay, a, b } = await pair();
    const eb = new MemEditor(new Uint8Array(16), "base"); const bb = await b.engine.shares()[0]!.bind("m/x.md", eb);
    bb.local([{ from: 0, to: 0, insert: "acked " }]); eb.doc = "acked base";
    await clock.advance(50);                       // sent and acked, docs not yet persisted
    b.transport.offline = true; for (const s of b.transport.sockets) s.close(1006); await clock.advance(10);
    bb.local([{ from: 0, to: 0, insert: "queued " }]); eb.doc = "queued acked base";
    await clock.advance(50);                       // in the outbox only
    const b2 = await crashPeer(b, relay, clock, 44);
    await clock.advance(3000);
    expect(await text(b2, "m/x.md")).toBe("queued acked base");
    expect(await text(a, "n/x.md")).toBe("queued acked base");
    expect(b2.alerts()).toEqual([]);
    // the restarted device keeps typing and both sides still converge
    const eb2 = new MemEditor(new Uint8Array(16), "queued acked base"); const bb2 = await b2.engine.shares()[0]!.bind("m/x.md", eb2);
    bb2.local([{ from: 0, to: 0, insert: "more " }]); await clock.advance(500);
    expect(await text(a, "n/x.md")).toBe("more queued acked base");
    expect(a.alerts()).toEqual([]);
  });
});
