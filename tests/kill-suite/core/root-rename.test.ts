// P0-1, P0-2 (0.2.4 audit): renaming or moving a share root on disk (the folder itself, an ancestor folder, or the
// shared note) is the root moving, not a delete of every file under it. Pass: every member keeps every file, both
// directions keep syncing under the new root, the handle reports the new root, and no mass-delete hold fires.
import { describe, expect, it } from "vitest";
import { makeWorld, realAlerts } from "../harness/index.js";

const rootOf = (s: unknown) => (s as { rootPath: string }).rootPath;

describe("share root rename or move (P0-1, P0-2)", () => {
  it("(a) a folder root rename keeps every file for the member and keeps syncing under the new root", async () => {
    const w = await makeWorld({ files: { "a.md": "a\n", "b.md": "b\n", "sub/c.md": "c\n" } });
    const [A, B] = w.dev;
    const to = A.root + " renamed";
    A.vfs.externalRenameFolder(A.root, to);
    await w.settle(10_000);
    expect(B.share.files().sort()).toEqual(["a.md", "b.md", "sub/c.md"]);
    expect(B.text("a.md")).toBe("a\n");
    expect(rootOf(A.share)).toBe(to);
    A.vfs.externalWrite(`${to}/a.md`, "a\nfrom A\n");
    await w.settle(6000);
    expect(B.text("a.md")).toBe("a\nfrom A\n");
    B.vfs.externalWrite(B.path("b.md"), "b\nfrom B\n");
    await w.settle(6000);
    expect(A.vfs.text(`${to}/b.md`)).toBe("b\nfrom B\n");
    expect(A.vfs.text(`${A.root}/b.md`)).toBeNull();
    expect([...realAlerts(A), ...realAlerts(B)]).toEqual([]);
  });

  it("(b) moving an ancestor folder moves the root with it", async () => {
    const w = await makeWorld({ files: { "a.md": "a\n", "b.md": "b\n" } });
    const [A, B] = w.dev;
    A.vfs.externalRenameFolder("alice", "archive/alice");
    await w.settle(10_000);
    expect(rootOf(A.share)).toBe("archive/alice/share");
    expect(B.share.files().sort()).toEqual(["a.md", "b.md"]);
    A.vfs.externalWrite("archive/alice/share/a.md", "a\nmoved\n");
    await w.settle(6000);
    expect(B.text("a.md")).toBe("a\nmoved\n");
    B.vfs.externalWrite(B.path("b.md"), "b\nfrom B\n");
    await w.settle(6000);
    expect(A.vfs.text("archive/alice/share/b.md")).toBe("b\nfrom B\n");
    expect([...realAlerts(A), ...realAlerts(B)]).toEqual([]);
  });

  it("(c) a 12-file folder rename raises no MASS_DELETE_HELD", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 12; i++) files[`n${i}.md`] = `note ${i}\n`;
    const w = await makeWorld({ files });
    const [A, B] = w.dev;
    A.vfs.externalRenameFolder(A.root, "alice/Projects 2026");
    await w.settle(10_000);
    expect(A.peer.alerts()).not.toContain("MASS_DELETE_HELD");
    expect(B.share.files().length).toBe(12);
    expect(A.share.files().length).toBe(12);
  });

  it("(d) a note root rename: the member's edit lands in the new path and the host's edit reaches the member", async () => {
    const w = await makeWorld({ kind: "note", files: { "": "# Plan\n\nkeep me\n" } });
    const [A, B] = w.dev;
    const to = "alice/Plan v2.md";
    A.vfs.externalRename(A.root, to);
    await w.settle(6000);
    expect(rootOf(A.share)).toBe(to);
    B.vfs.externalWrite(B.root, "# Plan\n\nkeep me\nB line\n");
    await w.settle(6000);
    expect(A.vfs.text(to)).toBe("# Plan\n\nkeep me\nB line\n");
    expect(A.vfs.text(A.root)).toBeNull();
    A.vfs.externalWrite(to, "# Plan\n\nkeep me\nB line\nA line\n");
    await w.settle(6000);
    expect(B.text("")).toBe("# Plan\n\nkeep me\nB line\nA line\n");
    expect([...realAlerts(A), ...realAlerts(B)]).toEqual([]);
  });
});
