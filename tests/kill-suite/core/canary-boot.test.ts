// Dual-channel canary at cold start (6.10, design-gate reader 10 / R5). A foreign canary already on disk at boot
// (Obsidian Sync copied another device's canary while this one was closed) turns on dual-channel mode with the
// DUAL_CHANNEL alert, and a restart reuses this device's canary instead of leaving a new one behind each boot.
import { describe, expect, it } from "vitest";
import { makeWorld } from "../harness/index.js";

describe("canary at cold start", () => {
  it("a foreign canary present at boot raises DUAL_CHANNEL; restarts leave one own canary", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "a.md": "# A\n" }, seed: 10 });
    const [, bob] = w.dev;
    await w.settle(3000);
    const canaries = () => bob.vfs.paths().filter((p) => /\.obmp-canary-/.test(p));
    expect(canaries()).toHaveLength(1);
    await bob.restart(); await w.settle(2000);
    expect(canaries(), "restart reuses the canary").toHaveLength(1);
    expect(bob.peer.alerts()).not.toContain("DUAL_CHANNEL");
    await bob.peer.engine.dispose();
    bob.vfs.offlineWrite(`${bob.root}/.obmp-canary-00112233deadbeef.md`, "obsidian-multiplayer canary x\n");
    await bob.restart(); await w.settle(2000);
    expect(bob.peer.alerts()).toContain("DUAL_CHANNEL");
    expect(canaries()).toHaveLength(2);
  });
});
