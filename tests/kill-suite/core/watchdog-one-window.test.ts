// SPEC 4.3 item 5 (design-gate C14 on cee7ed5): one watchdog window covers the judge and the import of one entry. A
// live disk edit from Alice is a non-barrier entry on a derived peer, so Bob's importRun judges it (PB, on the doc's
// shadow) and then imports it. Before: the judge ran in one 300 ms window and the import in a second, so an entry could
// spend up to 600 ms decoding without a trip. The test counts the distinct windows of Bob that hold a decode of the
// marked entry's bytes (LoroDoc.import / importBatch); Alice's own local import of the same bytes runs outside any of
// Bob's windows and is not counted.
import { afterEach, describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { makeWorld } from "../harness/index.js";

const MARK = "XONEWINX-c14";
const m = new TextEncoder().encode(MARK);
const has = (b: Uint8Array) => { outer: for (let i = 0; i + m.length <= b.length; i++) { for (let j = 0; j < m.length; j++) if (b[i + j] !== m[j]) continue outer; return true; } return false; };
const origImport = LoroDoc.prototype.import, origBatch = LoroDoc.prototype.importBatch;
afterEach(() => { LoroDoc.prototype.import = origImport; LoroDoc.prototype.importBatch = origBatch; });

describe("one watchdog window per entry: judge and import (C14)", () => {
  it("Bob judges and imports Alice's live disk edit inside a single window", async () => {
    let win = 0, open = 0;                       // open: the id of Bob's window in progress, 0 when none
    const decodesIn = new Map<number, number>(); // window id -> decodes of marked bytes
    const bob = { onImport: (phase: 0 | 1) => { if (phase === 0) open = ++win; else open = 0; } };
    const w = await makeWorld({ files: { "n.md": "line 0\n", "other.md": "x\n" }, seed: 61, internals: [undefined, bob] });
    const [A, B] = w.dev;
    await w.clock.advance(3000);
    expect(B.text("n.md")).toBe("line 0\n");
    const note = (b: Uint8Array) => { if (open && has(b)) decodesIn.set(open, (decodesIn.get(open) ?? 0) + 1); };
    LoroDoc.prototype.import = function (this: LoroDoc, bytes: Uint8Array) { note(bytes); return origImport.call(this, bytes); } as typeof origImport;
    LoroDoc.prototype.importBatch = function (this: LoroDoc, list: Uint8Array[]) { for (const b of list) note(b); return origBatch.call(this, list); } as typeof origBatch;
    const body = `line 0\n${MARK}\n`;
    A.vfs.externalWrite(A.path("n.md"), body);
    await w.clock.advance(3000);
    expect(B.text("n.md")).toBe(body);
    const wins = [...decodesIn.entries()];
    // the judge's shadow import and the doc import both happened under Bob's watchdog...
    expect(wins.reduce((n, [, c]) => n + c, 0), `windows ${JSON.stringify(wins)}`).toBeGreaterThanOrEqual(2);
    // ...in one window
    expect(wins.length, `windows ${JSON.stringify(wins)}`).toBe(1);
  }, 60_000);
});
