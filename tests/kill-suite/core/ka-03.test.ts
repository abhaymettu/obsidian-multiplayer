// KA3 (02 5.4, C4c): a projection arrives before the operations. Alice's agent edits the CRDT and her flush writes
// the file (write-ahead stamp, 02 2.7). A file-sync channel copies those bytes to Bob while Bob is offline; Bob
// ingests them as a batch B1. When Bob reconnects, the stamp (h, F_s) shows B1 redundant with F_s and the repair
// (6.6) removes the double. Null arm without stamps: the text holds the insertion twice.
import { describe, expect, it } from "vitest";
import { trial } from "./arms/ka-03.js";

describe("KA3 projection before operations: stamp discovery and repair", () => {
  it("spec: stamps find (B1, F_s), repair leaves one copy on both disks", async () => {
    for (let s = 1; s <= 10; s++) { const x = await trial(s, false); expect([x.a, x.b], `seed ${s}: ${x.ta} | ${x.tb}`).toEqual([1, 1]); expect(x.ta).toBe(x.tb); expect(x.alerts).toEqual([]); }
  });
});
