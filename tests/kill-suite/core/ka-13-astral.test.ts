// KA13 with astral-plane text (design-gate open R8): the mapped re-delete addresses UTF-16 positions, so a restored
// span holding a surrogate pair must delete both halves. Before: Loro threw "Cannot insert or delete utf-16 in the
// middle of the codepoint" and the repair path failed.
import { describe, expect, it } from "vitest";
import { ka13Trial } from "./arms/ka-13.js";

describe("KA13 astral", () => {
  it("60 trials with emoji and math-alphabet words: no throw, 0 wrong, all converge", () => {
    const words = ["🦊", "a🦊b", "𝔸lpha", "x", "the", "🦊🦊"];
    let wrong = 0, diverged = 0;
    for (let s = 1; s <= 60; s++) { const r = ka13Trial(9000 + s, true, words); if (r.wrong) wrong++; if (!r.converged) diverged++; }
    expect(wrong).toBe(0); expect(diverged).toBe(0);
  });
});
