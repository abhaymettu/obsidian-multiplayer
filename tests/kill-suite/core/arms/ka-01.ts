// Scenario of ka-01.test.ts (spec arm there, null arm in mutants.test.ts).
import { makeWorld, diskOf, realAlerts, SeededRng } from "../../harness/index.js";

const PARAS = ["Alpha paragraph one.", "Beta paragraph two.", "Gamma paragraph three.", "Delta paragraph four.", "Epsilon paragraph five."];
export async function ka1Trial(seed: number, headDiff: boolean) {
  const rng = new SeededRng(seed); const r = (n: number) => { const b = new Uint8Array(4); rng.fill(b); return new DataView(b.buffer).getUint32(0) % n; };
  const base = PARAS.join("\n\n") + "\n";
  const w = await makeWorld({ files: { "Spec.md": base }, seed });
  const [A, B] = w.dev;
  if (headDiff) diskOf(A.share).h.mutant = { headDiff: true };
  const i = r(5); let j = r(4); if (j >= i) j++;
  const bobText = PARAS.map((p, k) => (k === i ? p + " Bob was here." : p)).join("\n\n") + "\n";
  const extText = PARAS.map((p, k) => (k === j ? p.toUpperCase() : p)).join("\n\n") + "\n";
  const want = PARAS.map((p, k) => (k === i ? p + " Bob was here." : k === j ? p.toUpperCase() : p)).join("\n\n") + "\n";
  B.vfs.externalWrite(B.path("Spec.md"), bobText);
  await w.clock.advance(400 + r(300));          // Bob's op has reached Alice; her flush is still pending
  A.vfs.externalWrite(A.path("Spec.md"), extText);
  await w.settle(6000);
  return { a: A.text("Spec.md"), b: B.text("Spec.md"), want, alerts: [...realAlerts(A), ...realAlerts(B)] };
}

