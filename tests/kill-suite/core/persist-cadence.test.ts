// Under a flood of remote ops the 1 s persist tick re-exported a growing snapshot every second (KILL-12 receiver
// profile: snapshot export 13% of CPU). The persist interval stretches with what the export costs, so exports take
// at most 5% of the time, between 1 s and 5 s; a cheap export keeps the 1 s tick.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

type DocsLike = { snapshots(tag?: string): unknown[] };
type ShareLike = { docs: DocsLike };

async function persists(exportMs: number): Promise<number> {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  const a = makePeer(relay, clock, 91);
  const sa = await a.engine.createShare("notes/p.md", "note"); await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16), ""); const ba = await sa.bind("notes/p.md", ea);
  const docs = (sa as unknown as ShareLike).docs;
  const real = docs.snapshots.bind(docs);
  let n = 0;
  docs.snapshots = (tag?: string) => {
    n++;
    const end = performance.now() + exportMs;
    while (performance.now() < end) { /* an expensive export */ }
    return real(tag);
  };
  for (let i = 0; i < 500; i++) { ba.local([{ from: 0, to: 0, insert: "k" }]); ea.doc = "k" + ea.doc; await clock.advance(20); }
  return n;
}

describe("persist cadence", () => {
  it("a 150 ms export persists every 3 s, not every second; a cheap one keeps the 1 s tick", async () => {
    const slow = await persists(150);
    expect(slow).toBeLessThanOrEqual(5);
    const fast = await persists(0);
    expect(fast).toBeGreaterThanOrEqual(8);
  }, 60_000);
});
