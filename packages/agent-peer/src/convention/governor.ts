// AINV-05 / L5 swarm governor, counted on sequence order per doc. A run is the consecutive entries on one doc with
// no person's entry between; it counts only when it holds at least 2 distinct agent authors. At 12 entries within
// 30 s the honest agent throttles its own writes to 1 per 2 s; at 20 within 60 s it trips ERR_AGENT_LOOP and stays
// off that doc for 300 s. A lone agent is never tripped. `.agents/handoffs.jsonl` is exempt (hop cap covers it).
import { err } from "../errors.js";
import type { Mutants } from "../mutants.js";
import { HANDOFFS } from "./protected.js";

export const THROTTLE_N = 12, THROTTLE_WIN_MS = 30_000, TRIP_N = 20, TRIP_WIN_MS = 60_000, SILENCE_MS = 300_000, THROTTLE_GAP_MS = 2000;

interface RunEntry { author: string; t: number; hash?: string }
interface DocRun { entries: RunEntry[]; trippedUntil: number; lastOwnWrite: number }

export class Governor {
  private docs = new Map<string, DocRun>();
  private readonly now: () => number;
  private readonly mutant: Mutants;
  constructor(now: () => number, mutant: Mutants = {}) { this.now = now; this.mutant = mutant; }
  private doc(p: string): DocRun { let d = this.docs.get(p); if (!d) { d = { entries: [], trippedUntil: 0, lastOwnWrite: -Infinity }; this.docs.set(p, d); } return d; }

  /** Feed one sequenced entry. `agent` false (a person) resets the run; Native "unknown" is fed as an entry by author "unknown". */
  observe(path: string, author: string, agent: boolean, hash?: string) {
    if (path === HANDOFFS) return;
    const d = this.doc(path), t = this.now();
    if (!agent) { d.entries = []; return; }
    d.entries.push({ author, t, hash });
    if (d.entries.length > 256) d.entries.splice(0, d.entries.length - 256);
    const n = this.count(d, TRIP_WIN_MS);
    if (n >= TRIP_N && d.trippedUntil <= t) d.trippedUntil = t + SILENCE_MS;
  }
  private count(d: DocRun, win: number): number {
    const t = this.now();
    const run = d.entries.filter((e) => t - e.t <= win);
    if (new Set(run.map((e) => e.author)).size < 2) return 0;
    if (this.mutant.hashOnlyGovernor) {   // the old formatter detector: only repeated content counts
      const seen = new Set<string>(); let rep = 0;
      for (const e of run) { if (e.hash && seen.has(e.hash)) rep++; if (e.hash) seen.add(e.hash); }
      return rep;
    }
    return run.length;
  }
  /** Before an own write to `path`: throws AGENT_LOOP while tripped; returns ms to wait when throttled. */
  gate(path: string): number {
    if (path === HANDOFFS) return 0;
    const d = this.doc(path), t = this.now();
    if (d.trippedUntil > t) throw err("AGENT_LOOP", `agent loop on ${path}: writes paused for ${Math.ceil((d.trippedUntil - t) / 1000)} s`, { retryAfterMs: d.trippedUntil - t });
    if (this.count(d, THROTTLE_WIN_MS) >= THROTTLE_N) return Math.max(0, d.lastOwnWrite + THROTTLE_GAP_MS - t);
    return 0;
  }
  wrote(path: string) { this.doc(path).lastOwnWrite = this.now(); }
  tripped(path: string): boolean { return this.doc(path).trippedUntil > this.now(); }
}
