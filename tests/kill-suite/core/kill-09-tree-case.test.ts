// KILL-09 (04 section 3, SPEC 7.4, FM-11): concurrent cyclic folder moves, undo across a tree move, and APFS/NTFS
// name collisions. Alice: case-sensitive POSIX vfs. Bob: case-insensitive (APFS) vfs, "foo.md" and "Foo.md" are one
// slot. Carol: case-insensitive with the Windows illegal set <>:"\|?* and NUL.
// 1. Alice types "step 1" in FolderA/Note1.md, then offline moves FolderA into FolderB/FolderA while Bob, offline,
//    moves FolderB into FolderA/FolderB. Both reconnect: one acyclic tree on all 3 peers, 0 missing notes.
// 2. Alice undoes twice: the folder move (skipped or resolved, no throw), then "step 1".
// 2b. An undo whose inverse would create a cycle (Alice moves P/X to X, Bob then moves P into X): skipped, counts as
//    one undo step, no throw; the next undo removes the text typed before it.
// 3. Offline Alice creates Docs/readme.md, Docs/README.md, NFD Docs/cafe\u0301.md, NFC Docs/caf\u00e9.md and
//    Docs/NUL:bad?.md: every peer keeps all 5 bodies in 5 distinct files, Carol escapes the illegal name as %XX.
import { describe, expect, it } from "vitest";
import { makeWorld, MemEditor, type Device } from "../harness/index.js";

type TreeNodeLike = { data: { get(k: string): unknown }; children(): TreeNodeLike[] | undefined };
/** The share's tree with stored (unprojected) names: what every peer must agree on. */
function rawTree(d: Device): string[] {
  const tree = (d.share as unknown as { docs: { tree(): { roots(): TreeNodeLike[] } } }).docs.tree();
  const out: string[] = [];
  const walk = (ns: TreeNodeLike[], pre: string) => { for (const n of ns) { if (n.data.get("kind") === "trash") continue; const p = pre + "/" + String(n.data.get("name")); out.push(`${n.data.get("kind")}:${p}`); walk(n.children() ?? [], p); } };
  walk(tree.roots(), "");
  return out.sort();
}
const under = (d: Device, dir: string) => d.vfs.paths().filter((p) => p.startsWith(d.path(dir) + "/"));
const type = (ed: MemEditor, b: { local(t: Array<{ from: number; to: number; insert: string }>): void }, s: string) => { const at = ed.doc.length; b.local([{ from: at, to: at, insert: s }]); ed.doc += s; };
const WIN = /[<>:"\\|?*\u0000]/;

describe("KILL-09 cyclic folder moves, tree undo, case and NFC collisions", () => {
  it("acyclic convergence, unwedged undo, 0 case/NFD overwrites on APFS and NTFS", async () => {
    const w = await makeWorld({
      names: ["Alice", "Bob", "Carol"],
      files: { "FolderA/Note1.md": "Note one.\n", "FolderB/Note2.md": "Note two.\n", "P/X/Note3.md": "Note three.\n" },
      vfs: [{}, { caseInsensitive: true }, { caseInsensitive: true, illegalChars: WIN }],
    });
    await w.settle(4000);
    const [A, B, C] = w.dev as [Device, Device, Device];
    const ed = new MemEditor(new Uint8Array(16));
    const bd = await A.share.bind(A.path("FolderA/Note1.md"), ed);
    type(ed, bd, "step 1\n");
    await w.settle(3000);
    expect(B.text("FolderA/Note1.md")).toBe("Note one.\nstep 1\n");

    // ---- 1: concurrent offline cyclic folder moves ----
    A.offline(); B.offline(); await w.clock.advance(100);
    A.vfs.externalRenameFolder(A.path("FolderA"), A.path("FolderB/FolderA"));
    B.vfs.externalRenameFolder(B.path("FolderB"), B.path("FolderA/FolderB"));
    await w.clock.advance(2000);
    await A.online(); await B.online(); await w.settle(6000);
    const t1 = rawTree(A);
    expect(rawTree(B)).toEqual(t1); expect(rawTree(C)).toEqual(t1);
    expect(t1.filter((x) => x.startsWith("file:"))).toHaveLength(3);         // 0 missing notes, 0 detached rings
    for (const d of [A, B, C]) { const fs = d.share.files(); expect(fs).toHaveLength(3); for (const f of fs) expect(d.text(f), `${d.name} ${f}`).not.toBeNull(); }

    // ---- 2: undo the folder move, then "step 1" ----
    let threw = 0;
    try { expect(bd.undo()).toBe(true); } catch { threw++; }
    await w.settle(3000);
    try { expect(bd.undo()).toBe(true); } catch { threw++; }
    await w.settle(3000);
    expect(threw).toBe(0);
    expect(ed.text()).toBe("Note one.\n");
    const t2 = rawTree(A); expect(rawTree(B)).toEqual(t2); expect(rawTree(C)).toEqual(t2);
    for (const d of [A, B, C]) { const f = d.share.files().find((x) => x.endsWith("Note1.md"))!; expect(d.text(f), d.name).toBe("Note one.\n"); }

    // ---- 2b: an undo whose inverse is a cycle is skipped as one step ----
    type(ed, bd, "step 2\n"); await w.settle(2000);
    A.vfs.externalRenameFolder(A.path("P/X"), A.path("X")); await w.settle(3000);
    expect(B.text("X/Note3.md")).toBe("Note three.\n");
    B.vfs.externalRenameFolder(B.path("P"), B.path("X/P")); await w.settle(3000);
    const t3 = rawTree(A); expect(t3).toContain("folder:/X/P");
    try { expect(bd.undo()).toBe(true); } catch { threw++; }                 // X back under P would be a cycle: skipped
    await w.settle(2000);
    expect(rawTree(A)).toEqual(t3);
    try { expect(bd.undo()).toBe(true); } catch { threw++; }
    await w.settle(2000);
    expect(threw).toBe(0);
    expect(ed.text()).toBe("Note one.\n");

    // ---- 3: case, NFC/NFD and illegal names ----
    A.offline(); await w.clock.advance(100);
    const bodies: Record<string, string> = { "readme.md": "lowercase body\n", "README.md": "UPPERCASE BODY\n", "cafe\u0301.md": "nfd body\n", "caf\u00e9.md": "nfc body\n", "NUL:bad?.md": "bad name body\n" };
    for (const [n, b] of Object.entries(bodies)) { A.vfs.externalWrite(A.path(`Docs/${n}`), b); await w.clock.advance(50); }
    await w.clock.advance(2000);
    await A.online(); await w.settle(8000);
    const t4 = rawTree(A); expect(rawTree(B)).toEqual(t4); expect(rawTree(C)).toEqual(t4);
    for (const d of [A, B, C]) {
      const ps = under(d, "Docs");
      expect(ps, d.name).toHaveLength(5);
      expect(ps.map((p) => d.vfs.text(p)).sort(), d.name).toEqual(Object.values(bodies).sort());
      expect(d.share.files().filter((f) => f.startsWith("Docs/")).sort(), d.name).toEqual(ps.map((p) => p.slice(d.path("").length)).sort());
    }
    expect(under(C, "Docs").some((p) => p.endsWith("/NUL%3Abad%3F.md"))).toBe(true);
    for (const d of [A, B, C]) expect(d.peer.alerts().filter((a) => a !== "ANCHOR_PRUNED"), d.name).toEqual([]);
  });
});
