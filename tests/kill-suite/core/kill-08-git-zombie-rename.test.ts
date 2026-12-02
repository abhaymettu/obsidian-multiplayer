// KILL-08 core half (04 section 3, SPEC 12 FM-03 row; ADR-06, ADR-19, 7.4): Alice, Bob, Carol share 40 notes with
// 60 wikilinks. Carol is offline 36 h while Alice moves 15 notes Drafts -> Published and renames SpecA and SpecB
// 1 s apart. Bob applies every move as DiskPort.rename (0 deletes, <= 250 ms). Carol boots cold with the 15 old
// Drafts files on disk: her scan waits for the remote frontier, the files are relocated, 0 resurrect anywhere.
// Then a git checkout deletes 35 of 40 files on Alice's disk in 120 ms: the deletes are held (ADR-06: > max(5, 10%);
// P0-4: MASS_DELETE_HELD, no detach), 0 tree deletes reach the relay, Bob and Carol keep all 40. (0 modals is BUILD-3's e2e half.)
import { describe, expect, it } from "vitest";
import { makeWorld, diskOf, realAlerts } from "../harness/index.js";

const drafts = Array.from({ length: 15 }, (_, i) => `D${String(i + 1).padStart(2, "0")}`);
const notes = Array.from({ length: 23 }, (_, i) => `N${String(i + 1).padStart(2, "0")}`);
function vault(): Record<string, string> {
  const names = [...drafts, ...notes, "SpecA", "SpecB"];
  const files: Record<string, string> = {};
  let links = 0;
  names.forEach((n, i) => {
    const dir = drafts.includes(n) ? "Drafts/" : n.startsWith("Spec") ? "" : "Notes/";
    const out: string[] = [`# ${n}`, "", `Body of ${n}.`];
    // 60 links in all: one or two per note, ring order
    const k = i < 20 ? 2 : 1;
    for (let j = 1; j <= k; j++) { out.push(`See [[${names[(i + j) % names.length]}]].`); links++; }
    files[`${dir}${n}.md`] = out.join("\n") + "\n";
  });
  if (links !== 60) throw new Error(`fixture has ${links} links`);
  return files;
}

describe("KILL-08 git wipe, offline zombie resurrection, remote rename (core)", () => {
  it("moves arrive as renames, Carol's stale Drafts relocate, a 35/40 wipe trips the guard with 0 deletes sent", async () => {
    const files = vault();
    const w = await makeWorld({ names: ["Alice", "Bob", "Carol"], files, seed: 8 });
    const [alice, bob, carol] = w.dev;
    for (const d of w.dev) expect(d.share.files().length).toBe(40);
    for (const d of w.dev.slice(1)) for (const [rel, body] of Object.entries(files)) expect(d.text(rel)).toBe(body);

    // Carol shuts her laptop for 36 hours
    carol.offline(); await w.clock.advance(1000);
    await carol.peer.engine.dispose();
    await w.clock.advance(36 * 3600 * 1000);

    // Alice moves 15 notes Drafts -> Published, then renames SpecA and SpecB 1 s apart
    const bobRenames0 = bob.vfs.stats.rename, bobTrash0 = bob.vfs.stats.trash;
    for (const n of drafts) alice.vfs.externalRename(alice.path(`Drafts/${n}.md`), alice.path(`Published/${n}.md`));
    await w.clock.advance(1000);
    alice.vfs.externalRename(alice.path("SpecA.md"), alice.path("SpecA-Final.md"));
    await w.clock.advance(1000);
    alice.vfs.externalRename(alice.path("SpecB.md"), alice.path("SpecB-Final.md"));
    const tLast = w.clock.now();
    let applied = -1;
    for (let t = 0; t <= 3000; t += 10) {
      await w.clock.advance(10);
      if (bob.text("SpecB-Final.md") !== null && drafts.every((n) => bob.text(`Published/${n}.md`) !== null)) { applied = w.clock.now() - tLast; break; }
    }
    // the last rename is applied on Bob within 250 ms of Alice's batch window closing (6.4 batches 2,000 ms of events)
    expect(applied).toBeGreaterThanOrEqual(0);
    expect(applied).toBeLessThanOrEqual(2000 + 250);
    expect(bob.vfs.stats.trash - bobTrash0).toBe(0);
    expect(bob.vfs.stats.rename - bobRenames0).toBe(17);
    expect(bob.vfs.paths().filter((p) => p.includes("/Drafts/"))).toEqual([]);
    expect(bob.text("SpecA-Final.md")).toBe(files["SpecA.md"]);
    for (const n of drafts) expect(bob.text(`Published/${n}.md`)).toBe(files[`Drafts/${n}.md`]);

    // Carol boots cold and reconnects with the 15 old Drafts files still on her disk
    await carol.restart();
    await w.clock.advance(5000);
    expect(carol.share.state).toBe("live");
    for (const d of w.dev) {
      expect(d.vfs.paths().filter((p) => p.includes("/Drafts/"))).toEqual([]);
      expect(d.share.files().filter((f) => f.startsWith("Drafts/"))).toEqual([]);
      expect(d.share.files().length).toBe(40);
      for (const n of drafts) expect(d.text(`Published/${n}.md`)).toBe(files[`Drafts/${n}.md`]);
      expect(d.text("SpecA-Final.md")).toBe(files["SpecA.md"]); expect(d.text("SpecA.md")).toBeNull();
      expect(d.text("SpecB-Final.md")).toBe(files["SpecB.md"]); expect(d.text("SpecB.md")).toBeNull();
    }
    for (const d of w.dev) expect(realAlerts(d)).toEqual([]);

    // git checkout orphan-branch on Alice: 35 of 40 files vanish from her disk in 120 ms
    const room = w.relay.room(alice.share.roomIdB64u)!;
    const logLen = room.log.length;
    const gone = alice.vfs.paths().filter((p) => p.endsWith(".md") && !p.includes(".obmp-canary")).slice(0, 35);
    expect(gone.length).toBe(35);
    for (let i = 0; i < gone.length; i++) { alice.vfs.externalDelete(gone[i]!); if (i % 3 === 0) await w.clock.advance(10); }
    await w.clock.advance(10_000);
    expect(alice.peer.alerts()).toContain("MASS_DELETE_HELD");
    expect(diskOf(alice.share).detached).toBeNull();
    expect(diskOf(alice.share).stats.treeDeletes ?? 0).toBe(0);
    expect(room.log.length).toBe(logLen);                     // 0 TreeDelete ops reached the relay
    for (const d of [bob, carol]) {
      expect(d.share.files().length).toBe(40);
      expect(d.vfs.paths().filter((p) => p.endsWith(".md") && !p.includes(".obmp-canary")).length).toBe(40);
      expect(realAlerts(d)).toEqual([]);
    }
  });

  it("null arm: with the ADR-06 guard off, the same 35/40 wipe reaches Bob's disk", async () => {
    const files = vault();
    const w = await makeWorld({ names: ["Alice", "Bob"], files, seed: 9 });
    const [alice, bob] = w.dev;
    diskOf(alice.share).h.mutant = { noMassGuard: true };
    const gone = alice.vfs.paths().filter((p) => p.endsWith(".md") && !p.includes(".obmp-canary")).slice(0, 35);
    for (let i = 0; i < gone.length; i++) { alice.vfs.externalDelete(gone[i]!); if (i % 3 === 0) await w.clock.advance(10); }
    await w.clock.advance(10_000);
    expect(alice.peer.alerts()).not.toContain("MASS_DELETE_HELD");
    expect(bob.share.files().length).toBe(5);
  });
});
