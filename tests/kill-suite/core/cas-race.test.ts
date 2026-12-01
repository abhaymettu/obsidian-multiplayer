// CAS write (SPEC 6.5, 02 2.8): an external write racing the engine's flush is never overwritten. Null arm in
// mutants.test.ts.
import { describe, expect, it } from "vitest";
import { casTrial } from "./arms/cas-race.js";

describe("flush races an external write", () => {
  it("spec: CAS answers moved, the external edit is ingested, both edits on both disks (10 seeds)", async () => {
    for (let s = 1; s <= 10; s++) { const x = await casTrial(s, false); expect(x.raced, `seed ${s}`).toBe(1); expect(x.a, `seed ${s}`).toBe(x.want); expect(x.b, `seed ${s}`).toBe(x.want); expect(x.alerts).toEqual([]); }
  });
});
