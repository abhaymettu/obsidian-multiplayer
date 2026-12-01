// The attribution ledger (AINV-10) persists incrementally: the stored bytes stay exactly the JSON of the whole ledger
// (old stores load unchanged), each save serializes only rows added since the last one, and a replaced or shortened
// ledger array is serialized again from the start.
import { describe, expect, it } from "vitest";
import { FakeClock, MemRelay, makePeer, MemEditor } from "../harness/index.js";

type Row = { doc: string; peer: string; from: number; to: number; cap: string; seq: number };
type ShareLike = { ledger: Row[]; ledgerBytes(): Uint8Array; roomIdB64u: string };

describe("attribution ledger persistence", () => {
  it("stored ledger equals JSON of the in-memory ledger across saves, and survives array replacement", async () => {
    const clock = new FakeClock(); const relay = new MemRelay({ now: () => clock.now() });
    const a = makePeer(relay, clock, 73);
    const sa = await a.engine.createShare("notes/l.md", "note"); await clock.advance(100);
    const ea = new MemEditor(new Uint8Array(16), ""); const ba = await sa.bind("notes/l.md", ea);
    const sh = sa as unknown as ShareLike;
    const stored = async () => new TextDecoder().decode((await a.store.get("ledger", sh.roomIdB64u))!);
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 40; i++) { ba.local([{ from: 0, to: 0, insert: "k" }]); ea.doc = "k" + ea.doc; await clock.advance(16); }
      await clock.advance(1500);
      expect(sh.ledger.length).toBeGreaterThan(40 * round);
      expect(await stored()).toBe(JSON.stringify(sh.ledger));
    }
    // a replaced, shorter ledger (as loadLedger does) is serialized from the start, not appended to the old text
    sh.ledger = sh.ledger.slice(0, 3);
    expect(new TextDecoder().decode(sh.ledgerBytes())).toBe(JSON.stringify(sh.ledger));
    sh.ledger.length = 1;
    expect(new TextDecoder().decode(sh.ledgerBytes())).toBe(JSON.stringify(sh.ledger));
    sh.ledger = [];
    expect(new TextDecoder().decode(sh.ledgerBytes())).toBe("[]");
  });
});
