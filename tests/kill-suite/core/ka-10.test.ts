// KA10 (02 5.4, 3.5; SPEC ADR-06): a Git branch switch removes a folder. More than max(5, ceil(10% of files))
// vanish inside one 2,000 ms batch: no delete is propagated; the deletes are held on that device (P0-4: Share
// delete | Undo, MASS_DELETE_HELD), the share stays attached.
import { describe, expect, it } from "vitest";
import { makeWorld, diskOf } from "../harness/index.js";

describe("KA10 git branch switch removing a folder", () => {
  it("mass-delete guard trips, 0 tree deletes, other device keeps every file", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 12; i++) files[`Drafts/d${i}.md`] = `draft ${i}\n`;
    for (let i = 0; i < 8; i++) files[`Main/m${i}.md`] = `main ${i}\n`;
    const w = await makeWorld({ files });
    const [A, B] = w.dev;
    for (let i = 0; i < 12; i++) { A.vfs.externalDelete(A.path(`Drafts/d${i}.md`)); await w.clock.advance(5); }
    await w.settle(6000);
    expect(A.peer.alerts()).toContain("MASS_DELETE_HELD");
    expect(diskOf(A.share).detached).toBeNull();
    expect(A.share.fileState(A.path("Main/m0.md"))).not.toBe("DETACHED");
    expect(diskOf(A.share).stats.treeDeletes).toBe(0);
    expect(B.share.files().length).toBe(20);
    expect(B.vfs.paths().filter((p) => p.endsWith(".md") && !p.includes(".obmp-canary-")).length).toBe(20);
    expect(B.vfs.stats.trash).toBe(0);
  });
  it("a small delete (below the threshold) propagates as a tree delete", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i++) files[`n${i}.md`] = `note ${i}\n`;
    const w = await makeWorld({ files });
    const [A, B] = w.dev;
    A.vfs.externalDelete(A.path("n3.md")); A.vfs.externalDelete(A.path("n4.md"));
    await w.settle(6000);
    expect(B.share.files().length).toBe(18);
    expect(B.text("n3.md")).toBeNull();
    expect(A.peer.alerts()).not.toContain("MASS_DELETE_HELD");
  });
});
