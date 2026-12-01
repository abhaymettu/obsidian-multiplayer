// Scenario of ka-13.test.ts (spec arm there, null arm in mutants.test.ts).
import { LoroDoc } from "loro-crdt";
import * as C from "@obsidian-mp/core/crypto";
import { diffAlgo1 } from "../../../../packages/core/src/disk/algo1.js";
import { buildRedeletes, buildRepair, diskBatches, fromLoroFr } from "../../../../packages/core/src/disk/repair.js";
import { SeededRng } from "../../harness/index.js";

const DEFAULT_WORDS = ["alpha", "beta", "gamma", "delta", "lorem", "ipsum", "x", "to", "the"];
export function ka13Trial(seed: number, redelete: boolean, WORDS: string[] = DEFAULT_WORDS): { wrong: boolean; converged: boolean } {
  const rng = new SeededRng(seed); const r = (n: number) => { const b = new Uint8Array(4); rng.fill(b); return new DataView(b.buffer).getUint32(0) % n; };
  const w = WORDS[r(WORDS.length)]; const pre = `${WORDS[r(WORDS.length)]} says `; const post = `and ${WORDS[r(WORDS.length)]}.\n`;
  const docId = new Uint8Array(16).fill(seed & 0xff);
  const base = new LoroDoc(); base.setPeerId(1n); base.getText("body").insert(0, `${pre}${w} ${w} ${w} ${post}`); base.commit();
  const k = r(3); let j = r(2); if (j >= k) j++;
  const at = (i: number) => pre.length + i * (w.length + 1);
  const P = base.fork(); P.setPeerId(10n); P.getText("body").delete(at(k), w.length + 1); P.commit();
  const T = base.fork(); T.setPeerId(20n); T.getText("body").delete(at(j), w.length + 1); T.commit();
  // Q: ingest P's projection with base = base frontiers, deterministic peer, ALGO = 1.
  const Q = base.fork(); Q.setPeerId(30n);
  const bFr = fromLoroFr(base.frontiers()); const disk = new TextEncoder().encode(P.getText("body").toString());
  const ing = Q.forkAt(base.frontiers()); ing.setPeerId(C.ingestPeer(docId, bFr, disk));
  const vv0 = ing.oplogVersion(); const t = ing.getText("body");
  for (const sp of diffAlgo1(t.toString(), P.getText("body").toString())) { if (sp.del) t.delete(sp.pos, sp.del); if (sp.insert) t.insert(sp.pos, sp.insert); }
  ing.commit({ message: JSON.stringify({ kind: "disk", base: bFr.map(([p, c]) => [String(p), c]), result: C.H128(disk).reduce((s, x) => s + x.toString(16).padStart(2, "0"), ""), algo: 1 }) });
  Q.import(ing.export({ mode: "update", from: vv0 })); ing.free();
  // Ground truth: P merged with T.
  const G = P.fork(); G.import(T.export({ mode: "update" }));
  Q.import(P.export({ mode: "update" })); Q.import(T.export({ mode: "update" }));
  const b1 = diskBatches(Q)[0];
  const rep = buildRepair(Q, docId, b1, fromLoroFr(P.frontiers()));
  if (rep) Q.import(rep);
  if (redelete) for (const u of buildRedeletes(Q, docId)) Q.import(u);
  // a second replica (P) derives independently from the same history: must converge
  const P2 = P.fork(); P2.import(Q.export({ mode: "update" }));
  if (redelete) for (const u of buildRedeletes(P2, docId)) { P2.import(u); Q.import(u); }
  const out = { wrong: Q.getText("body").toString() !== G.getText("body").toString(), converged: Q.getText("body").toString() === P2.getText("body").toString() };
  for (const d of [base, P, T, Q, G, P2]) d.free();
  return out;
}

