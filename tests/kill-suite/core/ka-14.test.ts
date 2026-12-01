// KA14 (02 5.4, 7.4): A deletes a folder (every file in it) while B, offline, moves a descendant out to another
// folder. Loro's movable tree converges with the moved file at its new place, in exactly one place on both disks,
// its text intact; the files A deleted stay deleted.
import { describe, expect, it } from "vitest";
import { makeWorld, realAlerts } from "../harness/index.js";

describe("KA14 concurrent ancestor delete and descendant move", () => {
  it("converges; moved file survives once; deleted siblings stay gone", async () => {
    const w = await makeWorld({ files: { "Proj/a.md": "a\n", "Proj/sub/keep.md": "keep me\n", "Proj/sub/b.md": "b\n", "Other/x.md": "x\n" } });
    const [A, B] = w.dev;
    A.offline(); B.offline(); await w.clock.advance(100);
    for (const r of ["Proj/a.md", "Proj/sub/keep.md", "Proj/sub/b.md"]) A.vfs.externalDelete(A.path(r));
    B.vfs.externalRename(B.path("Proj/sub/keep.md"), B.path("Other/keep.md"));
    await w.clock.advance(3000);
    await A.online(); await B.online(); await w.settle(8000);
    for (const d of [A, B]) {
      expect(d.text("Other/keep.md")).toBe("keep me\n");
      expect(d.text("Proj/sub/keep.md")).toBeNull();
      expect(d.text("Proj/a.md")).toBeNull();
      expect(d.text("Proj/sub/b.md")).toBeNull();
      expect(d.text("Other/x.md")).toBe("x\n");
    }
    expect(A.share.files()).toEqual(B.share.files());
    expect(A.share.files().filter((f) => f.endsWith("keep.md"))).toEqual(["Other/keep.md"]);
    expect([...realAlerts(A), ...realAlerts(B)]).toEqual([]);
  });

  it("a delete that saw the move stays a delete", async () => {
    // a third, larger note keeps this one delete under the AINV-04 inbound share-bytes rule (> 50% removed in 60 s
    // is a mass wipe: in a 2-note share deleting the bigger note would trip it); the property here is tree semantics
    const w = await makeWorld({ files: { "Proj/keep.md": "keep me\n", "Other/x.md": "x\n", "Big.md": "b".repeat(200) + "\n" } });
    const [A, B] = w.dev;
    B.vfs.externalRename(B.path("Proj/keep.md"), B.path("Other/keep.md"));
    await w.settle(6000);
    expect(A.text("Other/keep.md")).toBe("keep me\n");
    A.vfs.externalDelete(A.path("Other/keep.md"));
    await w.settle(8000);
    for (const d of [A, B]) { expect(d.text("Other/keep.md")).toBeNull(); expect(d.text("Proj/keep.md")).toBeNull(); }
    expect(A.share.files().sort()).toEqual(["Big.md", "Other/x.md"]); expect(B.share.files().sort()).toEqual(["Big.md", "Other/x.md"]);
  });
});
