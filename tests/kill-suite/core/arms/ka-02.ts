// Scenario of ka-02.test.ts (spec arm there, null arm in mutants.test.ts).
import { makeWorld, diskOf, realAlerts } from "../../harness/index.js";

export async function trial(seed: number, randomPeer: boolean) {
  const base = "line one\nline two\nline three\n";
  const w = await makeWorld({ files: { "Notes.md": base }, seed });
  const [A, B] = w.dev;
  if (randomPeer) for (const d of w.dev) diskOf(d.share).h.mutant = { randomPeer: true };
  A.offline(); B.offline(); await w.clock.advance(100);
  const edited = `line one\nline two INSERTED-${seed}\nline three\n`;
  A.vfs.externalWrite(A.path("Notes.md"), edited); B.vfs.externalWrite(B.path("Notes.md"), edited);
  await w.clock.advance(1000);
  await A.online(); await B.online();
  await w.settle(6000);
  const count = (s: string | null) => (s ?? "").split(`INSERTED-${seed}`).length - 1;
  return { a: count(A.text("Notes.md")), b: count(B.text("Notes.md")), alerts: [...realAlerts(A), ...realAlerts(B)] };
}

