// SPEC 5.19 (E3) pre-import bounds against honest shapes the 0.2 bounds refused (design-gate C17/U1 on 6750caa):
// a long delete encodes its whole span in a few bytes, Loro's snapshot compresses repetitive text, and a doc may hold
// up to ONE_SHOT_BUDGET (6.4) one-shot disk peers plus its people, agents and devices. A refused live op is
// quarantined for good; a refused cold snapshot was skipped at hydration (docs.ts), losing the note's text.
// The bombs stay refused: kill-11-decode-bomb (2^30-op varints in 140 B) and fuzz-loro-import are the negative controls.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { guardImportBlob, IMPORT_BOUNDS } from "../../../packages/core/src/doc/inspect.js";
import { ONE_SHOT_BUDGET } from "../../../packages/core/src/disk/peer.js";

const textDoc = (peer: bigint, s: string) => { const d = new LoroDoc(); d.setPeerId(peer); d.getText("body").insert(0, s); d.commit(); return d; };

describe("import bounds pass honest blobs", () => {
  it("a 7,000-char and a 1,000,000-char single delete", () => {
    for (const n of [7000, 1_000_000]) {
      const a = textDoc(1n, "x".repeat(n)); const v = a.oplogVersion();
      a.getText("body").delete(0, n); a.commit();
      const del = a.export({ mode: "update", from: v });
      expect(guardImportBlob(del), `${n}-char delete in ${del.length} B`).toBeNull();
      const b = new LoroDoc(); b.import(a.export({ mode: "update" }));
      expect(b.getText("body").toString()).toBe("");
    }
  });
  it("a snapshot of 100,000 repeated characters", () => {
    const snap = textDoc(2n, "a".repeat(100_000)).export({ mode: "snapshot" });
    expect(guardImportBlob(snap), `snapshot ${snap.length} B`).toBeNull();
  });
  it(`a doc with ONE_SHOT_BUDGET + 64 peers (${ONE_SHOT_BUDGET + 64})`, () => {
    const d = new LoroDoc(); const t = d.getText("body");
    for (let i = 1; i <= ONE_SHOT_BUDGET + 64; i++) { d.setPeerId(BigInt(i)); t.insert(t.length, "z"); d.commit(); }
    const snap = d.export({ mode: "snapshot" });
    expect(guardImportBlob(snap), `snapshot ${snap.length} B`).toBeNull();
    expect(IMPORT_BOUNDS.maxPeers).toBeGreaterThan(ONE_SHOT_BUDGET);
  });
});
