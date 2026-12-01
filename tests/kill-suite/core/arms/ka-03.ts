// Scenario of ka-03.test.ts (spec arm there, null arm in mutants.test.ts).
import { makeWorld, diskOf, realAlerts } from "../../harness/index.js";

export async function trial(seed: number, noStamps: boolean) {
  const base = "# Plan\n\nfirst point\nsecond point\n";
  const w = await makeWorld({ files: { "Plan.md": base }, seed });
  const [A, B] = w.dev;
  if (noStamps) for (const d of w.dev) diskOf(d.share).h.mutant = { noStamps: true };
  B.offline(); await w.clock.advance(100);
  const v = (await A.share.read(A.path("Plan.md"))).version;
  await A.share.agentEdit(A.path("Plan.md"), v, { newText: `# Plan\n\nfirst point\nagent point ${seed}\nsecond point\n` }, "direct");
  await w.clock.advance(2000);                                  // Alice flushed, stamp published
  const projected = A.text("Plan.md")!;
  B.vfs.externalWrite(B.path("Plan.md"), projected);           // Obsidian Sync copies the file first
  await w.clock.advance(1000);                                  // Bob ingests B1 offline
  await B.online(); await w.settle(6000);
  const count = (s: string | null) => (s ?? "").split(`agent point ${seed}`).length - 1;
  return { a: count(A.text("Plan.md")), b: count(B.text("Plan.md")), ta: A.text("Plan.md"), tb: B.text("Plan.md"), alerts: [...realAlerts(A), ...realAlerts(B)] };
}

