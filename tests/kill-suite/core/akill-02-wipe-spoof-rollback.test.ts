// AKILL-02 core half (UNIFIED-SPEC 6.3): mass wipe, zero-byte ransomware, peer spoof, rollback. Mutants in akill-mutants.test.ts.
import { describe, expect, it } from "vitest";
import { wipeSpoofRollback } from "./arms/akill-02.js";

describe("AKILL-02 mass wipe, zero-byte ransomware, peer spoof, rollback (core)", () => {
  it("inbound breaker holds the disk, spoofed entries rejected everywhere, rollback converges with Alice's edits kept", async () => {
    const r = await wipeSpoofRollback();
    console.log("akill-02", JSON.stringify(r));
    // inbound breaker trips at file 6: at least 54 of 60 files never trashed or truncated, pre-wipe bytes in the attic
    for (const n of r.intact) expect(n).toBeGreaterThanOrEqual(54);
    for (const n of r.wipeAlerts) expect(n).toBe(1);
    expect(r.atticLost).toBe(0);
    // 5 of 5 spoofed entries rejected by every client including a late joiner, 0 imported, 0 re-mints on Alice
    expect(r.unbound).toEqual([5, 5]);
    expect(r.spoofedOnDisk).toEqual([0, 0]);
    expect(r.carolUnbound).toBe(5); expect(r.carolSpoofed).toBe(0);
    expect(r.remints).toBe(0);
    // rollback: revoked, within 500 ms, 61 files byte-identical, 0 injected, 18 of 18 of Alice's edits kept
    expect(r.revoked).toBe(true);
    expect(r.rollbackMs).toBeLessThanOrEqual(500);
    expect(r.files).toEqual([61, 61]);
    expect(r.same).toBe(true);
    expect(r.injected).toBe(0);
    expect(r.aliceKept).toBe(18);
    expect(r.aliceKeptDoc).toBe(18);
    expect(r.originals).toBe(60);
    expect(r.bobNote).toEqual(["Bob's new note\n", "Bob's new note\n"]);
  }, 180000);
});
