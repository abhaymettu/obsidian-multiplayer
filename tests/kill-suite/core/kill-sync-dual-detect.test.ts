// P0-5 (Phase 2 synthesis, row P0-5): dual-channel detection. Obsidian Sync skips dot-files, so the 0.1.x
// .obmp-canary-<hex>.md never crossed between a user's devices and dual mode never turned on for a Sync user.
// Now: no canary is written; the plugin reads Sync's settings (syncCovers) and calls setDual; legacy canaries are
// judged (a foreign one still means a second channel copied it) and trashed at boot.
import { describe, expect, it } from "vitest";
import { makeWorld, diskOf, ObsidianSyncSim, SeededRng, type Device } from "../harness/index.js";

const canaries = (d: Device) => d.vfs.paths().filter((p) => /\.obmp-canary-/.test(p));
const dualOn = (d: Device) => (d.share as unknown as { setDual?(on: boolean): Promise<void> }).setDual?.(true);

describe("KILL sync dual detect (P0-5)", () => {
  it("Sync between two devices of one user (dot-files skipped): both run in dual mode from Sync's settings, 0 canaries", async () => {
    const files = { "a.md": "# A\n\nline\n" };
    const w = await makeWorld({ names: ["AliceMac", "Bob", "AliceiPhone"], files, seed: 12, preMount: [{}, {}, files] });
    const [mac, bob, phone] = w.dev as [Device, Device, Device];
    const sync = new ObsidianSyncSim(w.clock, [{ vfs: mac.vfs, root: mac.root }, { vfs: phone.vfs, root: phone.root }], (() => { const r = new SeededRng(5); return () => r.float(); })());
    await sync.start();
    // what the plugin does at boot when Sync covers the share folder
    await dualOn(mac); await dualOn(phone);
    for (let t = 0; t < 5000; t += 50) await w.clock.advance(50);
    expect(diskOf(mac.share).dual).toBe(true);
    expect(diskOf(phone.share).dual).toBe(true);
    expect(diskOf(bob.share).dual).toBe(false);
    for (const d of w.dev) expect(canaries(d)).toEqual([]);
    for (const d of w.dev) expect(d.vfs.log.some((e) => e.path.includes(".obmp-canary-"))).toBe(false);
    // a dual-mode edit on the Mac still reaches every disk once
    mac.vfs.externalWrite(mac.path("a.md"), "# A\n\nline\nmac line\n");
    for (let t = 0; t < 8000; t += 50) await w.clock.advance(50);
    sync.stop();
    for (const d of w.dev) expect(d.text("a.md")).toBe("# A\n\nline\nmac line\n");
  });

  it("legacy canaries are trashed at boot; a foreign one still raises DUAL_CHANNEL; restarts write none", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "a.md": "# A\n" }, seed: 10 });
    const [, bob] = w.dev;
    await w.settle(3000);
    expect(canaries(bob)).toEqual([]);
    expect(bob.peer.alerts()).not.toContain("DUAL_CHANNEL");
    await bob.peer.engine.dispose();
    bob.vfs.offlineWrite(`${bob.root}/.obmp-canary-00112233deadbeef.md`, "obsidian-multiplayer canary x\n");
    bob.vfs.offlineWrite(`${bob.root}/sub/.obmp-canary-0011223344556677.md`, "obsidian-multiplayer canary y\n");
    await bob.restart(); await w.settle(3000);
    expect(bob.peer.alerts()).toContain("DUAL_CHANNEL");
    expect(diskOf(bob.share).dual).toBe(true);
    expect(canaries(bob)).toEqual([]);
    expect(bob.share.files()).toEqual(["a.md"]);
    await bob.restart(); await w.settle(3000);
    expect(canaries(bob)).toEqual([]);
  });

  it("Sync scope at engine start sets dual before the scan; Sync off or the folder excluded turns it off; setDual(false) clears (design-gate C29, U4)", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "a.md": "# A\n" }, seed: 14 });
    const [, bob] = w.dev;
    type E = { setSyncScope(s: { on: boolean; ignore: string[] } | null): Promise<void> };
    type S = { setDual(on: boolean): Promise<void> };
    // explicit setDual is not a latch
    await (bob.share as unknown as S).setDual(true);
    expect(diskOf(bob.share).dual).toBe(true);
    await (bob.share as unknown as S).setDual(false);
    expect(diskOf(bob.share).dual).toBe(false);
    // the plugin hands Sync's scope to the engine at creation: the share is in dual mode when its disk starts
    await bob.peer.engine.dispose();
    await bob.restart({ syncScope: { on: true, ignore: ["Private"] } });
    await w.settle(5000);
    expect(diskOf(bob.share).dual).toBe(true);
    expect(bob.peer.alerts()).not.toContain("DUAL_CHANNEL");
    // Sync settings change while running: the share root is excluded, then Sync is turned off, then on again
    const e = bob.peer.engine as unknown as E;
    await e.setSyncScope({ on: true, ignore: [bob.root] });
    expect(diskOf(bob.share).dual).toBe(false);
    await e.setSyncScope({ on: true, ignore: [] });
    expect(diskOf(bob.share).dual).toBe(true);
    await e.setSyncScope({ on: false, ignore: [] });
    expect(diskOf(bob.share).dual).toBe(false);
  });
});
