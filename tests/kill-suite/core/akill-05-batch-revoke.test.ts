// AKILL-05 core half (UNIFIED-SPEC 6.3): revokeMany of 10 streaming agent caps is one EPOCH_ROTATE, 0 ERROR 5, every
// socket gets ERROR 7 and closes within 100 ms, 0 of their ops sequenced after the cutoff; a never-connected minted key
// still decrypts after the rotation (B1); agents never commit or attest a checkpoint (E-A3). Relay half: BUILD-2.
import { describe, expect, it } from "vitest";
import { batchRevoke } from "./arms/akill-05.js";

describe("AKILL-05 batch revocation (core)", () => {
  it("revokeMany([C_1..C_10]) while they stream: one rotation, cut off within 100 ms, B1 late key mounts, E-A3 holds", async () => {
    const r = await batchRevoke();
    console.log("akill-05", JSON.stringify(r));
    expect(r.rotations).toBe(1);
    expect(r.epochMoved).toBe(1);
    expect(r.err5).toBe(0);
    expect(r.err7).toBeGreaterThanOrEqual(10);
    expect(r.alerted100).toBe(10);
    expect(r.closed100).toBe(10);
    expect(r.revokedAtRelay).toBe(10);
    expect(r.afterCutoff).toBe(0);
    expect(r.lateReads).toBe(true);
    expect(r.lateEpoch).toBe(r.newEpoch);
    expect(r.ckpts).toBeGreaterThan(0);
    expect(r.attests).toBeGreaterThan(0);
    expect(r.agentAuthored).toBe(0);
    expect(r.agentAttests).toBe(0);
    expect(r.bobStill).toBe(true);
  }, 300000);
});
