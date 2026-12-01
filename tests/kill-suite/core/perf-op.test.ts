// Per-op CPU of a local edit on the writing host (driver 19:58: ~8 ms per single-char op, 1,000 edits = 8.1 s).
// Measured on this thread with the in-process relay's own time taken out, so the number is what the host pays:
// Loro commit, outbox store, seal, sign. Keystroke cadence (each edit its own task) and a tight burst.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

const cpuUs = (): number => { const p = process as unknown as { threadCpuUsage?: () => { user: number; system: number } }; const u = (p.threadCpuUsage ?? process.cpuUsage)(); return u.user + u.system; };

async function host() {
  const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
  let relayUs = 0;
  const inner = (relay as unknown as { onFrame: (...a: unknown[]) => unknown }).onFrame.bind(relay) as (...a: unknown[]) => unknown;
  (relay as unknown as { onFrame: (...a: unknown[]) => unknown }).onFrame = (...args: unknown[]) => { const t = cpuUs(); try { return inner(...args); } finally { relayUs += cpuUs() - t; } };
  const a = makePeer(relay, clock, 71);
  const sa = await a.engine.createShare("notes/perf.md", "note");
  await clock.advance(100);
  const ea = new MemEditor(new Uint8Array(16), "");
  const ba = await sa.bind("notes/perf.md", ea);
  const seed = "lorem ipsum dolor sit amet\n".repeat(1900);   // ~50 KB note
  ba.local([{ from: 0, to: 0, insert: seed }]); ea.doc = seed;
  await clock.advance(2000);
  return { clock, a, ba, ea, relayUs: () => relayUs };
}

describe("per-op CPU on the writing host", () => {
  it("keystroke cadence: 1,000 single-char edits, one per 16 ms frame, mean <= 1.25 ms per edit", async () => {
    const { clock, ba, ea, relayUs } = await host();
    for (let i = 0; i < 50; i++) { ba.local([{ from: 100 + i, to: 100 + i, insert: "w" }]); await clock.advance(16); }   // warm JIT and caches
    const r0 = relayUs(), c0 = cpuUs(), t0 = performance.now();
    for (let i = 0; i < 1000; i++) { const at = 200 + i; ba.local([{ from: at, to: at, insert: "x" }]); ea.doc = ea.doc.slice(0, at) + "x" + ea.doc.slice(at); await clock.advance(16); }
    const us = (cpuUs() - c0 - (relayUs() - r0)) / 1000;
    console.log(`keystroke cadence: ${us.toFixed(0)} us CPU per edit (host), wall ${((performance.now() - t0) / 1000).toFixed(2)} ms per edit incl. relay`);
    expect(us).toBeLessThanOrEqual(1250);
  });
  it("tight burst: 1,000 edits in one task, mean <= 0.8 ms per edit until the outbox drains", async () => {
    const { clock, a, ba, ea, relayUs } = await host();
    const r0 = relayUs(), c0 = cpuUs();
    for (let i = 0; i < 1000; i++) { const at = 200 + i; ba.local([{ from: at, to: at, insert: "y" }]); ea.doc = ea.doc.slice(0, at) + "y" + ea.doc.slice(at); }
    await clock.advance(3000);
    const us = (cpuUs() - c0 - (relayUs() - r0)) / 1000;
    console.log(`tight burst: ${us.toFixed(0)} us CPU per edit (host)`);
    expect(us).toBeLessThanOrEqual(800);
    expect(a.alerts()).toEqual([]);
  });
});
