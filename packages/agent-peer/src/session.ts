// Layer 2 over one SyncBackend: the honest-client rules every CLI command and MCP tool goes through
// (mode and pause, AR2 protected paths, READ_FIRST, leases and fences, the governor, writers per doc, hop cap,
// origin filter). Nothing here touches the disk, the relay or the CRDT directly.
import { codeOf, err } from "./errors.js";
import type { Mutants } from "./mutants.js";
import type { BackendEvent, Edit, Entry, HandoffLine, Mode, Path, Policy, SyncBackend, Version, WriteResult } from "./backend/types.js";
import { AR2_LIST, HANDOFFS, proposalTarget, protectedVerdict } from "./convention/protected.js";
import { Governor } from "./convention/governor.js";
import { HOP_MAX, LAPSE_GRACE_MS, LEASE_DEFAULT_MS, LEASE_MAX_MS, ledgerState, newHandoffId, parseLedger } from "./convention/ledger.js";
import { deliver } from "./convention/origin.js";
import { grepFiles, type GrepResult } from "./grep.js";
import { decodeText, kindOf } from "./merge/edit.js";
import { validateRelPath as strictRelPath } from "./ports/path.js";
import { CONFIG_DIR, ignoredByDefault } from "./convention/ignore.js";
import { setTimeout, clearTimeout } from "node:timers";

export const READ_TOOLS = ["share_info", "list_files", "read_file", "search_grep", "get_presence", "set_presence", "watch_events"] as const;
export const PROPOSE_TOOLS = ["propose_edit", "propose_file", "handoff_signal", "claim_handoff", "renew_claim"] as const;
export const EDITOR_TOOLS = ["write_file", "edit_file", "patch_section", "append_jsonl", "upsert_csv_row", "restore_file", "move_file", "delete_file"] as const;
export function toolsForMode(m: Mode): string[] {
  return m === "read" ? [...READ_TOOLS] : m === "propose" ? [...READ_TOOLS, ...PROPOSE_TOOLS] : [...READ_TOOLS, ...EDITOR_TOOLS, ...PROPOSE_TOOLS];
}

export interface SessionOptions {
  mutant?: Mutants; now?: () => number; sleep?: (ms: number) => Promise<void>;
  writersWaitMs?: number; eventBuffer?: number;
}
type Held = { fence: bigint; paths: string[]; leaseMs: number; lastAck: number; hop: number };
type WriteOp = "write" | "append" | "move" | "delete" | "restore";

export class AgentSession {
  /** AINV-01 (1) at the session layer; the noPathJail mutant skips it so the jail below is the only check left. */
  private rp(p: string, o?: { allowRoot?: boolean }): string {
    const rel = this.mutant.noPathJail ? String(p).replace(/^\/+/, "") : strictRelPath(p, o);
    if (this.hidden(rel)) throw err("PROTECTED_PATH", `${rel}: app folders and credential files (${CONFIG_DIR}/, .git/, .env*, *.pem, *.key, SSH keys, .npmrc, .netrc and more) never reach agents`);
    return rel;
  }
  /** launch bar 4: default ignores, hidden from list, grep and watch and refused on read and write */
  private hidden(rel: string): boolean { return !this.mutant.noDefaultIgnores && rel !== "" && ignoredByDefault(rel); }
  readonly backend: SyncBackend;
  private readonly mutant: Mutants;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  readonly governor: Governor;
  private reads = new Map<string, Version>();
  private held = new Map<string, Held>();
  private events: BackendEvent[] = [];
  private evBase = 0;                       // cursor number of events[0]
  private waiters = new Set<() => void>();
  private pump: Promise<void> | null = null;
  private iter: AsyncIterator<BackendEvent> | null = null;
  private lineSeen = new Map<string, number>();   // `${id}:${fence}` -> local time a holder line was last seen
  private lastHop = -1;                     // hop of the last claimed offer; -1 = work came from a person
  private slug = "";
  private closed = false;
  onPolicy?: (p: { mode: Mode; state: string }) => void;

