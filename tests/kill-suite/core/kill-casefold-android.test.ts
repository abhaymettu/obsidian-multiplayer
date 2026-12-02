// P0-8 trap 3 (CARBON-SYSTEMS-CRITIQUE row 13): Android's shared storage folds case like macOS and Windows, but the
// plugin's caseInsensitive was a platform list that left Android out (plugin ports.ts), so names that differ only in
// case were one slot there with no projection. The plugin now probes the vault volume at boot (volume-probe.ts).
// Here the Android vfs folds case and, like Obsidian's Vault.rename, refuses a rename between two spellings of one
// slot: a case-only rename made on Linux reaches Android through a hop via a temp name.
import { describe, expect, it } from "vitest";
import { diskOf, makeWorld, realAlerts, type Device } from "../harness/index.js";

const files = Object.fromEntries([["Home.md", "# Home\n"], ["Notes/Readme.md", "read me body\n"], ...Array.from({ length: 8 }, (_, i) => [`Notes/n${i}.md`, `note ${i}\n`.repeat(30)])]);
const notes = (d: Device) => d.vfs.paths().filter((p) => p.startsWith(d.path("Notes/"))).map((p) => p.slice(d.path("").length)).sort();

async function world(direct: boolean) {
  const w = await makeWorld({ names: ["Linux", "Android"], files, vfs: [{}, { caseInsensitive: true, caseRenameRefused: true }], seed: 53 });
  const [lin, and] = w.dev as [Device, Device];
  if (direct) diskOf(and.share).h.mutant = { ...(diskOf(and.share).h.mutant ?? {}), directCaseRename: true };
  await w.settle(3000);
  return { w, lin, and };
}

describe("KILL case fold on Android (P0-8)", () => {
  it("case twins both land, 0 lost bytes; case-only renames cross both ways with a temp hop", async () => {
    const { w, lin, and } = await world(false);
    // 1: Linux holds Plan.md and plan.md; Android keeps both bodies, one name suffixed
    lin.vfs.externalWrite(lin.path("Notes/Plan.md"), "PLAN UPPER\n"); await w.clock.advance(50);
    lin.vfs.externalWrite(lin.path("Notes/plan.md"), "plan lower\n");
    await w.clock.advance(8000);
    const plans = notes(and).filter((p) => p.toLowerCase().startsWith("notes/plan"));
    expect(plans).toHaveLength(2);
    expect(plans.map((p) => and.vfs.text(and.path(p))).sort()).toEqual(["PLAN UPPER\n", "plan lower\n"]);

    // 2: a case-only rename on Linux: Android's file takes the new spelling, same bytes, no copy
    lin.vfs.externalRename(lin.path("Notes/Readme.md"), lin.path("Notes/README.md"));
    await w.clock.advance(8000);
    expect(lin.share.files()).toContain("Notes/README.md");
    expect(notes(and).filter((p) => p.toLowerCase() === "notes/readme.md")).toEqual(["Notes/README.md"]);
    expect(and.vfs.text(and.path("Notes/README.md"))).toBe("read me body\n");
    expect(notes(and).some((p) => p.includes(".obmp-case-"))).toBe(false);

    // 3: a case-only rename on Android reaches Linux as one rename
    and.vfs.externalRename(and.path("Notes/n0.md"), and.path("Notes/N0.md"));
    await w.clock.advance(8000);
    expect(notes(lin).filter((p) => p.toLowerCase() === "notes/n0.md")).toEqual(["Notes/N0.md"]);
    expect(lin.vfs.text(lin.path("Notes/N0.md"))).toBe(files["Notes/n0.md"]);
    for (const d of [lin, and]) expect(realAlerts(d).filter((a) => a.startsWith("ERR") || a.startsWith("DISK_")), d.name).toEqual([]);
  });

  it("negative control: a direct rename on the case-folding volume is refused and Android keeps the old spelling", async () => {
    const { w, lin, and } = await world(true);
    lin.vfs.externalRename(lin.path("Notes/Readme.md"), lin.path("Notes/README.md"));
    await w.clock.advance(8000);
    expect(notes(and).filter((p) => p.toLowerCase() === "notes/readme.md")).toEqual(["Notes/Readme.md"]);
  });
});
