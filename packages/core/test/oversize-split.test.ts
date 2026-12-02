// SPEC 5.7 B18: a 3 MiB paste leaves as ordered OP_DELTAs, each body <= 1,049,600 B, and imports back byte-identical.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { DocSet, UPDATE_MAX } from "../src/doc/docs.js";
import * as C from "../src/crypto/index.js";
import { OP_BODY_MAX } from "../src/wire/index.js";

describe("oversize split (B18)", () => {
  it("3 MiB paste splits into ordered ops that each fit and rebuild the text", () => {
    const updates: Uint8Array[] = [];
    const set = new DocSet(7n, { localUpdate: (_id, u) => updates.push(u), changed: () => {} });
    const id = new Uint8Array(16).fill(1);
    const doc = set.get(id);
    doc.getText("body").insert(0, "seed\n"); doc.commit();
    const seedUpdates = updates.splice(0);
    let paste = ""; for (let i = 0; paste.length < 3 * 1024 * 1024; i++) paste += `line ${i} é中😀 lorem ipsum dolor sit amet\n`;
    doc.getText("body").insert(5, paste); doc.commit();
    expect(updates.length).toBeGreaterThan(3);
    const hedger = new C.Hedger(new Uint8Array(32), { fill: (b) => b.fill(9) });
    const keys = C.epochKeys(new Uint8Array(32).fill(2), new Uint8Array(32).fill(3), 0);
    for (const u of updates) {
      expect(u.length).toBeLessThanOrEqual(UPDATE_MAX);
      const op = C.buildOp({ ftype: 0x10, roomId: new Uint8Array(32).fill(3), keys, authorSeed: new Uint8Array(32).fill(4), capId: new Uint8Array(16), lastSeq: 0n, chain16: new Uint8Array(16), parents: [], opId: new Uint8Array(16), plain: C.opPlain(id, 1, u), hedger });
      expect(op.body.length).toBeLessThanOrEqual(OP_BODY_MAX);
    }
    const rebuilt = new LoroDoc(); for (const u of seedUpdates) rebuilt.import(u);
    for (const u of updates) rebuilt.import(u);
    expect(rebuilt.getText("body").toString()).toBe("seed\n" + paste);
    expect(new TextEncoder().encode(rebuilt.getText("body").toString())).toEqual(new TextEncoder().encode(doc.getText("body").toString()));
    set.free();
  });
});
