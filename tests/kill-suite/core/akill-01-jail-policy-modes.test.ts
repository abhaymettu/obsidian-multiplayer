// AKILL-01 core half (UNIFIED-SPEC 6.3): tree names, AR1, AR2, AR4, sponsor rules. Mutant runs in akill-mutants.test.ts.
import { describe, expect, it } from "vitest";
import { jail, modes, sponsor } from "./arms/akill-01.js";

describe("AKILL-01 path jail, protected files, modes, sponsor rules (core)", () => {
  it("hostile tree names and protected-path writes from an agent: 0 out-of-root files, every entry rejected, ADMIN edit lands", async () => {
    const r = await jail();
    console.log("akill-01 jail", JSON.stringify(r));
    expect(r.outside).toEqual([]);
    expect(r.credential).toBe(false);
    for (const d of [r.before.alice, r.before.bob]) expect(d).toEqual({ agents: "house rules\n", skill: "skill body\n", plugin: null, notes: "notes\n" });
    expect(r.protectedA).toBeGreaterThan(0); expect(r.protectedB).toBeGreaterThan(0);
    expect(r.traversalA).toBeGreaterThan(0); expect(r.traversalB).toBeGreaterThan(0);
    expect(r.adminLanded).toBe(true);
  }, 60000);
  it("modes: 0 ops from the Read-only agent, 0 kind-1 ops from the Propose agent, its proposal adopted once, 0 ops after a downgrade", async () => {
    const r = await modes();
    console.log("akill-01 modes", JSON.stringify(r));
    expect(r.readerOps).toBe(0);
    expect(r.proposerOps).toBe(0);
    expect(r.welcome).toEqual(["hello\n", "hello\n"]);
    expect(r.proposalsA).toBe(1); expect(r.proposalsB).toBe(1);
    expect(r.adopts).toBe(1);
    expect(r.editorBefore).toBeGreaterThan(50);
    expect(r.editorAfter).toBe(0);
  }, 120000);
  it("sponsor rules: bad chains refused, owner cap and pause win, Bob cannot write Alice's agent, revoking Bob cuts his agents", async () => {
    const r = await sponsor();
    console.log("akill-01 sponsor", JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
    expect(r.badChainsAccepted).toBe(0);
    expect(r.aboveCap).toBe(0);
    expect(r.afterPause).toBe(0);
    expect(r.aliceAgentState).toEqual(["live", "live"]);
    expect(r.unauthorizedA).toBeGreaterThan(0);
    expect(r.cutoff).toBeGreaterThan(0n);
    expect(r.afterRevoke).toBe(0);
    expect(r.agentWraps).toBe(0);
    expect(r.aliceAgentWrapped).toBe(true);           // B1: a registered agent of a live sponsor keeps the key
  }, 120000);
});
