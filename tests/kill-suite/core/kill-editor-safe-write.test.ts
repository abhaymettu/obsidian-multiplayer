// P0-8 trap 4 (CARBON-SYSTEMS-CRITIQUE row 14): vim and JetBrains save by rename. vim: rename(a.md -> a.md~), write
// a new a.md, delete a.md~. JetBrains: write b.md___jb_tmp___, rename(b.md -> b.md___jb_old___), rename the tmp onto
// b.md, delete the old. The disk peer read the first rename as a move: the doc went to the backup name (shared to
// every peer) and the new a.md became a fresh doc. Now a rename onto an editor or sync artifact name holds the old
// path for 1,000 ms; a file back at that path in the window is an in-place edit of the same doc. Artifact names
// (*~, *.swp, .#*, 4913, *___jb_*___, *.sync-conflict-*, "* (Conflicted copy*", *.icloud, .DS_Store) never enter
// a share.
import { describe, expect, it } from "vitest";
import { makeWorld, realAlerts, type Device } from "../harness/index.js";

const files = Object.fromEntries([["Home.md", "# Home\n"], ["Notes/a.md", "alpha v1\n"], ["Notes/b.md", "beta v1\n"], ...Array.from({ length: 8 }, (_, i) => [`Notes/n${i}.md`, `note ${i}\n`.repeat(30)])]);
const idOf = (d: Device, rel: string) => { try { return [...(d.share as unknown as { docIdFor(p: string, c: boolean): Uint8Array }).docIdFor(d.path(rel), false)].join(","); } catch { return null; } };
const ART = /~$|\.sw[a-p]$|(^|\/)\.#|(^|\/)4913$|___jb_(tmp|old)___$|\.sync-conflict-|\(Conflicted copy|\.icloud$|(^|\/)\.DS_Store$/;

describe("KILL editor safe-write (P0-8)", () => {
  it("vim and JetBrains saves keep the doc id; artifact names never reach a peer", async () => {
    const w = await makeWorld({ names: ["Laptop", "Desk"], files, seed: 61 });
    const [a, b] = w.dev as [Device, Device];
    await w.settle(3000);
    const idA = idOf(a, "Notes/a.md"), idB = idOf(a, "Notes/b.md");
    expect(idA).not.toBeNull();

    // vim: backup rename, write, drop the backup (and its 4913 probe and swap file)
    a.vfs.externalWrite(a.path("Notes/.a.md.swp"), "swap"); a.vfs.externalWrite(a.path("Notes/4913"), "");
    a.vfs.externalDelete(a.path("Notes/4913"));
    a.vfs.externalRename(a.path("Notes/a.md"), a.path("Notes/a.md~"));
    await w.clock.advance(30);
    a.vfs.externalWrite(a.path("Notes/a.md"), "alpha v2 from vim\n");
    await w.clock.advance(20);
    a.vfs.externalDelete(a.path("Notes/a.md~"));
    // JetBrains: tmp, old, tmp onto the name, drop the old
    a.vfs.externalWrite(a.path("Notes/b.md___jb_tmp___"), "beta v2 from idea\n");
    a.vfs.externalRename(a.path("Notes/b.md"), a.path("Notes/b.md___jb_old___"));
    a.vfs.externalRename(a.path("Notes/b.md___jb_tmp___"), a.path("Notes/b.md"));
    a.vfs.externalDelete(a.path("Notes/b.md___jb_old___"));
    // sync-tool and OS artifacts
    for (const p of [".DS_Store", "Notes/x.sync-conflict-20261201-ABCDEF.md", "Notes/y (Conflicted copy 2026-12-01).md", "Notes/.#a.md"]) a.vfs.externalWrite(a.path(p), "artifact\n");
    await w.clock.advance(10_000);

    expect(b.text("Notes/a.md")).toBe("alpha v2 from vim\n");
    expect(b.text("Notes/b.md")).toBe("beta v2 from idea\n");
    for (const d of [a, b]) {
      expect(idOf(d, "Notes/a.md"), d.name).toBe(idA);
      expect(idOf(d, "Notes/b.md"), d.name).toBe(idB);
      expect(d.share.files().filter((f) => ART.test(f)), d.name).toEqual([]);
      expect(realAlerts(d).filter((x) => x.startsWith("ERR") || x.startsWith("DISK_")), d.name).toEqual([]);
    }
    expect(b.vfs.paths().filter((p) => ART.test(p))).toEqual([]);

    // a rename onto a backup name with no file back in the window is a delete, sent after the hold
    a.vfs.externalRename(a.path("Notes/n0.md"), a.path("Notes/n0.md~"));
    await w.clock.advance(10_000);
    expect(b.text("Notes/n0.md")).toBeNull();
    expect(b.vfs.paths().filter((p) => ART.test(p))).toEqual([]);
  });
});
