// BUILD-1 open item: dual-channel mode (Obsidian Sync or another sync tool also writes the vault, SPEC 6.10) kept every
// version older than F_w as a base candidate, so a lone writer could still hit the "v90" shape: "v9" -> "v10" is
// cheaper from this device's own older "v1" (insert "0") than from F_w "v9", and the merge with the head wrote "v90".
// Older candidates stay in dual mode only when another device projected them (a stamp that is not this device's).
import { describe, expect, it } from "vitest";
import { makeWorld, diskOf, type Device } from "../harness/index.js";

describe("dual-channel base selection keeps a lone writer's bytes", () => {
  it("one writer with dual-channel on, 20 rewrites v1..v20: disk and every peer hold exactly the last bytes", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "a.md": "v0\n" }, seed: 31 });
    const [alice, bob] = w.dev as [Device, Device];
    diskOf(alice.share).dual = true; diskOf(bob.share).dual = true;
    for (let i = 1; i <= 20; i++) {
      alice.vfs.externalWrite(alice.path("a.md"), `v${i}\n`);
      await w.settle(6000);
      expect(alice.text("a.md"), `step ${i}`).toBe(`v${i}\n`);
      expect(bob.text("a.md"), `step ${i}`).toBe(`v${i}\n`);
    }
  });
});
