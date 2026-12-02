// P0-2, design-gate C12 (PKT-1 check 2026-12-01 07:18): live non-barrier entries of a hot doc are buffered and
// imported as a run (importRun). A human disk-ingest entry writes on a derived peer, so PB judges it, and that judge
// forked the accepted doc once per entry (41 forks for 20 edits before the fix). It now runs on the doc's persistent shadow: Bob's doc forks once (the
// shadow build) across a stream of Alice's disk edits, not once per edit.
import { describe, expect, it } from "vitest";
import { makeWorld } from "../harness/index.js";
import type { LoroDoc } from "loro-crdt";

type Internals = { docs: { docs: Map<string, { doc: LoroDoc }> }; shadows: { forks: number } };

describe("KILL live judge on the shadow (P0-2, C12)", () => {
  it("20 live disk edits from Alice: Bob judges them with at most 1 fork of the note's doc", async () => {
    const w = await makeWorld({ files: { "n.md": "line 0\n", "other.md": "x\n" }, seed: 52 });
    const [A, B] = w.dev;
    await w.clock.advance(3000);
    const bi = B.share as unknown as Internals;
    let forks = 0;
    const wrapped = new Set<LoroDoc>();
    const wrap = () => {
      for (const e of bi.docs.docs.values()) {
        if (wrapped.has(e.doc)) continue;
        wrapped.add(e.doc);
        const orig = e.doc.forkAt.bind(e.doc);
        e.doc.forkAt = ((fr: Parameters<LoroDoc["forkAt"]>[0]) => {
          // judge forks only: the disk peer's stamp check (projectAt at a remote stamp's frontiers) forks per stamp by design
          if (/inspect\.ts|scratchJudge/.test(new Error().stack ?? "")) forks++;
          return orig(fr);
        }) as LoroDoc["forkAt"];
      }
    };
    wrap();
    const shadowForks0 = bi.shadows.forks;
    let body = "line 0\n";
    for (let i = 1; i <= 20; i++) {
      body += `line ${i}\n`;
      A.vfs.externalWrite(A.path("n.md"), body);
      await w.clock.advance(1500);
      wrap();
    }
    await w.clock.advance(3000);
    expect(B.text("n.md")).toBe(body);
    const shadowBuilds = bi.shadows.forks - shadowForks0;
    expect(shadowBuilds).toBeLessThanOrEqual(1);
    expect(forks).toBeLessThanOrEqual(1);
  }, 60_000);
});
