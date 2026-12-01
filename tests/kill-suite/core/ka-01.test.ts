// KA1 (02 5.4, C4a): head-diff ingest loses a remote edit. A remote edit reaches Alice's CRDT; before her flush
// lands, another program edits the file on her disk from the old content. Diffing against the head would revert
// the remote edit; the spec diffs against the version last written (F_w) and keeps both.
import { describe, expect, it } from "vitest";
import { ka1Trial } from "./arms/ka-01.js";

describe("KA1 head-diff ingest loses a remote edit", () => {
  it("spec: base = F_w keeps both edits on both disks (20 seeds)", async () => {
    for (let s = 1; s <= 20; s++) { const x = await ka1Trial(s, false); expect(x.a, `seed ${s}`).toBe(x.want); expect(x.b, `seed ${s}`).toBe(x.want); expect(x.alerts).toEqual([]); }
  });
});
