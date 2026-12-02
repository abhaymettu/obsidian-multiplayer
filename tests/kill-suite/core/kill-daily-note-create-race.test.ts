// P0-8 trap 3 (CARBON-SYSTEMS-CRITIQUE row 4, G1.4): two devices offline on the same morning both create today's
// daily note. With doc_id = rnd(16) they made two docs and a "2026-12-01 (3fa9c1).md" copy. Now a new file's doc_id
// is H128("obmp-create-v1" | room | nfc_path | u32be(gen)): both creates land in one LoroDoc, so the share holds one
// file with both bullet sets and 0 conflict copies. A delete and recreate takes the next gen (a fresh doc).
import { describe, expect, it } from "vitest";
import { makeWorld, realAlerts } from "../harness/index.js";

const P = "Daily/2026-12-01.md";
const head = "---\ncreated: 2026-12-01\n---\n# 2026-12-01\n\n";
const docIdFor = (d: { share: unknown }, path: string, create = false) => (d.share as { docIdFor(p: string, c: boolean): Uint8Array }).docIdFor(path, create);
const hexOf = (u: Uint8Array) => [...u].map((b) => b.toString(16).padStart(2, "0")).join("");

describe("KILL daily note create race (P0-8)", () => {
  it("2 offline peers create the same daily note: 1 file, both bullet sets, 0 conflict copies; recreate takes gen 1", async () => {
    const w = await makeWorld({ names: ["Phone", "Laptop"], files: Object.fromEntries([["Home.md", "# Home\n"], ...Array.from({ length: 10 }, (_, i) => [`Notes/n${i}.md`, `note ${i}\n`.repeat(30)])]), seed: 31 });
    const [a, b] = w.dev;
    a.offline(); b.offline(); await w.clock.advance(1000);
    a.vfs.externalWrite(a.path(P), head + "- phone 1\n- phone 2\n");
    await w.clock.advance(400);
    b.vfs.externalWrite(b.path(P), head + "- laptop 1\n- laptop 2\n");
    await w.clock.advance(15_000);
    for (const d of w.dev) expect(d.share.files().filter((f) => f.startsWith("Daily/"))).toEqual([P]);   // each made its own
    await a.online(); await b.online();
    await w.clock.advance(12_000);
    for (const d of w.dev) {
      expect(d.share.files().filter((f) => f.startsWith("Daily/"))).toEqual([P]);
      expect(d.vfs.paths().filter((p) => p.includes("/Daily/"))).toEqual([d.path(P)]);
      const t = d.text(P)!;
      for (const s of ["- phone 1", "- phone 2", "- laptop 1", "- laptop 2", "# 2026-12-01"]) expect(t).toContain(s);
      expect(realAlerts(d).filter((x) => x.startsWith("ERR"))).toEqual([]);
    }
    expect(a.text(P)).toBe(b.text(P));
    const id0 = hexOf(docIdFor(a, a.path(P)));
    expect(hexOf(docIdFor(b, b.path(P)))).toBe(id0);

    // delete and recreate: the next generation, a fresh doc both devices agree on
    a.vfs.externalDelete(a.path(P));
    await w.clock.advance(8000);
    expect(b.text(P)).toBeNull();
    a.vfs.externalWrite(a.path(P), head + "- second life\n");
    await w.clock.advance(8000);
    expect(b.text(P)).toBe(head + "- second life\n");
    const id1 = hexOf(docIdFor(a, a.path(P)));
    expect(id1).not.toBe(id0);
    expect(hexOf(docIdFor(b, b.path(P)))).toBe(id1);
  });
});
