// KA6 (02 5.4, Relay issue 139): an astral character replaced on disk. U+1F6A7 and U+1F500 share the high
// surrogate; a UTF-16 diff that splits the pair would write U+FFFD. The diff works on code points (6.4).
import { describe, expect, it } from "vitest";
import { makeWorld, realAlerts } from "../harness/index.js";

describe("KA6 astral character replaced on disk", () => {
  it("no U+FFFD, no lone surrogate, exact bytes on both disks, concurrent edit kept", async () => {
    const w = await makeWorld({ files: { "Status.md": "build \u{1F6A7} in progress\nsecond line\n" } });
    const [A, B] = w.dev;
    A.offline(); B.offline(); await w.clock.advance(100);
    A.vfs.externalWrite(A.path("Status.md"), "build \u{1F500} in progress\nsecond line\n");
    B.vfs.externalWrite(B.path("Status.md"), "build \u{1F6A7} in progress\nsecond line edited\n");
    await w.clock.advance(1000);
    await A.online(); await B.online(); await w.settle(6000);
    const want = "build \u{1F500} in progress\nsecond line edited\n";
    for (const d of w.dev) {
      const t = d.text("Status.md")!;
      expect(t).toBe(want);
      expect(t.includes("�")).toBe(false);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test((await d.share.read(d.path("Status.md"))).text)).toBe(false);
    }
    expect([...realAlerts(A), ...realAlerts(B)]).toEqual([]);
  });
});
