// Carbon S3: structured-data DoS. A 20,000-item frontmatter list edited on disk merges in bounded memory (no dense
// (n+1)x(m+1) LCS table); a deeply nested Canvas or Bases value is unparseable text (DRAFT, nothing enters the CRDT),
// never a stack overflow and never a value deep enough to break the Loro WASM instance.
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { ingestFm, parseFm, projectFm, splitFm } from "../src/doc/fm.js";
import { ingestStructured, projectStructured, sameStructured } from "../src/doc/structured.js";

const fmText = (items: string[]) => `---\ntags:\n${items.map((i) => `  - ${i}`).join("\n")}\n---\n`;
const ingestText = (doc: LoroDoc, text: string) => {
  const s = splitFm(text); const p = parseFm(s.fm!.open, s.fm!.block, s.fm!.close);
  if (p === "invalid") throw new Error("invalid"); ingestFm(doc, p); doc.commit();
};

describe("structured-data limits", () => {
  it("20,000-item frontmatter list reversed on disk: correct result, bounded heap", () => {
    const items = Array.from({ length: 20000 }, (_, i) => `t${i}`);
    const doc = new LoroDoc();
    ingestText(doc, fmText(items));
    const rev = [...items].reverse();
    const heap0 = process.memoryUsage().heapUsed;
    ingestText(doc, fmText(rev));
    const grew = process.memoryUsage().heapUsed - heap0;
    expect(projectFm(doc)).toBe(fmText(rev));
    expect(grew).toBeLessThan(256 * 1024 * 1024);
    // one item edited in the middle stays a small edit (prefix/suffix kept)
    const mid = [...rev]; mid[10000] = "changed";
    ingestText(doc, fmText(mid));
    expect(projectFm(doc)).toBe(fmText(mid));
  }, 30000);   // U5: three 20,000-item YAML parses take ~1.5 s each on a loaded box; the bar here is memory, not time

  for (const depth of [10000, 100000]) {
    it(`Canvas node field nested ${depth} deep: DRAFT, no throw, Loro still usable`, () => {
      const doc = new LoroDoc();
      const ok = `{"nodes":[{"id":"a","type":"text","text":"hi","x":0,"y":0,"width":10,"height":10}],"edges":[]}`;
      expect(ingestStructured(doc, "b.canvas", ok)).toBe(true); doc.commit();
      const before = projectStructured(doc, "b.canvas");
      const deep = "[".repeat(depth) + "]".repeat(depth);
      const bad = `{"nodes":[{"id":"a","type":"text","text":"hi","x":0,"y":0,"width":10,"height":10,"extra":${deep}}],"edges":[]}`;
      expect(ingestStructured(doc, "b.canvas", bad)).toBe(false); doc.commit();
      expect(projectStructured(doc, "b.canvas")).toBe(before);
      expect(sameStructured("b.canvas", bad, bad + " ")).toBe(false);
      const fresh = new LoroDoc(); fresh.getText("t").insert(0, "alive"); expect(fresh.getText("t").toString()).toBe("alive");
    });
  }

  it("frontmatter value nested 100,000 deep: invalid (DRAFT), no throw", () => {
    const deep = "[".repeat(100000) + "]".repeat(100000);
    expect(parseFm("---\n", `a: ${deep}\n`, "---\n")).toBe("invalid");
  });

  it("Bases value nested 100,000 deep (flow YAML): DRAFT, no throw", () => {
    const doc = new LoroDoc();
    expect(ingestStructured(doc, "v.base", "views:\n  - type: table\n    name: T\n")).toBe(true); doc.commit();
    const before = projectStructured(doc, "v.base");
    const deep = "[".repeat(100000) + "]".repeat(100000);
    expect(ingestStructured(doc, "v.base", `filters: ${deep}\n`)).toBe(false);
    expect(projectStructured(doc, "v.base")).toBe(before);
  });
});
