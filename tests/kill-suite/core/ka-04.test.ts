// KA4 (02 5.4): two devices offline add the same frontmatter key with different values (plus one distinct key each).
// The 7.1 entry map keeps one `status` entry; the merged YAML parses under a strict (unique keys) parser on both sides.
// Null arm (plain text CRDT frontmatter): mutants.test.ts.
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { makeWorld, realAlerts } from "../harness/index.js";

const strict = (t: string) => parse(t.split("---\n")[1]!, { uniqueKeys: true });
const BASE = "---\ntitle: Plan\n---\nBody line.\n";
const A_TXT = "---\ntitle: Plan\nstatus: draft\nowner: ann\n---\nBody line.\n";
const B_TXT = "---\ntitle: Plan\nstatus: final\ndue: 2026-12-01\n---\nBody line.\n";

describe("KA4 concurrent same-key frontmatter add", () => {
  it("one status key, strict YAML parses, both sides identical", async () => {
    const w = await makeWorld({ files: { "Plan.md": BASE } });
    const [A, B] = w.dev;
    A.offline(); B.offline(); await w.clock.advance(100);
    A.vfs.externalWrite(A.path("Plan.md"), A_TXT);
    await w.clock.advance(50);
    B.vfs.externalWrite(B.path("Plan.md"), B_TXT);
    await w.clock.advance(1000);
    await A.online(); await B.online(); await w.settle(6000);
    const a = A.text("Plan.md")!, b = B.text("Plan.md")!;
    expect(a).toBe(b);
    const y = strict(a) as Record<string, unknown>;
    expect(["draft", "final"]).toContain(y.status);
    expect(y.title).toBe("Plan"); expect(y.owner).toBe("ann"); expect(String(y.due)).toContain("2026-12-01");
    expect((a.match(/^status:/gm) ?? []).length).toBe(1);
    expect(a.endsWith("---\nBody line.\n")).toBe(true);
    expect([...realAlerts(A), ...realAlerts(B)]).toEqual([]);
  });

});
