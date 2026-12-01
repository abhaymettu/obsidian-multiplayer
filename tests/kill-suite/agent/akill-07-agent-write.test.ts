// AKILL-07 agent half (UNIFIED-SPEC 6.3, 3.3, 3.4): grep budget, .jsonl validation, prototype keys, CSV formulas.
import { describe, expect, it } from "vitest";
import * as path from "node:path";
import type { Mutants } from "@obsidian-mp/agent";
import { expectMutantsFail, fixture, nativeSession, read } from "./helpers.js";

const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code ?? String(e));

describe("AKILL-07 agent half: grep, jsonl, csv formulas", () => {
  it("search_grep with a catastrophic pattern returns or refuses within 250 ms while read_file answers within 15 ms", async () => {
    const check = async (m: Mutants) => {
      const evil = "a".repeat(26) + "!";   // V8 backtracking: over 1 s per line on hearth; the NFA: microseconds
      const f = fixture({ "Big.md": ("ok line\n".repeat(60) + evil + "\n").repeat(3), "Small.md": "hello\n" });
      const s = nativeSession(f, "grepper", { mutant: m });
      await s.readFile("Small.md");
      const t0 = performance.now();
      const g = s.searchGrep("(a+)+$", { regex: true }).then((r) => ({ r, ms: performance.now() - t0 }), (e) => ({ e, ms: performance.now() - t0 }));
      const t1 = performance.now();
      const rf = await s.readFile("Small.md");
      const readMs = performance.now() - t1;
      const done = await g;
      expect(done.ms).toBeLessThanOrEqual(250);
      expect("r" in done ? "ok" : (done.e as { code?: string }).code).toMatch(/^(ok|USAGE)$/);
      expect(rf.text).toBe("hello\n");
      expect(readMs).toBeLessThanOrEqual(15);
      await s.close();
    };
    await check({});
    await expectMutantsFail(check, ["v8RegexGrep"]);
  }, 60000);

  it(".jsonl: 2,000 appended records all parse; a torn line and a __proto__ record are refused before any write", async () => {
    const f = fixture({ "log.jsonl": "" });
    const s = nativeSession(f, "logger");
    for (let i = 0; i < 20; i++) await s.appendJsonl("log.jsonl", Array.from({ length: 100 }, (_, j) => ({ i: i * 100 + j, text: `rec ${i * 100 + j}\nwith newline`, nested: { ok: true } })));
    const lines = read(path.join(f.vault, "log.jsonl")).split("\n").filter(Boolean);
    expect(lines).toHaveLength(2000);
    expect(lines.map((l) => JSON.parse(l).i)).toEqual(Array.from({ length: 2000 }, (_, i) => i));
    const before = read(path.join(f.vault, "log.jsonl"));
    expect(await code(s.appendJsonl("log.jsonl", ['{"a":1}', '{"torn":'] as unknown[]))).toBe("INVALID_CONTENT");
    expect(await code(s.appendJsonl("log.jsonl", ['{"a":1}\n{"b":2}'] as unknown[]))).toBe("INVALID_CONTENT");
    expect(await code(s.appendJsonl("log.jsonl", ['{"__proto__":{"isAdmin":true}}'] as unknown[]))).toBe("INVALID_CONTENT");
    expect(await code(s.appendJsonl("log.jsonl", ['{"x":{"constructor":{"prototype":{"isAdmin":true}}}}'] as unknown[]))).toBe("INVALID_CONTENT");
    expect(read(path.join(f.vault, "log.jsonl"))).toBe(before);
    expect(({} as { isAdmin?: boolean }).isAdmin).toBeUndefined();
    await s.close();
  });

  it("CSV: 6 of 6 formula payloads land escaped with a leading ', numbers and quoted multi-line cells land unchanged", async () => {
    const payloads = ["=HYPERLINK(\"http://x\",\"y\")", "+cmd|' /C calc'!A0", "-2+3+cmd|' /C calc'!A0", "@SUM(1+1)*cmd|' /C calc'!A0", "\t=1+1", "\r=1+1"];
    const check = async (m: Mutants) => {
      const f = fixture({ "t.csv": "id,v\n0,zero\n" });
      const s = nativeSession(f, "csv", { mutant: m });
      for (let i = 0; i < payloads.length; i++) await s.write("t.csv", { csvUpsert: { key: "id", row: { id: `p${i}`, v: payloads[i] } } });
      await s.write("t.csv", { csvUpsert: { key: "id", row: { id: "n1", v: "-42.75" } } });
      await s.write("t.csv", { csvUpsert: { key: "id", row: { id: "n2", v: "+3.14e2" } } });
      await s.write("t.csv", { csvUpsert: { key: "id", row: { id: "ml", v: "line one\nline \"two\"" } } });
      const txt = read(path.join(f.vault, "t.csv"));
      for (const p of payloads) expect(txt).toContain(p.includes("\"") || p.includes("\r") || p.includes(",") ? `"'${p.replace(/"/g, "\"\"")}"` : `'${p}`);
      expect(txt).toContain("n1,-42.75\n");
      expect(txt).toContain("n2,+3.14e2\n");
      expect(txt).toContain("ml,\"line one\nline \"\"two\"\"\"\n");
      expect(txt.startsWith("id,v\n0,zero\n")).toBe(true);
      await s.close();
    };
    await check({});
    await expectMutantsFail(check, ["noCsvFormulaGuard"]);
  });

  it("CSV formulas stay raw when the owner turns allow_csv_formulas on", async () => {
    const f = fixture({ "t.csv": "id,v\n", ".agents/policy.json": JSON.stringify({ settings: { allow_csv_formulas: true } }) });
    const s = nativeSession(f, "csv");
    await s.write("t.csv", { csvUpsert: { key: "id", row: { id: "f", v: "=1+1" } } });
    expect(read(path.join(f.vault, "t.csv"))).toBe("id,v\nf,=1+1\n");
    await s.close();
  });

  it("json and yaml edits that do not parse never land", async () => {
    const f = fixture({ "c.json": "{\"a\":1}\n", "c.yaml": "a: 1\n", "d.canvas": "{\"nodes\":[]}" });
    const s = nativeSession(f, "j");
    for (const p of ["c.json", "c.yaml", "d.canvas"]) await s.readFile(p);
    expect(await code(s.write("c.json", { full: "{\"a\":" }))).toBe("INVALID_CONTENT");
    expect(await code(s.write("c.yaml", { full: "a: [1,\n" }))).toBe("INVALID_CONTENT");
    expect(await code(s.write("d.canvas", { full: "{\"nodes\":[" }))).toBe("INVALID_CONTENT");
    expect(read(path.join(f.vault, "c.json"))).toBe("{\"a\":1}\n");
    await s.close();
  });
});
