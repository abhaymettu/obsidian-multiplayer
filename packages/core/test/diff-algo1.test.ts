// SPEC 6.4 diff ALGO = 1: round trip (I3), surrogates, CRLF, determinism, ties to the earliest position.
import { describe, expect, it } from "vitest";
import { applySplices, diffAlgo1 } from "../src/disk/algo1.js";

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const ALPHA = ["a", "b", "c", " ", "\n", "\r\n", "é", "中", "😀", "#", "-"];

describe("diff ALGO = 1", () => {
  it("round-trips 2,000 random edits byte-exact", () => {
    const r = rng(42);
    for (let t = 0; t < 2000; t++) {
      let base = ""; const n = Math.floor(r() * 200); for (let i = 0; i < n; i++) base += ALPHA[Math.floor(r() * ALPHA.length)];
      const arr = Array.from(base); const k = Math.floor(r() * 6);
      for (let j = 0; j < k; j++) { const at = Math.floor(r() * (arr.length + 1)); if (r() < 0.5 && arr.length) arr.splice(at, Math.floor(r() * 5)); else arr.splice(at, 0, ...Array.from({ length: 1 + Math.floor(r() * 6) }, () => ALPHA[Math.floor(r() * ALPHA.length)])); }
      const disk = arr.join("");
      const sp = diffAlgo1(base, disk);
      expect(applySplices(base, sp)).toBe(disk);
      for (const s of sp) { expect(s.pos >= 0 && s.pos + s.del <= base.length).toBe(true); const c = base.charCodeAt(s.pos); expect(c >= 0xdc00 && c <= 0xdfff).toBe(false); }
      expect(diffAlgo1(base, disk)).toEqual(sp);
    }
  });
  it("identical input gives no splices; CRLF change is a minimal splice", () => {
    expect(diffAlgo1("a\r\nb\r\n", "a\r\nb\r\n")).toEqual([]);
    expect(diffAlgo1("a\r\nb\r\n", "a\nb\r\n")).toEqual([{ pos: 1, del: 1, insert: "" }]);
  });
  it("ties go to the earliest position", () => {
    expect(diffAlgo1("aaaa", "aaaaa")).toEqual([{ pos: 0, del: 0, insert: "a" }]);
    expect(diffAlgo1("xx\nxx\n", "xx\n")).toEqual([{ pos: 0, del: 3, insert: "" }]);
  });
  it("splices are ordered end to start and anchored on unique lines", () => {
    const base = "# T\nalpha\nbeta\ngamma\n", disk = "# T\nALPHA\nbeta\ngamma!\n";
    const sp = diffAlgo1(base, disk);
    for (let i = 1; i < sp.length; i++) expect(sp[i - 1].pos).toBeGreaterThan(sp[i].pos);
    expect(applySplices(base, sp)).toBe(disk);
  });
});
