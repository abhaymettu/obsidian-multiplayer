// Null arms (02 5.5, SPEC 12): every property also runs against a mutant that must fail it. A property that passes
// on its mutant is void. Spec arms live in the named KA / KILL files; their scenarios are shared from ./arms.
// Mutants: head-diff ingest (KA1), random peer id on ingest (KA2), no stamps (KA3), text-CRDT frontmatter (KA4),
// renameFile on remote rename (KA7), no compare-and-swap (cas-race), crash/materialization/blob guards (KILL-10),
// repair without mapped re-delete (KA13).
import { describe, expect, it } from "vitest";
import { LoroDoc } from "loro-crdt";
import { parse } from "yaml";
import { ka1Trial } from "./arms/ka-01.js";
import { trial as ka2Trial } from "./arms/ka-02.js";
import { trial as ka3Trial } from "./arms/ka-03.js";
import { trial as ka7Trial } from "./arms/ka-07.js";
import { ka13Trial } from "./arms/ka-13.js";
import { scenario as kill10 } from "./arms/kill-10-crash-cas.js";
import { casTrial } from "./arms/cas-race.js";

describe("null arms (02 5.5): each mutant fails its property", () => {
  it("KA1 head-diff ingest loses the remote edit (20 of 20 seeds)", async () => {
    let lost = 0; for (let s = 1; s <= 20; s++) { const x = await ka1Trial(s, true); if (x.a !== x.want) lost++; }
    expect(lost).toBe(20);
  });
  it("KA2 random ingest peer ids break exactly-once (duplicated, or both copies repaired away)", async () => {
    let bad = 0; const seen: number[][] = [];
    for (let s = 1; s <= 10; s++) { const x = await ka2Trial(s, true); seen.push([x.a, x.b]); if (x.a !== 1 || x.b !== 1) bad++; }
    expect(bad, JSON.stringify(seen)).toBe(10);
  });
  it("KA3 without stamps the insertion is doubled", async () => {
    let dup = 0; for (let s = 1; s <= 10; s++) { const x = await ka3Trial(s, true); if (x.a > 1 || x.b > 1) dup++; }
    expect(dup).toBe(10);
  });
  it("KA4 frontmatter as plain CRDT text duplicates the key; strict parse fails", () => {
    const strict = (t: string) => parse(t.split("---\n")[1]!, { uniqueKeys: true });
    const BASE = "---\ntitle: Plan\n---\nBody line.\n";
    const base = new LoroDoc(); base.setPeerId(1n); base.getText("t").insert(0, BASE); base.commit();
    const a = new LoroDoc(); a.setPeerId(2n); a.import(base.export({ mode: "snapshot" }));
    const b = new LoroDoc(); b.setPeerId(3n); b.import(base.export({ mode: "snapshot" }));
    const at = "---\ntitle: Plan\n".length;
    a.getText("t").insert(at, "status: draft\nowner: ann\n"); a.commit();
    b.getText("t").insert(at, "status: final\ndue: 2026-12-01\n"); b.commit();
    a.import(b.export({ mode: "update", from: a.oplogVersion() }));
    const merged = a.getText("t").toString();
    expect((merged.match(/^status:/gm) ?? []).length).toBe(2);
    expect(() => strict(merged)).toThrow();
  });
  it("KA7 renameFile-style delete + create trashes the old file", async () => {
    const { trash, rename } = await ka7Trial(true);
    expect(rename).toBe(0); expect(trash).toBeGreaterThan(0);
  });
  it("no compare-and-swap: a blind flush overwrites the racing external edit (10 of 10 seeds)", async () => {
    let lost = 0; for (let s = 1; s <= 10; s++) { const x = await casTrial(s, true); if (x.a !== x.want) lost++; }
    expect(lost).toBe(10);
  });
  it.each([["noIntent", "crash"], ["noMatGate", "0-byte"], ["noBlobVerify", "cas"]] as const)("KILL-10 %s fails the %s phase", async (m, ph) => {
    const err = await kill10(m).then(() => null, (e: Error) => e);
    expect(err?.message).toContain(`[${ph}]`);
  }, 120_000);
  it("KA13 without re-delete about a third of 300 trials are wrong", () => {
    let wrong = 0; for (let s = 1; s <= 300; s++) if (ka13Trial(s, false).wrong) wrong++;
    console.log(`KA13 without re-delete: ${wrong}/300 wrong`);
    expect(wrong).toBeGreaterThan(60); expect(wrong).toBeLessThan(160);
  });
});