  constructor(backend: SyncBackend, o: SessionOptions = {}) {
    this.backend = backend;
    this.mutant = o.mutant ?? {};
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.governor = new Governor(this.now, this.mutant);
    this.writersWaitMs = o.writersWaitMs ?? 10_000;
    this.eventCap = o.eventBuffer ?? 10_000;
  }
  private readonly writersWaitMs: number;
  private readonly eventCap: number;

  async me(): Promise<string> { if (!this.slug) this.slug = (await this.backend.policy()).slug; return this.slug; }

  /** Start the internal event pump: feeds the governor and the cursor buffer for watch_events. */
  start(): void {
    if (this.pump) return;
    this.iter = this.backend.watch()[Symbol.asyncIterator]();
    this.pump = (async () => {
      const me = await this.me();
      for (;;) {
        const r = await this.iter!.next().catch(() => ({ done: true, value: undefined }));
        if (r.done || this.closed) break;
        const ev = r.value as BackendEvent;
        if ((ev.type === "file" || ev.type === "steer") && this.hidden(ev.path)) continue;
        // Own writes are counted in after(); a person's entry resets the run. Native "unknown" (a person here or
        // any writer on another machine) counts as an entry by author "unknown": 1.4, cross-machine echo is bounded
        // only by the local governor.
        if (ev.type === "file" && ev.origin !== "self") {
          const author = ev.origin === "unknown" ? "unknown" : ev.agentSlug ?? ev.by?.slug ?? "?";
          this.governor.observe(ev.path, author, ev.origin !== "human", ev.version);
        }
        if (ev.type === "handoff" && typeof ev.line.fence === "number") this.lineSeen.set(`${ev.line.id}:${ev.line.fence}`, this.now());
        if (ev.type === "policy") this.onPolicy?.({ mode: ev.mode, state: ev.state });
        if (ev.type === "steer" && ev.field === "agent" && ev.value === "stop") void this.releaseForPath(ev.path, me);
        this.events.push(ev);
        if (this.events.length > this.eventCap) { const drop = this.events.length - this.eventCap; this.events.splice(0, drop); this.evBase += drop; }
        for (const w of this.waiters) w();
        this.waiters.clear();
      }
    })();
  }

  async close() { this.closed = true; await this.iter?.return?.(); for (const w of this.waiters) w(); await this.backend.close(); }

  // ---------- reads ----------
  async shareInfo() {
    const [id, pol] = await Promise.all([this.backend.identity(), this.backend.policy()]);
    return {
      name: id.name, backend: this.backend.kind, caps: this.backend.caps, role: id.role ?? null, mode: pol.mode, state: pol.state,
      expires_in_s: id.expiresAt !== undefined && id.expiresAt !== 0n ? Math.max(0, Number(id.expiresAt) - Math.floor(this.now() / 1000)) : null,   // cert expiresAt is unix seconds; 0 = never
      safety_words: id.safetyWords ?? null, room_prefix: id.roomPrefix ?? null, protected: pol.protected, me: pol.slug,
      sponsor: id.sponsor ?? null,
    };
  }

  async listFiles(dir = "", o: { recursive?: boolean; glob?: string } = {}) {
    const ents = (await this.backend.list(dir === "" ? "" : this.rp(dir, { allowRoot: true }), o)).filter((e) => !this.hidden(e.path));
    return ents.map((e: Entry) => ({ path: e.path, type: e.type, size: e.size, version: e.version ?? null, modified_by: e.modifiedBy ? `${e.modifiedBy.name}${e.modifiedBy.agent ? " (agent)" : ""}` : null }));
  }

  async readFile(p: Path, at?: Version): Promise<{ path: string; version: Version; text?: string; base64?: string; size: number }> {
    const rel = this.rp(p);
    const r = await this.backend.read(rel, at ? { at } : undefined);
    if (!at) this.reads.set(rel, r.version);
    let text: string | undefined;
    try { text = decodeText(r.bytes); } catch { /* binary */ }
    return text !== undefined ? { path: rel, version: r.version, text, size: r.bytes.length } : { path: rel, version: r.version, base64: Buffer.from(r.bytes).toString("base64"), size: r.bytes.length };
  }

