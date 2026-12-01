// KA2 (02 5.4, C4b): two devices ingest one change. A file-sync channel delivers the same edit to both disks while
// both are offline; each ingests it. Deterministic ingest peer ids (5.14) make the two batches identical, so Loro
// keeps one copy. Null arm: a random peer id per ingest makes two batches; each device's own stamp then marks
// the other's batch redundant and the two repairs remove both copies (or, without stamps, both stay).
import { describe, expect, it } from "vitest";
import { trial } from "./arms/ka-02.js";

describe("KA2 two devices ingest one change", () => {
  it("spec: identical batches, 0 duplicate insertions (10 seeds)", async () => {
    for (let s = 1; s <= 10; s++) { const x = await trial(s, false); expect([x.a, x.b], `seed ${s}`).toEqual([1, 1]); expect(x.alerts).toEqual([]); }
  });
});
