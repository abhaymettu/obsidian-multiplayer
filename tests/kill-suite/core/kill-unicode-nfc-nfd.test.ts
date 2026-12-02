// P0-8 trap 2 (CARBON-SYSTEMS-CRITIQUE row 8): macOS hands a vault path in NFD (decomposed Hangul jamo, "e" + U+0301),
// Windows, Linux and Android hand the same name in NFC. Byte-compared, one note became two docs and, on a volume that
// keeps both spellings apart, two files. Path identity is NFC: tree names are stored NFC, view lookups compare NFC,
// and a disk keeps its own spelling of an existing file (a write through the NFC path on APFS hits the NFD file).
// Mac: case- and normalization-insensitive (APFS). Linux: byte-exact names (ext4).
import { describe, expect, it } from "vitest";
import { makeWorld, realAlerts, type Device } from "../harness/index.js";

const NAME = "Café 한글 메모.md";
const NFD = `Notes/${NAME.normalize("NFD")}`, NFC = `Notes/${NAME.normalize("NFC")}`;
const NAME2 = "Résumé 회의.md";
const NFD2 = `Notes/${NAME2.normalize("NFD")}`, NFC2 = `Notes/${NAME2.normalize("NFC")}`;
const notes = (d: Device) => d.vfs.paths().filter((p) => p.startsWith(d.path("Notes/")));
const files = (d: Device) => d.share.files().filter((f) => f.startsWith("Notes/"));
const docIdFor = (d: Device, path: string) => [...(d.share as unknown as { docIdFor(p: string, c: boolean): Uint8Array }).docIdFor(path, false)].join(",");

describe("KILL unicode NFC/NFD path identity (P0-8)", () => {
  it("an NFD and an NFC spelling of one name are 1 doc and 1 file on every peer, 0 suffixed copies", async () => {
    const w = await makeWorld({ names: ["Mac", "Linux"], files: Object.fromEntries([["Home.md", "# Home\n"], ...Array.from({ length: 8 }, (_, i) => [`Notes/n${i}.md`, `note ${i}\n`.repeat(30)])]), vfs: [{ caseInsensitive: true }, {}], seed: 41 });
    const [mac, lin] = w.dev as [Device, Device];

    // 1: both offline make the same note, the Mac's name decomposed
    mac.offline(); lin.offline(); await w.clock.advance(500);
    mac.vfs.externalWrite(mac.path(NFD), "# Café\n- from mac\n");
    await w.clock.advance(300);
    lin.vfs.externalWrite(lin.path(NFC), "# Café\n- from linux\n");
    await w.clock.advance(12_000);
    await mac.online(); await lin.online(); await w.clock.advance(15_000);
    for (const d of [mac, lin]) {
      const n = notes(d).filter((p) => p.normalize("NFC").includes("Café"));
      expect(n, d.name).toHaveLength(1);
      expect(n[0]!.includes(" ("), d.name).toBe(false);
      const t = d.vfs.text(n[0]!)!;
      expect(t, d.name).toContain("- from mac"); expect(t, d.name).toContain("- from linux");
      expect(files(d).filter((f) => f.normalize("NFC").includes("Café")), d.name).toEqual([NFC]);
      expect(realAlerts(d).filter((x) => x.startsWith("ERR")), d.name).toEqual([]);
    }
    expect(docIdFor(mac, mac.path(NFD))).toBe(docIdFor(lin, lin.path(NFC)));
    expect(lin.vfs.paths()).toContain(lin.path(NFC));                  // the byte-exact volume holds the NFC name

    // 2: online, the Mac makes an NFD note; Linux writes NFC bytes, edits reach the Mac's file in place
    mac.vfs.externalWrite(mac.path(NFD2), "# Résumé\n");
    await w.clock.advance(8000);
    expect(lin.vfs.paths()).toContain(lin.path(NFC2));
    expect(lin.vfs.paths()).not.toContain(lin.path(NFD2));
    lin.vfs.externalWrite(lin.path(NFC2), "# Résumé\n- linux edit\n");
    await w.clock.advance(8000);
    expect(mac.vfs.text(mac.path(NFD2))).toBe("# Résumé\n- linux edit\n");
    for (const d of [mac, lin]) expect(notes(d).filter((p) => p.normalize("NFC").includes("Résumé")), d.name).toHaveLength(1);
    for (const d of [mac, lin]) expect(files(d).filter((f) => f.normalize("NFC").includes("Résumé")), d.name).toEqual([NFC2]);
  });
});
