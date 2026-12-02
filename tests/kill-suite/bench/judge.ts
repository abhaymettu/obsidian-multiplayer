// pnpm bench:judge (P0-2): time to judge one live entry against a doc with 500, 5,000 and 50,000 ops of history.
// Before: scratchJudge forks the accepted doc per entry (forkAt is O(history)). After: the persistent shadow takes
// the entry (O(entry)). Pass: shadow p99 < 0.5 ms at every size and 1 shadow build per doc (0 forks per entry).
// Timing: wall clock of each entry's judge, measured once per entry (no best-of replicas: design-gate C17/U1 of
// 2026-12-01 showed min-of-3 reads about p78 of the single-entry latency). Wall time on a shared box includes
// preemption, so the 1-minute load average prints with the table; thread CPU time is quantized to ~1.3 ms on this
// kernel, too coarse per entry. The keep callback reads what judgeEntry reads on every entry (changes, one handle);
// the engine's own path (Share.judgeEntry / importRun -> Shadows.judge / judgeMany) is covered for fork count by
// kill-judge-live-shadow, not timed here.
import { loadavg } from "node:os";
import { LoroDoc } from "loro-crdt";
import { Shadows, scratchJudge, type Scratch } from "../../../packages/core/src/doc/inspect.js";

const SIZES = [500, 5000, 50000], ENTRIES = 2000, WARM = 100, LIMIT_MS = 0.5;
const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]!; };

function history(n: number): LoroDoc {
  const d = new LoroDoc(); d.setPeerId(1n);
  const t = d.getText("body");
  for (let i = 0; i < n; i++) { t.insert(Math.floor(t.length / 2), i % 40 === 39 ? "\n" : "w"); d.commit(); }
  return d;
}
// Box noise control: fixed CPU work (~0.15 ms) timed between entries, same process, same moments. Its p99 over its
// p50 shows how much of the judge tail is preemption; the gate stays on the judge's own p99.
let sink = 0;
const busy = () => { let x = 0; for (let k = 0; k < 120000; k++) x = (x * 31 + k) | 0; sink ^= x; };
const control: number[] = [];
const keep = (_i: number, sc: Scratch, fork: LoroDoc) => !!sc.changes && fork.getText("body").length >= 0;

function run(n: number, mode: "fork" | "shadow") {
  const src = history(n);
  const w = src.forkAt(src.frontiers()); w.setPeerId(2n);
  const sh = new Shadows();
  const xs: number[] = [];
  const entries = mode === "fork" ? Math.min(ENTRIES, 400) : ENTRIES;    // the fork arm is the slow baseline
  for (let i = 0; i < WARM + entries; i++) {
    const from = w.oplogVersion();
    const t = w.getText("body"); t.insert(Math.floor(t.length / 3), "x"); w.commit({ message: `e${i}` });
    const u = w.export({ mode: "update", from });
    const t0 = performance.now();
    const ok = mode === "fork" ? scratchJudge(src, [u], keep)[0] : sh.judge("doc", src, u, keep);
    const ms = performance.now() - t0;
    if (!ok) throw new Error("entry rejected");
    src.import(u);
    if (i >= WARM) xs.push(ms);
    if (mode === "shadow") { const c0 = performance.now(); busy(); if (i >= WARM) control.push(performance.now() - c0); }
  }
  const r = { n, mode, p50: q(xs, 0.5), p95: q(xs, 0.95), p99: q(xs, 0.99), max: Math.max(...xs), entries, builds: mode === "shadow" ? sh.forks : WARM + entries };
  sh.clear(); w.free(); src.free();
  return r;
}

const load0 = loadavg()[0]!;
const rows = [];
for (const n of SIZES) for (const mode of ["fork", "shadow"] as const) rows.push(run(n, mode));
console.log(`bench:judge, wall ms per entry, each entry timed once; load average ${load0.toFixed(1)} -> ${loadavg()[0]!.toFixed(1)} (8 vCPU)`);
console.log("| ops of history | judge | entries | p50 ms | p95 ms | p99 ms | max ms | forks |");
console.log("|---:|---|---:|---:|---:|---:|---:|---:|");
for (const r of rows) console.log(`| ${r.n.toLocaleString("en-US")} | ${r.mode === "fork" ? "fork per entry (before)" : "shadow (after)"} | ${r.entries} | ${r.p50.toFixed(3)} | ${r.p95.toFixed(3)} | ${r.p99.toFixed(3)} | ${r.max.toFixed(3)} | ${r.builds} |`);
console.log(`control (fixed CPU loop between shadow entries, ${control.length} samples): p50 ${q(control, 0.5).toFixed(3)} ms, p95 ${q(control, 0.95).toFixed(3)} ms, p99 ${q(control, 0.99).toFixed(3)} ms${sink === 1 ? " " : ""}`);
const bad = rows.filter((r) => r.mode === "shadow" && (r.p99 >= LIMIT_MS || r.builds !== 1));
console.log(bad.length ? `FAIL: ${bad.map((r) => `${r.n}: p99 ${r.p99.toFixed(3)} ms, ${r.builds} builds`).join("; ")}` : `PASS: shadow p99 < ${LIMIT_MS} ms at ${SIZES.join(", ")} ops, 1 build per doc`);
process.exit(bad.length ? 1 : 0);
