// Base selection ties (02 2.8, SPEC 6.4). An external edit that rewrites exactly what the previous version changed
// ("v1" -> "v2" after "v0" -> "v1") costs the same from the previous version and from the one before it. The paper's
// tie rule ("toward the older version") picks "v0", and the merge with the head brings the deleted "1" back: one
// writer saving "v2" got "v12" on every device. Ties go to the newer version, so a lone writer's bytes are kept
// verbatim and every device converges to them.
import { describe, expect, it } from "vitest";
import { makeWorld, type Device } from "../harness/index.js";

describe("base selection breaks cost ties toward the newer version", () => {
  it("one writer, 20 one-character rewrites: disk and every peer hold exactly the last bytes after each save", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "a.md": "v0\n" }, seed: 28 });
    const [alice, bob] = w.dev as [Device, Device];
    for (let i = 1; i <= 20; i++) {
      alice.vfs.externalWrite(alice.path("a.md"), `v${i}\n`);
      await w.settle(1500);
      expect(alice.text("a.md"), `step ${i}`).toBe(`v${i}\n`);
      expect(bob.text("a.md"), `step ${i}`).toBe(`v${i}\n`);
    }
  });
  it("a line rewritten back and forth (Linter-style) never keeps both versions", async () => {
    const w = await makeWorld({ names: ["Alice", "Bob"], files: { "b.md": "# Title\n\nbody\n" }, seed: 29 });
    const [alice, bob] = w.dev as [Device, Device];
    const seq = ["# title\n\nbody\n", "# Title\n\nbody\n", "# TITLE\n\nbody\n", "# Title\n\nbody\n"];
    for (const s of seq) { alice.vfs.externalWrite(alice.path("b.md"), s); await w.settle(1500); expect(alice.text("b.md")).toBe(s); expect(bob.text("b.md")).toBe(s); }
  });
});
