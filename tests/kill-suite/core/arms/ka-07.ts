// Scenario of ka-07.test.ts (spec arm there, null arm in mutants.test.ts).
import { makeWorld, diskOf, realAlerts } from "../../harness/index.js";

export async function trial(mutant: boolean) {
  const w = await makeWorld({ files: { "Notes/SpecA.md": "spec a body\n", "Index.md": "see [[SpecA]] for details\n" } });
  const [A, B] = w.dev;
  if (mutant) diskOf(B.share).h.mutant = { deleteCreateRename: true };
  const tr0 = B.vfs.stats.trash, rn0 = B.vfs.stats.rename;
  A.vfs.externalRename(A.path("Notes/SpecA.md"), A.path("Notes/SpecA-Final.md"));
  A.vfs.externalWrite(A.path("Index.md"), "see [[SpecA-Final]] for details\n");
  await w.settle(6000);
  return { w, A, B, trash: B.vfs.stats.trash - tr0, rename: B.vfs.stats.rename - rn0 };
}
