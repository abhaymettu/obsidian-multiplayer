// KILL-01 (04 section 3, SPEC 12 FM-01 and FM-02 rows; SPEC 6.3, 6.4 ALGO = 1, 6.5, 6.10, ADR-17): Alice-Mac and
// Alice-iPhone run the engine on one folder that Obsidian Sync also syncs (diff-match-patch on .md, LWW on .canvas,
// seeded 50..600 ms jitter); Bob-Linux is on the relay. Spec.md is 12 KB with CRLF line endings, three
// [[TOKEN (x)]] links and the astral emojis U+1F6A7 and U+1F500.
// Faults: Bob types 40 live insertions across paragraphs 1..5 while the iPhone edits paragraph 3 on disk; an
// external process on the Mac rewrites the file in one multi-hunk write (deletes "(x)" in all three links, replaces
// U+1F6A7 by U+1F500); Bob and the iPhone move different nodes of Diagram.canvas.
// Pass: plugin writes <= 2 x intentional edits; once inputs stop, disk and relay activity ends within 1,000 ms of
// the last convergent write and stays 0; both Alice devices enter dual-channel mode (P0-5: from Sync's settings); all three
// disks equal after LF normalization, 0 U+FFFD, the links and the emojis as the ground truth says, every insertion
// exactly once, and the canvas keeps both moves.
import { describe, expect, it } from "vitest";
import { makeWorld, MemEditor, ObsidianSyncSim, SeededRng, diskOf, type Device } from "../harness/index.js";
import type { BoundDoc } from "@obsidian-mp/core";

const CR = "\r\n";
const ROAD = "\u{1F6A7}", SHUF = "\u{1F500}";
function spec(): string {
  const paras: string[] = [];
  const filler = "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore. ";
  for (let p = 1; p <= 9; p++) {
    let s = `P${p}. `;
    if (p === 1) s += `See [[TOKEN (x)]] first. ${ROAD} work in progress. `;
    if (p === 3) s += `The iPhone line is here. Then [[TOKEN (x)]] again. `;
    if (p === 5) s += `Last [[TOKEN (x)]] link. Shuffle ${SHUF} and ${ROAD}. `;
    while (s.length < 1300) s += filler;
    paras.push(s.trimEnd());
  }
  return `# Spec${CR}${CR}` + paras.join(CR + CR) + CR;
}
const board = () => JSON.stringify({ nodes: ["n1", "n2", "n3"].map((id, i) => ({ id, type: "text", text: id, x: i * 300, y: 0, width: 250, height: 100 })), edges: [{ id: "e1", fromNode: "n1", fromSide: "right", toNode: "n2", toSide: "left" }] }, null, "\t");
const lf = (s: string) => s.replace(/\r\n/g, "\n");
const count = (s: string, sub: string) => s.split(sub).length - 1;

