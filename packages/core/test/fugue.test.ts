// FM-15: concurrent inserts at one position never interleave character by character (Loro Fugue).
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";

describe("fugue non-interleaving", () => {
  it("two peers typing words at the same spot keep each word contiguous", () => {
    const a = new LoroDoc(); a.setPeerId(1n); const b = new LoroDoc(); b.setPeerId(2n);
    a.getText("body").insert(0, "[]"); a.commit(); b.import(a.export({ mode: "update" }));
    const wa = "alpha bravo charlie", wb = "xray yankee zulu";
    for (let i = 0; i < wa.length; i++) { a.getText("body").insert(1 + i, wa[i]); a.commit(); }
    for (let i = 0; i < wb.length; i++) { b.getText("body").insert(1 + i, wb[i]); b.commit(); }
    a.import(b.export({ mode: "update" })); b.import(a.export({ mode: "update" }));
    const ta = a.getText("body").toString();
    expect(ta).toBe(b.getText("body").toString());
    expect(ta === `[${wa}${wb}]` || ta === `[${wb}${wa}]`).toBe(true);
  });
  it("backward typing (insert at the same index each time) stays contiguous", () => {
    const a = new LoroDoc(); a.setPeerId(1n); const b = new LoroDoc(); b.setPeerId(2n);
    for (const ch of "olleh") { a.getText("body").insert(0, ch); a.commit(); }
    for (const ch of "dlrow") { b.getText("body").insert(0, ch); b.commit(); }
    a.import(b.export({ mode: "update" }));
    const t = a.getText("body").toString();
    expect(t === "helloworld" || t === "worldhello").toBe(true);
  });
});
