// LOAD-01 blocker (P3, 2026-11-30 10:31 OOM): every agent entry a device receives is judged on a scratch fork of the
// whole doc (engine.judgeEntry -> doc/inspect.ts scratchJudge), and an agent edit at a stale base forks the doc too.
// Container handles taken from a fork (getText, getMap, ...) hold the fork after fork.free() until the JS GC finalizes
// them, so linear memory grew with every entry (25-30 MB/s per worker at 54 edits/s, to Loro's 4 GiB ceiling).
// Pass bar: 3 agents x 200 edits on a 300-line note (direct, half at a stale base) on one Loro WASM instance with
// Alice and Bob judging each entry: WASM linear memory grows < 25 MiB from the warm point (edit 93) to the end.
// Red at fb80344 code, this shape: warm 20.8 -> 64.4 MiB, grew 43.6 MiB, 231 s. Green at 11efa86: grew 15.6 MiB,
// end 20.6 MiB, 50 s. 3x length (MEM_N=600, 1,800 edits) green: +15.5, +15.0, +7.8 MiB per 600 edits (decelerating).
// The wasm probe must load before Loro does: imported first.
import "../harness/wasm-probe-node.js";
import { wasmMemoryBytes } from "../../../packages/core/src/worker/wasm-probe.js";
import { describe, expect, it } from "vitest";
import { agentWorld, type Actor } from "./akill-world.js";

const MiB = 1048576;
describe("agent edit memory (LOAD-01)", () => {
  it("600 agent edits from 3 agents keep WASM linear memory flat on the judging devices", async () => {
    const body = Array.from({ length: 300 }, (_, i) => `line ${i} lorem ipsum dolor sit amet, consectetur adipiscing elit`).join("\n") + "\n";
    const w = await agentWorld({ files: { "Welcome.md": "hello\n", "Big.md": body } });
    const agents: Actor[] = [];
    for (let i = 0; i < 3; i++) { const k = await w.drive(w.alice.share.makeAgentKey({ name: `Mem ${i}`, slug: `mem-${i}` })); agents.push(await w.agent(k.key, `mem-${i}`)); }
    await w.settle(2000);
    const t0 = Date.now();
    const N = Number(process.env.MEM_N ?? 200); let warm = 0, total = 0, aliceN = 0;
    const prev: Array<{ text: string; version: Awaited<ReturnType<Actor["share"]["read"]>>["version"] } | null> = agents.map(() => null);
    for (let r = 0; r < N; r++) {
      for (let j = 0; j < agents.length; j++) {
        const a = agents[j]!;
        const now = await a.share.read(a.path("Big.md"));
        // odd rounds write at the version read a round earlier (a stale base: the fork path on the agent side)
        const v = r % 2 === 1 && prev[j] ? prev[j]! : now; prev[j] = now;
        const lines = v.text.split("\n"); lines[(r * 7 + j * 13) % 290] = `edit ${r}.${j} by mem-${j}`;
        await w.drive(a.share.agentEdit(a.path("Big.md"), v.version, { newText: lines.join("\n") }, "direct"));
        total++;
        if (total % 6 === 0) await w.clock.advance(40);
        // a person in the doc every 9 agent edits (20 straight agent entries pause agents: AINV-05)
        if (total % 9 === 0) { const va = await w.alice.share.read(w.alice.path("Big.md")); await w.drive(w.alice.share.agentEdit(w.alice.path("Big.md"), va.version, { newText: va.text.replace(/alice \d+\n$/, "") + `alice ${aliceN++}\n` }, "direct")); }
      }
      if (r === 30) { await w.settle(500); warm = wasmMemoryBytes() ?? 0; }
      if (r % 50 === 49) console.log(`[agent-edit-memory] edits=${total} wasm=${((wasmMemoryBytes() ?? 0) / MiB).toFixed(1)} MiB t=${((Date.now() - t0) / 1000).toFixed(0)} s`);
    }
    await w.settle(5000);
    const end = wasmMemoryBytes() ?? 0;
    const grewMiB = (end - warm) / MiB;
    console.log(`[agent-edit-memory] edits=${total} warm=${(warm / MiB).toFixed(1)} MiB end=${(end / MiB).toFixed(1)} MiB grew=${grewMiB.toFixed(1)} MiB rss=${(process.memoryUsage().rss / MiB).toFixed(0)} MiB`);
    expect(wasmMemoryBytes()).not.toBeNull();
    const ta = (await w.alice.share.read(w.alice.path("Big.md"))).text, tb = (await w.bob.share.read(w.bob.path("Big.md"))).text;
    expect(ta).toBe(tb);
    expect(ta).toContain(`edit ${N - 1}.2 by mem-2`);
    // agents rewriting lines Alice just wrote can trip the inbound wipe guard (AINV-04): that alert is the rule working
    expect(w.alice.alerts().filter((c) => c.startsWith("ERR_") && c !== "ERR_MASS_WIPE_REMOTE")).toEqual([]);
    expect(grewMiB).toBeLessThan(25);
  }, 900_000);
});
