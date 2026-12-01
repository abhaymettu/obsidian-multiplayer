// ERR_DOUBLE_IMPORT (SPEC 6.6, 02 2.9): an insert concurrent with repair R and anchored inside a restored span of R
// is flagged; an insert outside every restored span is not. KA13-style history: base holds three identical words,
// P deletes the last, Q ingests P's projection from the base (ALGO 1 deletes the first) and repairs against P's stamp.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import * as C from "@obsidian-mp/core/crypto";
import { diffAlgo1 } from "../../../packages/core/src/disk/algo1.js";
import { buildRepair, diskBatches, findDoubleImports, fromLoroFr, repairs } from "../../../packages/core/src/disk/repair.js";

const docId = new Uint8Array(16).fill(7);
function history(tInsertAt: (spanStart: number, spanLen: number) => number) {
  const text = "say abc abc abc end\n";
  const base = new LoroDoc(); base.setPeerId(1n); base.getText("body").insert(0, text); base.commit();
  const P = base.fork(); P.setPeerId(10n); P.getText("body").delete(12, 4); P.commit();
  const Q = base.fork(); Q.setPeerId(30n);
  const bFr = fromLoroFr(base.frontiers()); const disk = new TextEncoder().encode(P.getText("body").toString());
  const ing = Q.forkAt(base.frontiers()); ing.setPeerId(C.ingestPeer(docId, bFr, disk));
  const vv0 = ing.oplogVersion(); const t = ing.getText("body");
  for (const sp of diffAlgo1(t.toString(), P.getText("body").toString())) { if (sp.del) t.delete(sp.pos, sp.del); if (sp.insert) t.insert(sp.pos, sp.insert); }
  ing.commit({ message: JSON.stringify({ kind: "disk", base: bFr.map(([p, c]) => [String(p), c]), result: "x", algo: 1 }) });
  Q.import(ing.export({ mode: "update", from: vv0 })); ing.free();
  Q.import(P.export({ mode: "update" }));
  const rep = buildRepair(Q, docId, diskBatches(Q)[0], fromLoroFr(P.frontiers()));
  if (!rep) throw new Error("no repair");
  // learn the restored span on a scratch copy, then make T concurrent with R
  const S = Q.fork(); S.import(rep); const span = repairs(S)[0].spans[0]; S.free();
  expect(span[0]).toBe("1");
  const T = base.fork(); T.setPeerId(20n); T.getText("body").insert(tInsertAt(span[1], span[2]), "ZZ"); T.commit();
  Q.import(rep); Q.import(T.export({ mode: "update" }));
  const out = findDoubleImports(Q);
  for (const d of [base, P, Q, T]) d.free();
  return out;
}

describe("ERR_DOUBLE_IMPORT", () => {
  it("an insert inside a restored span is flagged once", () => {
    const out = history((s, n) => { expect(n).toBeGreaterThan(1); return s + 1; });
    expect(out).toHaveLength(1);
    expect(out[0].change[0]).toBe("20");
  });
  it("an insert outside every restored span is not", () => {
    expect(history(() => 0)).toHaveLength(0);
  });
});
