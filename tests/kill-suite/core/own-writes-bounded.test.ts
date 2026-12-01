// Design-gate plain 15: DiskPeer.ownWrites marks bytes the engine itself is writing so the watcher event for a not
// yet resolved path is not ingested as a new file. A flush that lands ("written") on a path the tree already resolves
// needs no mark afterwards, so the set stays bounded however many remote edits a device writes to disk.
import { describe, expect, it } from "vitest";
import { makeWorld, type Device } from "../harness/index.js";

describe("disk peer own-write marks are released (plain 15)", () => {
  it("40 remote edits flushed to Bob's disk leave no marks behind, and Bob's next local edit still syncs", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "a.md": "v0\n" }, seed: 15 });
    const [alice, bob] = w.dev as [Device, Device];
    for (let i = 1; i <= 40; i++) { alice.vfs.externalWrite(alice.path("a.md"), `v${i}\n`); await w.settle(1500); }
    expect(bob.text("a.md")).toBe("v40\n");
    const ow = (bob.share as unknown as { disk: { ownWrites: Set<string> } }).disk.ownWrites;
    expect(ow.size).toBeLessThanOrEqual(1);
    bob.vfs.externalWrite(bob.path("a.md"), "bob\n");
    await w.settle(3000);
    expect(alice.text("a.md")).toBe("bob\n");
  });
});
