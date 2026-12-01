// KA5 (02 5.4, Relay issue 135): two deletions in one disk edit, with a concurrent remote insert between them.
import { describe, expect, it } from "vitest";
import { makeWorld, realAlerts } from "../harness/index.js";

describe("KA5 two deletions in one disk edit", () => {
  it("both deletions land at the right places; the concurrent insert survives", async () => {
    const w = await makeWorld({ files: { "List.md": "keep one REMOVE_A keep two keep three REMOVE_B keep four\n" } });
    const [A, B] = w.dev;
    A.offline(); B.offline(); await w.clock.advance(100);
    A.vfs.externalWrite(A.path("List.md"), "keep one keep two keep three keep four\n");
    B.vfs.externalWrite(B.path("List.md"), "keep one REMOVE_A keep two BOB keep three REMOVE_B keep four\n");
    await w.clock.advance(1000);
    await A.online(); await B.online(); await w.settle(6000);
    const want = "keep one keep two BOB keep three keep four\n";
    expect(A.text("List.md")).toBe(want); expect(B.text("List.md")).toBe(want);
    expect([...realAlerts(A), ...realAlerts(B)]).toEqual([]);
  });
});