  async searchGrep(pattern: string, o: { path?: string; regex?: boolean; icase?: boolean; context?: number; max?: number } = {}): Promise<GrepResult> {
    const t0 = performance.now();
    const ents = (await this.backend.list(o.path ? this.rp(o.path, { allowRoot: true }) : "", { recursive: true })).filter((e) => !this.hidden(e.path));
    const files: { path: string; text: string }[] = [];
    let truncated: GrepResult["truncated"];
    for (const e of ents) {
      if (e.type !== "file" || e.size > 16 * 1024 * 1024 || kindOf(e.path) === "blob") continue;
      if (performance.now() - t0 > 200) { truncated = "budget"; break; }
      try { files.push({ path: e.path, text: decodeText((await this.backend.read(e.path)).bytes) }); } catch { /* binary or vanished */ }
    }
    const left = Math.max(1, 250 - (performance.now() - t0));
    const r = grepFiles(files, pattern, { ...o, budgetMs: left, v8: !!this.mutant.v8RegexGrep });
    return truncated && !r.truncated ? { ...r, truncated } : r;
  }

  async getPresence() { return { peers: (this.backend.peers?.() ?? []).filter((x) => !x.path || !this.hidden(x.path)), supported: this.backend.caps.presence }; }
  async setPresence(p: Path, range?: { anchor: number; head: number }) {
    const rel = this.rp(p);
    if (this.backend.presence) { await this.backend.presence(rel, range); return { ok: true }; }
    return { ok: true, applied: false };
  }

  /** Long poll: events after `cursor` that pass L1 to L3, up to `timeoutMs` (max 25 s). */
  async watchEvents(o: { cursor?: string; origin?: "human" | "any"; steerUnverified?: boolean; timeoutMs?: number } = {}) {
    this.start();
    const me = await this.me();
    let from = o.cursor ? Number(o.cursor.replace(/^c:/, "")) : this.evBase + this.events.length;
    if (!Number.isFinite(from) || from < this.evBase) from = this.evBase;
    const deadline = this.now() + Math.min(o.timeoutMs ?? 25_000, 25_000);
    for (;;) {
      const out: BackendEvent[] = [];
      const end = this.evBase + this.events.length;
      for (let i = from; i < end; i++) {
        const ev = this.events[i - this.evBase];
        if (deliver(ev, { me, origin: o.origin, steerUnverified: o.steerUnverified, mutant: this.mutant })) out.push(ev);
      }
      if (out.length || this.now() >= deadline || this.closed) return { events: out, cursor: `c:${end}` };
      from = end;
      await new Promise<void>((r) => { const w = () => { clearTimeout(t); r(); }; const t = setTimeout(() => { this.waiters.delete(w); r(); }, Math.max(1, deadline - this.now())); this.waiters.add(w); });
    }
  }

  // ---------- the write gate ----------
  private noteGuard(paths: string[] = [".agents/"]) {
    if (this.backend.noteShare?.() && paths.some((p) => p.normalize("NFC").toLowerCase().startsWith(".agents/")))
      throw err("AGENT_MODE", "a note share has no .agents/ folder: handoffs, proposals and the ledger need a folder share");
  }
  private async gate(paths: string[], op: WriteOp, o: { proposeOk?: boolean } = {}): Promise<Policy> {
    this.noteGuard(paths);
    const pol = await this.backend.policy();
    this.slug = pol.slug;
    if (pol.state === "paused") throw err("PAUSED", "this agent is paused by its sponsor or the owner");
    for (const p of paths) {
      const inOwnProposals = p.normalize("NFC").toLowerCase().startsWith(`.agents/proposals/${pol.slug}/`);
      const ledgerAppend = p === HANDOFFS && op === "append";
      if (!this.mutant.noModeRule) {
        if (pol.mode === "read") throw err("AGENT_MODE", "this agent is Read-only");
        if (pol.mode === "propose" && !(inOwnProposals || ledgerAppend || o.proposeOk)) throw err("AGENT_MODE", "this agent is in Propose mode: use propose_edit or propose_file");
      }
      if (!this.mutant.allowAgentProtectedPaths) {
        const v = protectedVerdict(p, pol.slug, pol.protected.slice(AR2_LIST.length));
        if (v.protected && !(v.appendOnly && op === "append")) throw err("PROTECTED_PATH", `${p} is protected (${v.rule}); agents never write it`);
      }
    }
    await this.leaseCheck(paths);
    for (const p of paths) {
      const wait = this.governor.gate(p);
      if (wait > 0) await this.sleep(wait);
      await this.writersCheck(p, pol);
    }
    return pol;
  }

