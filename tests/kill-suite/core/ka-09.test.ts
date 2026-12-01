// KA9 (02 5.4, 2.10): mount onto a non-empty folder. Bob already has a different a.md where the share mounts.
// No merge without a common base: the share's text wins the path, Bob's bytes go beside it as a conflict file
// and into the attic. 0 bytes lost; Bob's unrelated local file joins the share.
import { describe, expect, it } from "vitest";
import { makeWorld, realAlerts } from "../harness/index.js";

describe("KA9 mount onto a non-empty folder", () => {
  it("conflict file keeps Bob's bytes; share text at the path; identical files adopted", async () => {
    const w = await makeWorld({
      files: { "a.md": "alice version\n", "same.md": "identical\n" },
      preMount: [{}, { "a.md": "bob private draft\n", "same.md": "identical\n", "mine.md": "bob only\n" }],
    });
    const [A, B] = w.dev;
    expect(B.text("a.md")).toBe("alice version\n");
    const conflicts = B.vfs.paths().filter((p) => p.startsWith(B.path("a (conflict Bob ")));
    expect(conflicts.length).toBe(1);
    expect(B.vfs.text(conflicts[0])).toBe("bob private draft\n");
    expect(B.text("same.md")).toBe("identical\n");
    expect(B.vfs.paths().filter((p) => p.includes("same (conflict"))).toEqual([]);
    expect(A.text("mine.md")).toBe("bob only\n");
    expect(A.text("a.md")).toBe("alice version\n");
    expect([...realAlerts(A), ...realAlerts(B)]).toEqual([]);
  });
});
