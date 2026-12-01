// AKILL-07 core half (UNIFIED-SPEC 6.3): bounded frontmatter, 5,000-deep .base/.canvas and non-finite canvas
// coordinates go DRAFT within 10 ms with 0 stack overflows, 1,000 concurrent CSV rows merge into valid CSV (I-CSV-1..4).
// .jsonl I-REC-1 at the doc layer (records kind). Agent half (grep budget, .jsonl validation, formula escape): tests/kill-suite/agent (BUILD-4).
import { describe, expect, it } from "vitest";
import { csvMerge, depthPoison, fmLarge, jsonlMerge } from "./arms/akill-07.js";

describe("AKILL-07 structured poisoning (core)", () => {
  it("15,000-item frontmatter edit <= 30 ms, heap delta <= 16 MiB (or opaque past caps), round-trips", () => {
    fmLarge();   // warm the parser
    const r = fmLarge();
    console.log("akill-07 fm", JSON.stringify(r));
    expect(r.threw).toBeNull();
    expect(r.roundTrip).toBe(true);
    expect(r.ms).toBeLessThanOrEqual(30);
    expect(r.heapMiB).toBeLessThanOrEqual(16);
  });
  it("5,000-deep .base/.canvas, non-finite or far canvas coordinates, 5,001 nodes: DRAFT within 10 ms, 0 overflows", () => {
    depthPoison();
    const r = depthPoison();
    console.log("akill-07 depth", JSON.stringify(r));
    for (const c of r) { expect(c.err, c.path).toBeNull(); expect(c.overflow, c.path).toBe(false); expect(c.draft, c.path).toBe(true); if (c.path !== "many.canvas") expect(c.ms, c.path).toBeLessThanOrEqual(10); }   // 10 ms: deep and non-finite (6.3); the node cap is DRAFT only
  });
  it("1,000 concurrent CSV rows from 10 writers: valid CSV, 0 column shifts, 0 dropped, order-free, edit beats delete, raw formula byte-exact", () => {
    const r = csvMerge();
    console.log("akill-07 csv", JSON.stringify(r));
    expect(r.kindCsv).toBe(true);
    expect(r.parses).toBe(true);
    expect(r.header).toBe(true);
    expect(r.records).toBe(1005);
    expect(r.dropped).toBe(0);
    expect(r.shifted).toBe(0);
    expect(r.alien).toBe(0);
    expect(r.orderFree).toBe(true);
    expect(r.editBeatsDelete).toBe(true);
    expect(r.sameCell).toBe(true);
    expect(r.formulaExact).toBe(true);
  });
  it(".jsonl from 10 writers (I-REC-1): every line byte-equal to a written line, appends contiguous, CRLF kept, edit beats delete, converges", () => {
    const r = jsonlMerge();
    console.log("akill-07 jsonl", JSON.stringify(r));
    expect(r.kind).toBe("records");
    expect(r.alien).toBe(0);
    expect(r.appended).toBe(1000);
    expect(r.contiguous).toBe(true);
    expect(r.crlf).toBe(true);
    expect(r.converged).toBe(true);
    expect(r.w1Kept).toBe(true);
    expect(r.race).toBe(2);
  });
});
