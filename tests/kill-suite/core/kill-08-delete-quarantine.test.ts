// P0-4 (Phase 2 synthesis, row P0-4): a folder delete past the ADR-06 guard (> max(5, 10%) files in one 2 s batch,
// or in the 60 s outbound window) no longer detaches the share. The deletes go to a local, reversible quarantine:
// nothing is sent, the share stays live, and the device offers Share delete | Undo (MASS_DELETE_HELD).
// Undo writes every file back byte for byte from the share; Share delete sends them. DETACHED stays for a missing
// share root (cold-start-guards 18).
import { describe, expect, it } from "vitest";
import { makeWorld, diskOf } from "../harness/index.js";
import type { ShareHandle } from "@obsidian-mp/core";

type Q = { heldDeletes(): Promise<string[]>; shareDeletes(): Promise<number>; undoDeletes(): Promise<number> };
const q = (s: ShareHandle) => s as unknown as Q;
const bytesOf = (d: { vfs: { files: Map<string, { bytes: Uint8Array }> }; path(r: string): string }, rel: string) => [...d.vfs.files.values()].find((f) => (f as unknown as { path: string }).path === d.path(rel))?.bytes ?? null;
const mdCount = (paths: string[]) => paths.filter((p) => p.endsWith(".md") && !p.includes(".obmp-canary")).length;

function vault() {
  const files: Record<string, string> = {};
  for (let i = 0; i < 20; i++) files[`Drafts/d${String(i).padStart(2, "0")}.md`] = `# Draft ${i}\n\nbody ${i} éè \u{1F600}\n- [ ] task ${i}\n`;
  for (let i = 0; i < 6; i++) files[`Main/m${i}.md`] = `main ${i}\n`;
  return files;
}

