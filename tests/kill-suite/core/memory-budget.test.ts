// SPEC 4.3 item 6 (ADR-04): createEngine on mobile sets Loro's setGlobalMemoryBudget to 24 MiB; desktop leaves it
// (design-gate C16: nothing called it). The watermark form reclaims idle docs instead of failing imports.
import { describe, expect, it } from "vitest";
import { getGlobalMemoryBudget } from "loro-crdt";
import { FakeClock, makePeer, MemRelay } from "../harness/index.js";

describe("Loro global memory budget", () => {
  it("desktop: unchanged; mobile: 24 MiB high watermark", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const MiB = 1024 * 1024;
    makePeer(relay, clock, 831, { platform: "desktop" });
    expect(getGlobalMemoryBudget().highWatermarkBytes).not.toBe(24 * MiB);
    makePeer(relay, clock, 832, { platform: "mobile" });
    expect(getGlobalMemoryBudget().highWatermarkBytes).toBe(24 * MiB);
  });
});
