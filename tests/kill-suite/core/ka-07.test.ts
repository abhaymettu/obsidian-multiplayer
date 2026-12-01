// KA7 (02 5.4, Relay issue 136): a remote rename with Obsidian's link updater. Alice renames in the app; her link
// updater rewrites the link in Index.md, which syncs as an ordinary edit. Bob applies the rename with
// DiskPort.rename (Vault.rename), never delete + create, so no second link rewrite and no trash.
import { describe, expect, it } from "vitest";
import { trial } from "./arms/ka-07.js";
import { realAlerts } from "../harness/index.js";

describe("KA7 remote rename with the link updater", () => {
  it("spec: Bob renames via DiskPort.rename, 0 trash, link rewritten once", async () => {
    const { A, B, trash, rename } = await trial(false);
    expect(rename).toBe(1); expect(trash).toBe(0);
    expect(B.text("Notes/SpecA.md")).toBeNull();
    expect(B.text("Notes/SpecA-Final.md")).toBe("spec a body\n");
    expect(B.text("Index.md")).toBe("see [[SpecA-Final]] for details\n");
    expect(A.share.files()).toEqual(["Index.md", "Notes/SpecA-Final.md"]);
    expect(B.share.files()).toEqual(["Index.md", "Notes/SpecA-Final.md"]);
    expect([...realAlerts(A), ...realAlerts(B)]).toEqual([]);
  });
});
