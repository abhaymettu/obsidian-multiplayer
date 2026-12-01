// Scenario of cas-race.test.ts (spec arm there, null arm "no compare-and-swap" in mutants.test.ts). SPEC 6.5, 02 2.8.
// Bob edits paragraph i; Alice's engine flushes it to her disk. Another program writes paragraph j of Alice's file
// at the moment her flush reaches DiskPort.process. CAS answers "moved", the external write is ingested, both edits
// survive on both disks. A blind write overwrites the external edit.
import { makeWorld, diskOf, realAlerts, SeededRng } from "../../harness/index.js";

const PARAS = ["Alpha paragraph one.", "Beta paragraph two.", "Gamma paragraph three.", "Delta paragraph four.", "Epsilon paragraph five."];
export async function casTrial(seed: number, noCas: boolean) {
  const rng = new SeededRng(seed); const r = (n: number) => { const b = new Uint8Array(4); rng.fill(b); return new DataView(b.buffer).getUint32(0) % n; };
  const base = PARAS.join("\n\n") + "\n";
  const w = await makeWorld({ files: { "Spec.md": base }, seed });
  const [A, B] = w.dev;
  if (noCas) diskOf(A.share).h.mutant = { noCas: true };
  const i = r(5); let j = r(4); if (j >= i) j++;
  const bobText = PARAS.map((p, k) => (k === i ? p + " Bob was here." : p)).join("\n\n") + "\n";
  const extText = PARAS.map((p, k) => (k === j ? p.toUpperCase() : p)).join("\n\n") + "\n";
  const want = PARAS.map((p, k) => (k === i ? p + " Bob was here." : k === j ? p.toUpperCase() : p)).join("\n\n") + "\n";
  const target = A.path("Spec.md"); let raced = 0;
  const orig = A.vfs.process.bind(A.vfs);
  A.vfs.process = async (path, expect, next) => {
    if (!raced && path === target) { raced++; A.vfs.externalWrite(path, extText); }
    return orig(path, expect, next);
  };
  B.vfs.externalWrite(B.path("Spec.md"), bobText);
  await w.settle(8000);
  return { a: A.text("Spec.md"), b: B.text("Spec.md"), want, raced, alerts: [...realAlerts(A), ...realAlerts(B)] };
}
