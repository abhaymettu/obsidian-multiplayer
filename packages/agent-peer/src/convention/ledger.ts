// Handoff ledger `.agents/handoffs.jsonl` (UNIFIED-SPEC 5.3): offers, sequenced claims, leases and fences.
// Readers decide the holder only from `claimed` lines. On Obre `order = "fence"`: among `claimed` lines for one id
// with the same `prev_fence`, the lowest fence wins (fence = the claim's server_seq). On Native across machines
// `order = "ts"`: earliest `ts`, tie by lowest `from` (authority eventual, 1.4).
import type { HandoffLine } from "../backend/types.js";
import type { Mutants } from "../mutants.js";

export const LEASE_DEFAULT_MS = 600_000, LEASE_MAX_MS = 7_200_000, HOP_MAX = 6, LAPSE_GRACE_MS = 2000;

export function parseLedger(text: string): HandoffLine[] {
  const out: HandoffLine[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) continue;
    try {
      const v = JSON.parse(l) as HandoffLine;
      if (v && typeof v === "object" && typeof v.id === "string" && typeof v.event === "string") out.push({ ...v, seq: v.seq ?? i + 1 });
    } catch { /* a torn line from a sync layer is skipped, never repaired */ }
  }
  return out;
}

export interface HandoffState {
  id: string; offer?: HandoffLine; status: "open" | "held" | "done";
  holder?: { from: string; fence: number; claimedSeq: number; lastLineSeq: number; lastTs: string; leaseMs: number };
  ended: Set<number>;          // fences ended by a later winning claimed line
  void: HandoffLine[];         // renew/done/release lines voided by rule 5
  hop: number;
}

const fenceOf = (l: HandoffLine) => (typeof l.fence === "number" ? l.fence : -1);
const prevOf = (l: HandoffLine) => (typeof l.prev_fence === "number" ? l.prev_fence : null);

export function ledgerState(lines: HandoffLine[], order: "fence" | "ts" = "fence", mutant: Mutants = {}): Map<string, HandoffState> {
  const by = new Map<string, HandoffLine[]>();
  for (const l of lines) { const a = by.get(l.id) ?? []; a.push(l); by.set(l.id, a); }
  const out = new Map<string, HandoffState>();
  for (const [id, ls] of by) {
    const st: HandoffState = { id, status: "open", ended: new Set(), void: [], hop: 0 };
    for (const l of ls) if (l.event === "offer") { st.offer = l; st.hop = l.hop ?? 0; }
    const claimed = ls.filter((l) => l.event === "claimed" && fenceOf(l) >= 0);
    const pick = (prev: number | null) => {
      const c = claimed.filter((l) => prevOf(l) === prev);
      if (!c.length) return undefined;
      return c.sort((a, b) => (order === "fence" ? fenceOf(a) - fenceOf(b) || (a.from < b.from ? -1 : a.from > b.from ? 1 : 0) : a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.from < b.from ? -1 : a.from > b.from ? 1 : 0))[0];
    };
    // walk the fence chain: root claim, then each takeover that names the current fence as prev_fence
    let cur = pick(null);
    const endedAt = new Map<number, number>();   // fence -> seq of the claimed line that ended it
    const seen = new Set<number>();
    while (cur && !seen.has(fenceOf(cur))) {
      seen.add(fenceOf(cur));
      const next = pick(fenceOf(cur));
      if (!next || mutant.noFence) break;
      endedAt.set(fenceOf(cur), next.seq ?? 0);
      st.ended.add(fenceOf(cur));
      cur = next;
    }
    let status: HandoffState["status"] = "open";
    if (cur) {
      const f = fenceOf(cur);
      st.holder = { from: cur.from, fence: f, claimedSeq: cur.seq ?? 0, lastLineSeq: cur.seq ?? 0, lastTs: cur.ts, leaseMs: Math.min(cur.lease_ms ?? LEASE_DEFAULT_MS, LEASE_MAX_MS) };
      status = "held";
    }
    for (const l of ls) {
      if (l.event !== "renew" && l.event !== "done" && l.event !== "release") continue;
      const f = fenceOf(l);
      if (!mutant.noFence && st.ended.has(f)) { st.void.push(l); continue; }   // rule 5: a reader that sees F ended voids it
      if (st.holder && f === st.holder.fence && (l.seq ?? 0) >= st.holder.claimedSeq) {
        st.holder.lastLineSeq = l.seq ?? 0; st.holder.lastTs = l.ts;
        if (l.event === "done") status = "done";
        if (l.event === "release") status = "open";
      } else if (mutant.noFence && l.event === "done") status = "done";
    }
    if (status === "open" && st.holder && ls.some((l) => l.event === "release" && fenceOf(l) === st.holder!.fence && !st.void.includes(l))) st.holder = undefined;
    st.status = status;
    void endedAt;
    out.set(id, st);
  }
  return out;
}

export function newHandoffId(): string {
  const b = new Uint8Array(12); crypto.getRandomValues(b);
  return "h_" + Buffer.from(b).toString("base64url");
}
