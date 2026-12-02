// P0-1 kill: a line or section moved on one side and a line edited on the other never merges the edit onto the
// wrong line. merge3 (the disk rejoin) either returns exactly theirs-with-the-edit or null (conflict file); the
// ingest diff of a pure line move is whole-line splices only. Also: concurrent list appends and a side that already
// holds the other side's edit merge instead of conflicting.
import { describe, expect, it } from "vitest";
import { applySplices, diffAlgo1 } from "../../../packages/core/src/disk/algo1.js";
import { merge3 } from "../../../packages/core/src/disk/merge3.js";

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const WORDS = ["line", "note", "item", "task", "alpha", "beta", "the", "and", "é", "中文", "😀"];

describe("kill-section-move (P0-1)", () => {
  it("brief repro: swapped lines + edit on alpha never puts '!' on beta", () => {
    const base = "alpha line\nbeta line\n", theirs = "beta line\nalpha line\n", ours = "alpha line!\nbeta line\n";
    const sp = diffAlgo1(base, theirs);
    for (const s of sp) { expect(s.pos === 0 || base[s.pos - 1] === "\n").toBe(true); expect(s.insert === "" || s.insert.endsWith("\n")).toBe(true); }
    const m = merge3(base, ours, theirs);
    expect(m === null || m === "beta line\nalpha line!\n").toBe(true);
    expect(m ?? "").not.toContain("beta line!");
  });

  it("0 line teleports over 3,000 random section moves with a concurrent line edit", () => {
    const r = rng(7); let merged = 0, conflicts = 0, teleports = 0;
    const examples: string[] = [];
    for (let t = 0; t < 3000; t++) {
      const n = 3 + Math.floor(r() * 14);
      // lines share long tails on purpose (the ALGO = 1 trap): "<word> ... line"
      const L = Array.from({ length: n }, (_, i) => `${WORDS[Math.floor(r() * WORDS.length)]} ${i} ${r() < 0.5 ? "shared tail line" : "x"}\n`);
      const base = L.join("");
      // theirs: move a contiguous section [s, s+k) to position d
      const s = Math.floor(r() * n), k = 1 + Math.floor(r() * Math.min(4, n - s));
      const sec = L.slice(s, s + k), rest = [...L.slice(0, s), ...L.slice(s + k)];
      const d = Math.floor(r() * (rest.length + 1));
      const T = [...rest.slice(0, d), ...sec, ...rest.slice(d)];
      const theirs = T.join("");
      if (theirs === base) continue;
      // ours: edit one line (append, prepend or mid insert)
      const e = Math.floor(r() * n), body = L[e].slice(0, -1);
      const mode = Math.floor(r() * 3), ins = r() < 0.5 ? "!" : " EDIT";
      const edited = (mode === 0 ? body + ins : mode === 1 ? ins + body : body.slice(0, 2) + ins + body.slice(2)) + "\n";
      const O = [...L]; O[e] = edited; const ours = O.join("");
      const want = T.map((x) => (x === L[e] ? edited : x)).join("");
      // the ingest diff of a pure move is whole lines
      for (const sp of diffAlgo1(base, theirs)) {
        expect(sp.pos === 0 || base[sp.pos - 1] === "\n").toBe(true);
        expect(sp.del === 0 || base[sp.pos + sp.del - 1] === "\n").toBe(true);
        expect(sp.insert === "" || sp.insert.endsWith("\n")).toBe(true);
      }
      const m = merge3(base, ours, theirs);
      if (m === null) conflicts++;
      else if (m === want) merged++;
      else { teleports++; if (examples.length < 3) examples.push(JSON.stringify({ base, ours, theirs, m })); }
    }
    expect(examples).toEqual([]);
    expect(teleports).toBe(0);
    expect(merged).toBeGreaterThan(1000);            // an edit outside the moved section still merges cleanly
    expect(conflicts + merged).toBeGreaterThan(2500);
  });

  it("ingest diff still round-trips on line moves", () => {
    const r = rng(11);
    for (let t = 0; t < 500; t++) {
      const L = Array.from({ length: 2 + Math.floor(r() * 10) }, (_, i) => `${WORDS[i % WORDS.length]} ${Math.floor(r() * 3)} tail\n`);
      const T = [...L].sort(() => r() - 0.5);
      expect(applySplices(L.join(""), diffAlgo1(L.join(""), T.join("")))).toBe(T.join(""));
      expect(applySplices(L.join(""), diffAlgo1(L.join(""), T.join(""), 0))).toBe(T.join(""));
    }
  });

  it("concurrent list appends both land, theirs first", () => {
    expect(merge3("- a\n", "- a\n- b\n", "- a\n- c\n")).toBe("- a\n- c\n- b\n");
    expect(merge3("# T\n- a\n\nend\n", "# T\n- a\n- mine\n\nend\n", "# T\n- a\n- theirs\n\nend\n")).toBe("# T\n- a\n- theirs\n- mine\n\nend\n");
    // a mid-line insert at one point still has no known order
    expect(merge3("ab\n", "aXb\n", "aYb\n")).toBeNull();
  });

  it("3-way rejoin: a side that already holds the other's edit merges (ABSORB re-merge)", () => {
    expect(merge3("- [ ] a\n", "- [x] a\n", "- [x] b\n")).toBe("- [x] b\n");
    expect(merge3("one\ntwo\nthree\n", "one\nTWO\nthree\n", "one\nTWO\nthree\nfour\n")).toBe("one\nTWO\nthree\nfour\n");
    expect(merge3("a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n")).toBe("A\nb\nC\n");
    expect(merge3("a b c\n", "a X c\n", "a Y c\n")).toBeNull();
  });
});