  private async leaseCheck(paths: string[]) {
    if (!this.held.size) return;
    const relevant = [...this.held].filter(([, h]) => h.paths.some((x) => paths.includes(x)));
    if (!relevant.length) return;
    const st = ledgerState(await this.readLedger(), this.backend.kind === "obre" ? "fence" : "ts", this.mutant);
    for (const [id, h] of relevant) {
      const s = st.get(id);
      const ended = this.mutant.noFence ? false : !s?.holder || s.holder.fence !== Number(h.fence) || s.ended.has(Number(h.fence));
      const lapsed = this.mutant.noFence ? false : this.now() - h.lastAck > h.leaseMs;
      if (ended || lapsed) { this.held.delete(id); throw err("LEASE_LOST", `lease on handoff ${id} is lost${ended ? ": another agent holds a newer fence" : ": renew was not acknowledged within lease_ms"}`); }
    }
  }

  private async writersCheck(p: string, pol: Policy) {
    const max = pol.settings?.maxAgentWritersPerDoc ?? 5;
    const b = this.backend as SyncBackend & { recentWriters?: (p: string, ms: number) => string[] };
    if (!b.recentWriters || p === HANDOFFS) return;
    const deadline = this.now() + this.writersWaitMs;
    for (;;) {
      const others = b.recentWriters(p, 10_000).filter((s) => s !== pol.slug);
      if (others.length < max) return;
      if (this.now() >= deadline) throw err("RATE_LIMITED", `${others.length} agents are writing ${p}; try again shortly`, { retryAfterMs: 2000 });
      await this.sleep(250);
    }
  }

  private after(p: string, r: { version: Version }) {
    this.governor.observe(p, this.slug, true, r.version);
    this.governor.wrote(p);
    this.reads.set(p, r.version);
  }

  private baseFor(rel: string, base: Version | undefined, needsRead: boolean): Version | undefined {
    if (base) return base;
    const seen = this.reads.get(rel);
    if (seen) return seen;
    if (needsRead) return undefined;
    return undefined;
  }
  private async requireRead(rel: string, base?: Version) {
    if (base || this.reads.has(rel)) return;
    const exists = await this.backend.read(rel).then(() => true, (e: unknown) => { if (codeOf(e) === "NOT_FOUND") return false; throw e; });
    if (exists) throw err("READ_FIRST", `read ${rel} before writing it (or pass base_version)`);
  }