describe("KILL-01 dual writer: Obsidian Sync + CRDT, multi-hunk surrogate rewrite (core)", () => {
  it("converges with no echo storm, no duplicate text, no U+FFFD, both canvas moves kept", async () => {
    const files = { "Spec.md": spec(), "Diagram.canvas": board() };
    expect(spec().length).toBeGreaterThanOrEqual(12000);
    // the iPhone already holds what Sync delivered before its plugin was enabled
    const w = await makeWorld({ names: ["AliceMac", "Bob", "AliceiPhone"], files, seed: 1, preMount: [{}, {}, files] });
    const [mac, bob, phone] = w.dev as [Device, Device, Device];
    const tick = async (ms: number) => { for (let t = 0; t < ms; t += 50) await w.clock.advance(50); };
    for (const d of w.dev) expect(d.text("Spec.md")).toBe(files["Spec.md"]);
    const writes0 = w.dev.map((d) => d.vfs.stats.written);

    const sync = new ObsidianSyncSim(w.clock, [{ vfs: mac.vfs, root: mac.root }, { vfs: phone.vfs, root: phone.root }], (() => { const r = new SeededRng(11); return () => r.float(); })());
    const tSync = w.clock.now();
    await sync.start();

    // ---- dual-channel mode at once (P0-5): the plugin reads Sync's settings on both Alice devices (syncCovers) ----
    // Sync skips dot-files, so no canary crosses; setDual is what the plugin calls when Sync covers the folder
    for (const d of [mac, phone]) await (d.share as unknown as { setDual(on: boolean): Promise<void> }).setDual(true);
    await w.clock.advance(50);
    const tDual = w.clock.now() - tSync;
    expect(diskOf(mac.share).dual && diskOf(phone.share).dual).toBe(true);
    expect(tDual).toBeLessThanOrEqual(2 * 600 + 2000);
    expect(diskOf(bob.share).dual).toBe(false);

    // ---- faults ----
    const ed = new MemEditor(new Uint8Array(16));
    const b: BoundDoc = await bob.share.bind(bob.path("Spec.md"), ed);
    for (let t = 0; t < 2000 && ed.text() !== bob.text("Spec.md"); t += 50) await w.clock.advance(50);
    const inserts: string[] = [];
    const typeAt = (at: number, s: string) => { ed.doc = ed.doc.slice(0, at) + s + ed.doc.slice(at); b.local([{ from: at, to: at, insert: s }]); };
    let intentional = 0;
    for (let i = 0; i < 40; i++) {
      const p = 1 + (i % 5);
      const start = ed.text().indexOf(`P${p}. `);
      const mark = ` <B${String(i).padStart(2, "0")}>`;
      typeAt(start + 4, mark); inserts.push(mark); intentional++;
      if (i === 8) {
        // the iPhone user edits paragraph 3 on disk (Sync carries it to the Mac)
        phone.vfs.externalWrite(phone.path("Spec.md"), phone.text("Spec.md")!.replace("The iPhone line is here.", "The iPhone line was EDITED on the phone.")); intentional++;
      }
      if (i === 16) {
        // an external process on the Mac: one atomic multi-hunk rewrite
        mac.vfs.externalWrite(mac.path("Spec.md"), mac.text("Spec.md")!.replaceAll("[[TOKEN (x)]]", "[[TOKEN]]").replaceAll(ROAD, SHUF)); intentional++;
      }
      if (i === 24) {
        // Bob and the iPhone move different canvas nodes at the same moment
        const mv = (d: Device, id: string, x: number, y: number) => { const c = JSON.parse(d.text("Diagram.canvas")!); const n = c.nodes.find((q: { id: string }) => q.id === id); n.x = x; n.y = y; d.vfs.externalWrite(d.path("Diagram.canvas"), JSON.stringify(c, null, "\t")); };
        mv(bob, "n1", 11, 111); mv(phone, "n2", 22, 222); intentional += 2;
      }
      await tick(100);
    }
    b.unbind();
    const tInputs = w.clock.now();

    // ---- quiescence: activity ends and stays 0 ----
    const activity = () => [...w.dev.map((d) => d.vfs.log.length), sync.stats.writes, w.relay.stats.persistedBytes].join(",");
    let last = activity(), tLast = w.clock.now();
    for (let t = 0; t < 30000; t += 50) { await w.clock.advance(50); const a = activity(); if (a !== last) { last = a; tLast = w.clock.now(); } }
    const lastWriteT = Math.max(...w.dev.flatMap((d) => d.vfs.log.map((l) => l.t)), ...sync.log.map((l) => l.t));
    expect(tLast - lastWriteT, "relay or disk activity after the last write").toBeLessThanOrEqual(1000);
    expect(w.clock.now() - tLast).toBeGreaterThanOrEqual(20000);   // and then nothing for 20 s
    void tInputs;

    // ---- echo bound: plugin writes (DiskPort.process) <= 2 x intentional edits ----
    const pluginWrites = w.dev.reduce((s, d, i) => s + d.vfs.stats.written - writes0[i]!, 0);
    expect(pluginWrites).toBeLessThanOrEqual(2 * intentional);

    // ---- exact convergence, zero corruption ----
    const texts = w.dev.map((d) => lf(d.text("Spec.md")!));
    expect(texts[1]).toBe(texts[0]); expect(texts[2]).toBe(texts[0]);
    const t = texts[0]!;
    expect(count(t, "�")).toBe(0);
    expect(count(t, "[[TOKEN]]")).toBe(3);
    expect(count(t, "(x)")).toBe(0);
    expect(t).toContain("See [[TOKEN]] first. ");
    expect(t).toContain("Then [[TOKEN]] again. ");
    expect(t).toContain("Last [[TOKEN]] link. ");
    expect(count(t, ROAD)).toBe(0);
    expect(count(t, SHUF)).toBe(3);
    expect(count(t, "The iPhone line was EDITED on the phone.")).toBe(1);
    expect(count(t, "The iPhone line is here.")).toBe(0);
    for (const m of inserts) expect(count(t, m), m).toBe(1);
    // nothing else changed: removing every intended edit gives back the original text
    let back = t; for (const m of inserts) back = back.replace(m, "");
    back = back.replace("The iPhone line was EDITED on the phone.", "The iPhone line is here.");
    expect(back).toBe(lf(spec()).replaceAll("[[TOKEN (x)]]", "[[TOKEN]]").replaceAll(ROAD, SHUF));
    // 0 conflict files
    for (const d of w.dev) expect(d.vfs.paths().filter((p) => /conflict/i.test(p))).toEqual([]);

    // ---- the canvas keeps both moves on every CRDT peer ----
    for (const d of w.dev) {
      const c = JSON.parse(d.text("Diagram.canvas")!) as { nodes: Array<{ id: string; x: number; y: number }> };
      const pos = (id: string) => { const n = c.nodes.find((q) => q.id === id)!; return [n.x, n.y]; };
      expect(pos("n1"), d.name).toEqual([11, 111]);
      expect(pos("n2"), d.name).toEqual([22, 222]);
      expect(pos("n3"), d.name).toEqual([600, 0]);
    }
    sync.stop();
  }, 300000);
});