describe("KILL-08 delete quarantine (P0-4)", () => {
  it("a 20-file folder delete is held (0 sent, 0 detach); Undo restores it byte for byte; edits still sync", async () => {
    const files = vault();
    const w = await makeWorld({ files, seed: 41 });
    const [A, B] = w.dev;
    const room = w.relay.room(A.share.roomIdB64u)!;
    const logLen = room.log.length;
    const drafts = Object.keys(files).filter((p) => p.startsWith("Drafts/"));
    const before = new Map(drafts.map((p) => [p, bytesOf(A, p)!]));

    for (let i = 0; i < drafts.length; i++) { A.vfs.externalDelete(A.path(drafts[i]!)); if (i % 4 === 0) await w.clock.advance(5); }
    await w.clock.advance(10_000);

    expect(A.peer.alerts()).toContain("MASS_DELETE_HELD");
    expect(A.peer.alerts()).not.toContain("ERR_MASS_DELETE");
    expect(diskOf(A.share).detached).toBeNull();
    expect(diskOf(A.share).stats.treeDeletes ?? 0).toBe(0);
    expect(room.log.length).toBe(logLen);                       // 0 deletes reached the relay
    expect((await q(A.share).heldDeletes()).sort()).toEqual([...drafts].sort());
    expect(A.share.fileState(A.path("Main/m0.md"))).not.toBe("DETACHED");
    expect(B.share.files().length).toBe(26);
    expect(mdCount(B.vfs.paths())).toBe(26);

    // Undo: every file comes back byte for byte
    expect(await q(A.share).undoDeletes()).toBe(20);
    await w.clock.advance(3000);
    for (const p of drafts) expect(bytesOf(A, p)).toEqual(before.get(p));
    expect(await q(A.share).heldDeletes()).toEqual([]);
    expect(room.log.length).toBe(logLen);                       // the undo sent nothing either
    expect(diskOf(A.share).detached).toBeNull();

    // the share still works both ways: an edit on a restored file and a remote edit both land
    A.vfs.externalWrite(A.path("Drafts/d03.md"), "# Draft 3\n\nedited after undo\n");
    await w.clock.advance(6000);
    expect(B.text("Drafts/d03.md")).toBe("# Draft 3\n\nedited after undo\n");
    B.vfs.externalWrite(B.path("Main/m1.md"), "main 1 from Bob\n");
    await w.clock.advance(6000);
    expect(A.text("Main/m1.md")).toBe("main 1 from Bob\n");
    expect(A.peer.alerts()).not.toContain("ERR_MASS_DELETE");
  });

  it("Share delete sends the held deletes; a file that came back before the choice is kept", async () => {
    const files = vault();
    const w = await makeWorld({ files, seed: 42 });
    const [A, B] = w.dev;
    const drafts = Object.keys(files).filter((p) => p.startsWith("Drafts/"));
    for (const p of drafts) A.vfs.externalDelete(A.path(p));
    await w.clock.advance(5000);
    expect((await q(A.share).heldDeletes()).length).toBe(20);
    // a later delete while held joins the quarantine, not the relay
    A.vfs.externalDelete(A.path("Main/m5.md"));
    await w.clock.advance(5000);
    expect((await q(A.share).heldDeletes()).length).toBe(21);
    expect(B.share.files().length).toBe(26);
    // one file comes back (editor restore) before the user picks Share delete
    A.vfs.externalWrite(A.path("Drafts/d00.md"), files["Drafts/d00.md"]!);
    await w.clock.advance(100);
    expect(await q(A.share).shareDeletes()).toBe(20);
    await w.clock.advance(6000);
    expect(B.share.files().sort()).toEqual(["Drafts/d00.md", "Main/m0.md", "Main/m1.md", "Main/m2.md", "Main/m3.md", "Main/m4.md"]);
    expect(B.text("Drafts/d00.md")).toBe(files["Drafts/d00.md"]);
    // Bob's own inbound breaker (AINV-04) still reviews a 20-file remote delete: the first few trash, the rest stay on
    // his disk behind ERR_MASS_WIPE_REMOTE (Alice's confirmation is hers, not his)
    expect(B.peer.alerts()).toContain("ERR_MASS_WIPE_REMOTE");
    expect(mdCount(B.vfs.paths())).toBeGreaterThan(6);
    expect(B.text("Drafts/d19.md")).toBe(files["Drafts/d19.md"]);
    expect(diskOf(A.share).detached).toBeNull();
  });

  it("every file deleted offline, share folder kept: cold start holds them (no detach), Undo restores (design-gate C18, C23)", async () => {
    const files = vault();
    const w = await makeWorld({ files, seed: 43 });
    const [A, B] = w.dev;
    await w.settle(3000);
    const all = Object.keys(files);
    const before = new Map(all.map((p) => [p, bytesOf(A, p)!]));
    await A.peer.engine.dispose();
    for (const p of all) A.vfs.offlineDelete(A.path(p));          // the files go, the folder stays
    expect(await A.vfs.exists(A.root)).toBe(true);
    await A.restart(); await w.settle(5000);
    expect(A.peer.alerts()).not.toContain("ERR_MASS_DELETE");
    expect(A.peer.alerts()).toContain("MASS_DELETE_HELD");
    expect(diskOf(A.share).detached).toBeNull();
    expect((await q(A.share).heldDeletes()).sort()).toEqual([...all].sort());
    expect(B.share.files().length).toBe(26);
    expect(await q(A.share).undoDeletes()).toBe(26);
    await w.clock.advance(3000);
    for (const p of all) expect(bytesOf(A, p), p).toEqual(before.get(p));
  });

  it("a held file that comes back at its own path leaves the quarantine and takes remote edits again (design-gate U8)", async () => {
    const files = vault();
    const w = await makeWorld({ files, seed: 44 });
    const [A, B] = w.dev;
    const drafts = Object.keys(files).filter((p) => p.startsWith("Drafts/"));
    for (const p of drafts) A.vfs.externalDelete(A.path(p));
    await w.clock.advance(5000);
    expect((await q(A.share).heldDeletes()).length).toBe(20);
    A.vfs.externalWrite(A.path("Drafts/d01.md"), files["Drafts/d01.md"]!);   // restored from the editor's history
    await w.clock.advance(3000);
    expect(await q(A.share).heldDeletes()).not.toContain("Drafts/d01.md");
    B.vfs.externalWrite(B.path("Drafts/d01.md"), files["Drafts/d01.md"]! + "from Bob\n");
    await w.clock.advance(5000);
    expect(A.text("Drafts/d01.md")).toBe(files["Drafts/d01.md"]! + "from Bob\n");
    expect((await q(A.share).heldDeletes()).length).toBe(19);
  });
});
