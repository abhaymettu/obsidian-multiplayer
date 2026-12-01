// AKILL-04 core half (UNIFIED-SPEC 6.3): peer bound, AINV-05 counters, WASM ceiling. The agent half (governor stop of
// agent-peer, temp files, echo, lease) is tests/kill-suite/agent (BUILD-4). Mutants in akill-mutants.test.ts.
import "../../../packages/core/src/worker/wasm-probe.js";   // before Loro loads: reads its memory.buffer
import { describe, expect, it } from "vitest";
import { peerBound, swarmLoop } from "./arms/akill-04.js";

describe("AKILL-04 peer bound, swarm counters, WASM (core)", () => {
  it("25,000 agentEdit calls on Spec.md: <= 25 distinct peers, a lone agent never trips, WASM <= 32 MiB", async () => {
    const r = await peerBound();
    console.log("akill-04 peers", JSON.stringify(r));
    for (const p of r.peers) expect(p).toBeLessThanOrEqual(25);
    expect(r.loneAgentTrips).toBe(0);
    expect(r.same).toBe(true);
    expect(r.phoneSame).toBe(true);
    expect(r.phoneWasmMiB).toBeGreaterThan(0);
    expect(r.phoneWasmMiB).toBeLessThanOrEqual(32);   // mobile memory.buffer.byteLength, the phone's own Worker
  }, 600000);
  it("20 agents ping-pong on Loop.md: ERR_AGENT_LOOP at <= 20 consecutive agent entries, 0 agent writes after, Alice syncs", async () => {
    const r = await swarmLoop();
    console.log("akill-04 loop", JSON.stringify(r));
    expect(r.maxRun).toBeLessThanOrEqual(20);
    expect(r.agentAfterTrip).toBe(0);
    for (const n of r.loopAlerts) expect(n).toBeGreaterThanOrEqual(1);
    expect(r.refused).toBeGreaterThan(0);
    expect(r.aliceOnBob).toBe(true);
  }, 600000);
});
