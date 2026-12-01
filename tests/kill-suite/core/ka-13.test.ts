// KA13 (02 5.4, C4c_adv): repair restores a span a third party deleted. Base holds three identical adjacent
// words; P deletes one (stamp version F_s), T deletes another, Q ingests P's projection from the base (B1) and
// repairs against P's stamp. Ground truth: merge of P and T with B1 never produced.
// With the mapped re-delete (SPEC 6.6) 0 of 300 trials are wrong; without it about a third are (null arm).
import { describe, expect, it } from "vitest";
import { ka13Trial } from "./arms/ka-13.js";

describe("KA13 repair with mapped re-delete", () => {
  it("0 of 300 wrong with the mapped re-delete; replicas converge", () => {
    let wrong = 0, div = 0;
    for (let s = 1; s <= 300; s++) { const x = ka13Trial(s, true); if (x.wrong) wrong++; if (!x.converged) div++; }
    console.log(`KA13 with re-delete: ${wrong}/300 wrong, ${div}/300 diverged`);
    expect(wrong).toBe(0); expect(div).toBe(0);
  });
});
