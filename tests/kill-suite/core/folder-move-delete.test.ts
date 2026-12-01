// R10 (BUILD-1 design-gate 04:03, engine.ts treeMoveFolder / moveBeatsDelete): a file moved (moved_to = its path
// then), then its folder renamed (moved_to not updated), then the file deleted: every device saw moved_to differ
// from trashed_from and moved the deleted file back out of the trash (move beats delete on a move the deleter had
// seen). Pass: the delete holds on both devices; the KA14 case (a move the deleter had not seen) is ka-14.test.ts.
import { describe, expect, it } from "vitest";
import { makeWorld, realAlerts } from "../harness/index.js";

describe("folder rename then delete (R10)", () => {
  it("a delete after a file move and a folder rename stays a delete", async () => {
    const w = await makeWorld({ files: { "Proj/n.md": "note n\n", "Other/x.md": "x\n", "Big.md": "b".repeat(400) + "\n" } });
    const [A, B] = w.dev;
    A.vfs.externalRename(A.path("Proj/n.md"), A.path("Proj/m.md"));
    await w.settle(6000);
    expect(B.text("Proj/m.md")).toBe("note n\n");
    A.vfs.externalRenameFolder(A.path("Proj"), A.path("Plan"));
    await w.settle(6000);
    expect(B.text("Plan/m.md")).toBe("note n\n");
    A.vfs.externalDelete(A.path("Plan/m.md"));
    await w.settle(8000);
    for (const d of [A, B]) { expect(d.text("Plan/m.md")).toBeNull(); expect(d.text("Proj/m.md")).toBeNull(); }
    expect(A.share.files().sort()).toEqual(["Big.md", "Other/x.md"]);
    expect(B.share.files().sort()).toEqual(["Big.md", "Other/x.md"]);
    expect([...realAlerts(A), ...realAlerts(B)]).toEqual([]);
  });
});
