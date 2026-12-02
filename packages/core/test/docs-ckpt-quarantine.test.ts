// BUILD-1 design-gate plain 13: a checkpoint snapshot that landed in a cold doc's pending list and later hung the
// decoder is quarantined under sha256(checkpoint_id || doc_id). The respawned Worker resumes by Plan 1 (past the
// checkpoint detach check), and at the next hydration DocSet skipped the quarantined snapshot silently: the doc came
// up on the tail updates alone. A skipped snapshot must reach the engine (lostCheckpoint), which detaches the share.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { DocSet, packPend, type DocSetHooks, type DocStoreIO } from "../src/doc/docs.js";

const id = (() => { const b = new Uint8Array(16); b[0] = 5; return b; })();
const memIO = (): DocStoreIO => { const s = new Map<string, Uint8Array>(), p = new Map<string, Uint8Array[]>();
  return { async getSnap(k) { return s.get(k) ?? null; }, async putSnap(k, v) { s.set(k, v); }, async getPend(k) { return p.get(k) ?? null; }, async putPend(k, v) { p.set(k, v); }, async delPend(k) { p.delete(k); } }; };

describe("quarantined checkpoint snapshot at hydration (plain 13)", () => {
  it("reports the lost checkpoint doc instead of hydrating on the tail alone; a quarantined update stays a plain skip", async () => {
    const r = new LoroDoc(); r.setPeerId(9n); r.getText("body").insert(0, "state before covers_seq\n"); r.commit();
    const snap = r.export({ mode: "snapshot" }); const v = r.oplogVersion();
    r.getText("body").insert(0, "tail "); r.commit(); const tail = r.export({ mode: "update", from: v });
    const ck = "ab".repeat(32), op = "cd".repeat(32);
    const lost: string[] = [];
    const hooks: DocSetHooks & { lostCheckpoint?: (d: Uint8Array, oh: string) => void } = {
      localUpdate() {}, changed() {},
      remoteImport: (oh, f) => { if (oh === ck || oh === op) return false; f(); return true; },
      lostCheckpoint: (_d, oh) => { lost.push(oh); },
    };
    const ds = new DocSet(7n, hooks); ds.io = memIO(); ds.cap = 4;
    ds.register(id);
    await ds.io.putPend([...id].map((x) => x.toString(16).padStart(2, "0")).join(""), [packPend(snap, false, ck, true), packPend(tail, false, op)]);
    await ds.ensure(id); ds.get(id);
    expect(lost).toEqual([ck]);
  });
});