  // ---------- writes ----------
  async write(p: Path, edit: Edit, o: { base?: Version; ifUnchanged?: boolean; createOnly?: boolean; onHumanFocus?: "error" | "propose" } = {}): Promise<WriteResult> {
    const rel = this.rp(p);
    await this.gate([rel], "write");
    const appendLike = "appendRecords" in edit || "csvUpsert" in edit;
    if (!appendLike && !o.createOnly) await this.requireRead(rel, o.base);
    const r = await this.backend.write(rel, { base: appendLike ? undefined : this.baseFor(rel, o.base, true), edit }, { ifUnchanged: o.ifUnchanged, createOnly: o.createOnly, onHumanFocus: o.onHumanFocus });
    if (r.status === "proposed") return r;   // focus guard turned it into a proposal: the file did not change
    this.after(rel, r);
    return r;
  }
  async appendJsonl(p: Path, records: unknown[]): Promise<WriteResult> {
    const rel = this.rp(p);
    if (kindOf(rel) !== "records") throw err("INVALID_CONTENT", "append_jsonl takes a .jsonl, .ndjson or .log path");
    const lines = records.map((r) => (typeof r === "string" ? r : JSON.stringify(r)));
    await this.gate([rel], "append");
    const r = await this.backend.write(rel, { edit: { appendRecords: lines } });
    this.after(rel, r);
    return r;
  }
  async restoreFile(p: Path, to: Version) {
    const rel = this.rp(p);
    await this.gate([rel], "restore");
    const r = await this.backend.restore(rel, to);
    this.after(rel, r);
    return { status: "applied" as const, ...r };
  }
  async moveFile(from: Path, to: Path) {
    const a = this.rp(from), b = this.rp(to);
    await this.gate([a, b], "move");
    const r = await this.backend.move(a, b);
    this.after(b, r);
    this.reads.delete(a);
    return { status: "applied" as const, ...r };
  }
  async deleteFile(p: Path) {
    const rel = this.rp(p);
    await this.gate([rel], "delete");
    const r = await this.backend.trash(rel);
    this.governor.observe(rel, this.slug, true);
    this.governor.wrote(rel);
    this.reads.delete(rel);
    return { status: "applied" as const, restorable_days: r.restorableDays };
  }
  async proposeEdit(p: Path, edit: Edit, base?: Version) {
    const rel = this.rp(p);
    await this.gate([rel], "write", { proposeOk: true }).catch((e: unknown) => { if (codeOf(e) === "PROTECTED_PATH") return null; throw e; });   // proposals on protected files are allowed (a person accepts)
    const b = base ?? this.reads.get(rel);
    if (!b) throw err("READ_FIRST", `read ${rel} before proposing an edit (or pass base_version)`);
    return this.backend.propose(rel, { base: b, edit });
  }
  async proposeFile(p: Path, content: string) {
    this.noteGuard();
    const rel = this.rp(p);
    const pol = await this.backend.policy();
    // C32: a proposed instruction file is stored as `<name>.proposed`, so no harness loads it as instructions; a
    // person renames it when merging. Agent-config folders (.claude/, .github/, ...) stay refused (gate below).
    const target = proposalTarget(rel, pol.slug) ?? `.agents/proposals/${pol.slug}/${rel}`;
    await this.gate([target], "write");
    const r = await this.backend.write(target, { edit: { full: content } });
    this.after(target, r);
    return { status: "proposed" as const, pid: `file:${target}`, version: r.version, path: target };
  }

  // ---------- handoffs (5.3) ----------
  async readLedger(): Promise<HandoffLine[]> {
    try { return parseLedger(decodeText((await this.backend.read(HANDOFFS)).bytes)); }
    catch (e) { if ((e as { code?: string }).code === "NOT_FOUND") return []; throw e; }
  }
  private async appendLine(line: HandoffLine) {
    await this.gate([HANDOFFS], "append");
    const { seq: _s, ...clean } = line;
    return this.backend.write(HANDOFFS, { edit: { appendRecords: [JSON.stringify(clean)] } });
  }

  async handoffSignal(o: { to?: string; paths?: string[]; note?: string; event?: "offer" | "done" | "release"; id?: string; fromHuman?: boolean }) {
    this.noteGuard();
    const me = await this.me();
    const event = o.event ?? "offer";
    if (event !== "offer") {
      const id = o.id; if (!id) throw err("USAGE", "done and release need the handoff id");
      const h = this.held.get(id); if (!h) throw err("LEASE_LOST", `no held claim on ${id}`);
      await this.leaseCheck(h.paths);
      await this.gate([HANDOFFS], "append");
      await this.backend.releaseClaim(id, h.fence, event);
      this.held.delete(id);
      return { handoff_id: id, event };
    }
    const paths = (o.paths ?? []).map((p) => this.rp(p));
    const hop = o.fromHuman || this.lastHop < 0 ? 0 : this.lastHop + 1;
    if (hop >= HOP_MAX) throw err("AGENT_LOOP", `handoff chain reached hop ${hop}; a person must edit the task note first`);
    const cut = paths.length ? await this.backend.awaitDurable(paths) : null;
    const version: Record<string, Version> = {};
    for (const p of paths) version[p] = (await this.backend.read(p)).version;
    const id = o.id ?? newHandoffId();
    const cutStr = cut ? (cut.kind === "seq" ? `seq:${cut.seq}:${cut.chain16}` : `local:${cut.mtimeNs}:${cut.hash.slice(0, 16)}`) : undefined;
    const line: HandoffLine = { id, event: "offer", from: me, to: o.to ?? "anyone", hop, paths, version, ...(cutStr ? { cut: cutStr } : {}), ...(o.note ? { note: o.note } : {}), ts: new Date(this.now()).toISOString() };
    const r = await this.appendLine(line);
    return { handoff_id: id, version: r.version, cut: cutStr ?? null, hop };
  }

