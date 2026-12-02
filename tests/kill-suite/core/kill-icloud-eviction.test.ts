// P0-8 trap 5 (CARBON-SYSTEMS-CRITIQUE row 15): iCloud "Optimize Mac Storage" evicts notes. A note becomes a
// ".Name.md.icloud" placeholder (the file itself gone), or, through some providers, a 0-byte file. The disk peer read
// the first as a delete (15 at once held the share as a mass delete) and the second as an edit that empties the note,
// sent to every peer. Now a placeholder or a 0-byte read on a non-empty note marks the note evicted on this device:
// nothing is sent, remote edits are not written into the stub, and the note syncs again when the bytes come back.
import { describe, expect, it } from "vitest";
import { makeWorld, realAlerts, type Device } from "../harness/index.js";

const body = (i: number) => `# Note ${i}\n` + `line ${i}\n`.repeat(20);
const files = Object.fromEntries([["Home.md", "# Home\n"], ...Array.from({ length: 20 }, (_, i) => [`Notes/n${i}.md`, body(i)])]);

describe("KILL iCloud eviction (P0-8)", () => {
  it("15 evicted notes: 0 deletes, 0 truncations sent; remote edits wait; the note syncs when it comes back", async () => {
    const w = await makeWorld({ names: ["Mac", "Phone"], files, vfs: [{ caseInsensitive: true }, {}], seed: 71 });
    const [mac, ph] = w.dev as [Device, Device];
    await w.settle(3000);
    const sent0 = mac.share.files().length;
    for (let i = 0; i < 8; i++) mac.vfs.externalRename(mac.path(`Notes/n${i}.md`), mac.path(`Notes/.n${i}.md.icloud`));
    for (let i = 8; i < 15; i++) mac.vfs.externalWrite(mac.path(`Notes/n${i}.md`), "");
    await w.clock.advance(12_000);
    for (const d of [mac, ph]) expect(d.share.files(), d.name).toHaveLength(sent0);
    for (let i = 0; i < 15; i++) expect(ph.text(`Notes/n${i}.md`), `n${i}`).toBe(body(i));
    expect(realAlerts(mac).filter((a) => a.startsWith("ERR") || a === "MASS_DELETE_HELD")).toEqual([]);

    // the phone edits an evicted note of each kind: the Mac keeps its stub, nothing comes back from it
    ph.vfs.externalWrite(ph.path("Notes/n0.md"), body(0) + "phone edit 0\n");
    ph.vfs.externalWrite(ph.path("Notes/n8.md"), body(8) + "phone edit 8\n");
    await w.clock.advance(8000);
    expect(mac.vfs.text(mac.path("Notes/n0.md"))).toBeNull();
    expect(mac.vfs.text(mac.path("Notes/n8.md"))).toBe("");
    expect(ph.text("Notes/n0.md")).toBe(body(0) + "phone edit 0\n");
    expect(ph.text("Notes/n8.md")).toBe(body(8) + "phone edit 8\n");

    // iCloud downloads them again: the placeholder goes, the old bytes return; the phone's edits land on the Mac
    mac.vfs.externalDelete(mac.path("Notes/.n0.md.icloud")); mac.vfs.externalWrite(mac.path("Notes/n0.md"), body(0));
    mac.vfs.externalWrite(mac.path("Notes/n8.md"), body(8));
    await w.clock.advance(8000);
    expect(mac.vfs.text(mac.path("Notes/n0.md"))).toBe(body(0) + "phone edit 0\n");
    expect(mac.vfs.text(mac.path("Notes/n8.md"))).toBe(body(8) + "phone edit 8\n");
    for (let i = 1; i < 8; i++) expect(ph.text(`Notes/n${i}.md`)).toBe(body(i));
    for (const d of [mac, ph]) expect(realAlerts(d).filter((a) => a.startsWith("ERR") || a.startsWith("DISK_")), d.name).toEqual([]);
  });
});

// .excalidraw.md holds its drawing as one compressed-json line: a line or character merge of two saves made at once
// is neither drawing and does not decompress. It syncs as a whole file (the attachment path): one save wins whole.
describe("KILL .excalidraw.md whole-file guard (P0-8)", () => {
  const draw = (payload: string) => `---\nexcalidraw-plugin: parsed\ntags: [excalidraw]\n---\n# Excalidraw Data\n## Drawing\n\`\`\`compressed-json\n${payload}\n\`\`\`\n%%\n`;
  const base = "N4KAkARALgngDgUwgLgAQQQDwMYEMA2AlgCYBOuA7hADTgQBuCpAzoQPYB2KqATLZMzYBXUtiRoIACyhQ4zZAHoFAc0JRJQgEYA6bGwC2CgF7N6hbEcK4OCtptbErHALRY8RMpWdx8Q1TdIEfARcZgRmBShcZQUebTiARho6IIEEfARcZgRmBS";
  it("two offline saves of one drawing: every peer ends with one of the two saves, byte for byte", async () => {
    const w = await makeWorld({ names: ["Mac", "Phone"], files: Object.fromEntries([["Home.md", "# Home\n"], ["Draw/plan.excalidraw.md", draw(base)], ...Array.from({ length: 8 }, (_, i) => [`Notes/n${i}.md`, `note ${i}\n`.repeat(30)])]), seed: 73 });
    const [mac, ph] = w.dev as [Device, Device];
    await w.settle(3000);
    const a = draw("XX" + base.slice(2)), b = draw(base.slice(0, -2) + "YY");
    mac.offline(); ph.offline(); await w.clock.advance(500);
    mac.vfs.externalWrite(mac.path("Draw/plan.excalidraw.md"), a); await w.clock.advance(300);
    ph.vfs.externalWrite(ph.path("Draw/plan.excalidraw.md"), b);
    await w.clock.advance(5000);
    await mac.online(); await ph.online(); await w.clock.advance(15_000);
    await w.clock.advance(60_000);   // uploads that failed offline retry with backoff (BLOB_RETRY_MS doubling)
    const got = mac.vfs.text(mac.path("Draw/plan.excalidraw.md"));
    expect([a, b]).toContain(got);
    expect(ph.vfs.text(ph.path("Draw/plan.excalidraw.md"))).toBe(got);
  });
});
