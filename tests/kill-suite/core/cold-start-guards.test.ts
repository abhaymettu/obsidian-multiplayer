// Cold-start data-loss guards (design-gate reader items 18 and 14).
// 18 (ADR-06): a share root that is missing at cold start trips ERR_MASS_DELETE even for a share of 5 or fewer files;
//     no tree delete leaves the device and every other disk keeps its files.
// 14 (6.8): a crash during a first-time materialization write leaves torn bytes on disk; cold start restores the
//     file from the CRDT and never ingests the torn bytes as an edit.
import { describe, expect, it } from "vitest";
import { makeWorld } from "../harness/index.js";

const FILES = { "a.md": "# A\n\nalpha\n", "b.md": "# B\n\nbeta\n", "c.md": "# C\n\ngamma\n" };

describe("cold-start guards", () => {
  it("18: share root missing at cold start trips ERR_MASS_DELETE; 0 files lost anywhere", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: FILES, seed: 18 });
    const [alice, bob] = w.dev;
    await w.settle(3000);
    for (const [rel, body] of Object.entries(FILES)) expect(bob.text(rel)).toBe(body);
    await bob.peer.engine.dispose();
    for (const p of bob.vfs.paths()) if (p.startsWith(bob.root + "/")) bob.vfs.offlineDelete(p);   // the folder is gone (moved away, unmounted)
    await bob.restart(); await w.settle(5000);
    expect(bob.peer.alerts()).toContain("ERR_MASS_DELETE");
    for (const [rel, body] of Object.entries(FILES)) expect(alice.text(rel), rel).toBe(body);
    expect(alice.share.files()).toEqual(Object.keys(FILES));
  });
  it("14: torn first-time write + crash: cold start restores the full file, nothing torn reaches the other disk", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: FILES, seed: 14 });
    const [alice, bob] = w.dev;
    await w.settle(3000);
    const body = "# D\n\n" + "delta line\n".repeat(40);
    bob.vfs.tearNext(bob.path("d.md"), 12);
    alice.vfs.externalWrite(alice.path("d.md"), body);
    for (let t = 0; t < 5000 && bob.text("d.md") === null; t += 50) await w.clock.advance(50);
    expect(bob.text("d.md")?.length).toBe(12);                                    // the torn write happened
    await bob.crash(); await w.settle(5000);
    expect(bob.text("d.md")).toBe(body);
    expect(alice.text("d.md")).toBe(body);
    // R7: the WRITING intent is found through a shadow saved before the write, so the torn bytes are restored in
    // place, never turned into a conflict file that syncs to everyone
    for (const d of [alice, bob]) expect(d.share.files().filter((f) => f.includes("conflict")), d.name).toEqual([]);
    for (const d of [alice, bob]) expect(d.vfs.paths().filter((f) => f.includes("conflict")), d.name).toEqual([]);
  });
});