  async claimHandoff(id: string, leaseMs = LEASE_DEFAULT_MS) {
    this.noteGuard();
    const me = await this.me();
    await this.gate([HANDOFFS], "append");
    const lease = Math.min(Math.max(1000, leaseMs), LEASE_MAX_MS);
    const lines = await this.readLedger();
    const st = ledgerState(lines, this.backend.kind === "obre" ? "fence" : "ts", this.mutant).get(id);
    if (!st?.offer) throw err("NOT_FOUND", `no offer ${id}`);
    if (st.status === "done") return { won: false, authority: this.backend.caps.sequencedClaims ? "sequenced" : "local", winner: st.holder?.from ?? null, fence: null, lease_ms: lease, status: "done" };
    let prevFence: bigint | undefined;
    if (st.status === "held" && st.holder) {
      if (st.holder.from === me) {
        if (!this.held.has(id)) this.held.set(id, { fence: BigInt(st.holder.fence), paths: st.offer.paths ?? [], leaseMs: st.holder.leaseMs, lastAck: this.now(), hop: st.offer.hop ?? 0 });
        return { won: true, authority: this.backend.caps.sequencedClaims ? "sequenced" : "local", fence: String(st.holder.fence), lease_ms: st.holder.leaseMs };
      }
      const seenAt = this.lineSeen.get(`${id}:${st.holder.fence}`) ?? Date.parse(st.holder.lastTs);
      if (this.now() - seenAt <= st.holder.leaseMs + LAPSE_GRACE_MS) return { won: false, authority: this.backend.caps.sequencedClaims ? "sequenced" : "local", winner: st.holder.from, fence: String(st.holder.fence), lease_ms: st.holder.leaseMs };
      prevFence = BigInt(st.holder.fence);
    }
    // C46 (UNIFIED-SPEC 5.3): a listed doc holding an entry this device could not import (any seq this device has seen,
    // which covers every one at or below the offer's)
    if (st.offer.paths?.length && this.backend.blockedBy) {
      const b = await this.backend.blockedBy(st.offer.paths);
      if (b.length) throw err("HANDOFF_BLOCKED", `offer ${id} covers changes this device could not import: ${b.join(", ")}; not started`);
    }
    const r = await this.backend.claim(id, { leaseMs: lease, ...(prevFence !== undefined ? { prevFence } : {}) });
    if (r.won && r.fence !== undefined) {
      this.held.set(id, { fence: r.fence, paths: st.offer.paths ?? [], leaseMs: lease, lastAck: this.now(), hop: st.offer.hop ?? 0 });
      this.lastHop = st.offer.hop ?? 0;
    }
    return { won: r.won, authority: r.authority, winner: r.winner ?? (r.won ? me : null), fence: r.fence !== undefined ? String(r.fence) : null, lease_ms: lease };
  }

  async renewClaim(id: string) {
    this.noteGuard();
    const h = this.held.get(id);
    if (!h) throw err("LEASE_LOST", `no held claim on ${id}`);
    await this.gate([HANDOFFS], "append");
    const r = await this.backend.renewClaim(id, h.fence);
    if (!r.ok) { this.held.delete(id); throw err("LEASE_LOST", `lease on handoff ${id} is lost`); }
    h.lastAck = this.now();
    return { fence: String(h.fence), lease_ms: h.leaseMs };
  }

  private async releaseForPath(p: string, _me: string) {
    for (const [id, h] of this.held) if (h.paths.includes(p)) { await this.backend.releaseClaim(id, h.fence, "release").catch(() => undefined); this.held.delete(id); }
  }
  heldClaims() { return [...this.held].map(([id, h]) => ({ id, fence: String(h.fence), paths: h.paths })); }
}
