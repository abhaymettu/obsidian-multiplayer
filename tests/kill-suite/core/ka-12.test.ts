// KA12 (02 5.4): three replicas each type a word backward (every keystroke inserted at the same index) at one
// point, concurrently. Fugue keeps each word contiguous: 0 of 200 trials interleave. Raw Loro, the engine's text type.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { SeededRng } from "../harness/index.js";

describe("KA12 backward typing by 3 replicas", () => {
  it("0/200 interleaved", () => {
    const rng = new SeededRng(12);
    let bad = 0;
    for (let t = 0; t < 200; t++) {
      const base = new LoroDoc(); base.setPeerId(1n); base.getText("t").insert(0, "[]"); base.commit();
      const snap = base.export({ mode: "snapshot" });
      const words = ["alpha", "bravo", "charlie"].map((w) => w + t);
      const reps = words.map((_, i) => { const d = new LoroDoc(); d.setPeerId(BigInt(10 + i + 3 * t)); d.import(snap); return d; });
      reps.forEach((d, i) => {
        const w = words[i]!;
        for (let k = w.length - 1; k >= 0; k--) { d.getText("t").insert(1, w[k]!); if (rng.float() < 0.5) d.commit(); }
        d.commit();
      });
      const order = [0, 1, 2].sort(() => rng.float() - 0.5);
      const m = new LoroDoc(); m.import(snap);
      for (const i of order) m.import(reps[i]!.export({ mode: "update" }));
      const s = m.getText("t").toString();
      if (!words.every((w) => s.includes(w)) || s.length !== 2 + words.join("").length) bad++;
    }
    expect(bad).toBe(0);
  });
});
