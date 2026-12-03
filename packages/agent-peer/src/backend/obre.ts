// ObreSyncBackend (UNIFIED-SPEC 1.3): Layer 1 over @obsidian-mp/core's Engine and ShareHandle. Writes fork at `base`,
// apply the Edit with the same merge code Native uses to get the new text, and hand it to `agentEdit`, which merges it
// into head under the replica's bound agent peer (2.5.1). Claims are sequenced ledger lines (5.3, authority
// `sequenced`); `awaitDurable` waits for OP_ACK of every outstanding op. Every receiving client enforces policy again.
import type { Engine, EngineEvent, Frontiers, ShareHandle } from "../../../core/src/ports.js";
import { decodeCanonVV, encodeCanonVV } from "../../../core/src/wire/index.js";
import { b64u, unb64u } from "../../../core/src/util/bytes.js";
import { err } from "../errors.js";
import type { Mutants } from "../mutants.js";
import { AR2_LIST, HANDOFFS } from "../convention/protected.js";
import { ledgerState, parseLedger } from "../convention/ledger.js";
import { steerDiff } from "../convention/steer.js";
import { applyEdit, decodeText, kindOf, validatesAs } from "../merge/edit.js";
import type { Author, BackendCaps, BackendEvent, ClaimResult, Cut, Edit, Entry, Identity, Path, Policy, PresencePeer, SyncBackend, Version, WriteOpts, WriteResult } from "./types.js";
import { globRe } from "./native.js";
import { setTimeout } from "node:timers";

const te = new TextEncoder();
export const obreVersion = (f: Frontiers): Version => "f1." + b64u(encodeCanonVV(f.map((x) => [x.peer, x.counter] as [bigint, number])));
export function parseObreVersion(v: Version): Frontiers {
  if (typeof v !== "string" || !v.startsWith("f1.")) throw err("BAD_VERSION", "not an Obre version (f1.)");
  try { return decodeCanonVV(unb64u(v.slice(3))).map(([peer, counter]) => ({ peer, counter })); }
  catch { throw err("BAD_VERSION", "version does not decode"); }
}
const sameFr = (a: Frontiers, b: Frontiers) => obreVersion(a) === obreVersion(b);

/** Disk operations of the mount folder the engine watches (NodeDiskPort in production): moves and deletes go through
 *  the disk so the engine's own watcher turns them into tree moves, exactly as a person's rename would. */
export interface ObreFileOps { rename(from: Path, to: Path): Promise<void>; trash(p: Path): Promise<void>; exists(p: Path): Promise<boolean> }
export interface ObreOptions {
  engine: Engine; share: ShareHandle; root: string; slug: string; name?: string; capIdB64u: string; expiresAt?: bigint; sponsor?: string;
  files?: ObreFileOps; mutant?: Mutants; now?: () => number;
  /** share kind when the caller knows it; else read from the engine's share record */
  shareKind?: "note" | "folder";
  /** runs an engine call to completion (tests: advance the fake clock); production: identity */
  drive?: <T>(p: Promise<T>) => Promise<T>;
  /** one poll wait while a move or delete reaches the index; production: setTimeout. Tests pass fake-clock time plus real
   *  time: the index needs both (watcher timers on the fake clock, real async work), and a real timer under drive() races
   *  drive's fake-time budget */
  sleep?: (ms: number) => Promise<void>;
  /** C8: an own acknowledged entry was refused by the room's rules (openObre marks the state folder for a rebuild) */
  onDiverged?: (detail: string) => void;
}

function mapErr(e: unknown): never {
  const m = (e as Error)?.message ?? String(e);
  const c = (e as { code?: string })?.code;
  if (c && /^[A-Z_]+$/.test(c) && c !== "ERR") throw err(c.replace(/^ERR_/, ""), m);
  if (/READ capability/.test(m)) throw err("AGENT_MODE", m);
  if (/no such|not found|unknown path/i.test(m)) throw err("NOT_FOUND", m);
  throw e;
}

export class ObreSyncBackend implements SyncBackend {
  readonly kind = "obre" as const;
  readonly caps: BackendCaps = { liveMerge: true, sequencedClaims: true, presence: true, revocation: true, attribution: true, history: true };
  private readonly o: ObreOptions;
  private readonly now: () => number;
  private readonly d: <T>(p: Promise<T>) => Promise<T>;
  private headSeq = 0;
  private recent: Array<{ path: string; slug: string; t: number }> = [];
  private offs: Array<() => void> = [];
  private closers = new Set<() => void>();
  private revoked = false;
  /** C8: paths whose own acknowledged entry the room refused; this replica no longer matches the room */
  private diverged = new Set<string>();
  /** member names by cap, from presence (op events carry only the cap) */
  private names = new Map<string, string>();
  /** last author per path and versions seen per path (own writes, sequenced ops), for list modifiedBy and history */
  private lastBy = new Map<string, Author>();
  private hist = new Map<string, { version: Version; by?: Author; at: bigint }[]>();
  private peersNow: PresencePeer[] = [];
  noteShare(): boolean {
    // core's ShareHandle has no public kind; the engine keeps it on the share record (same reach as core's worker host)
    return (this.o.shareKind ?? (this.o.share as unknown as { rec?: { kind?: string } }).rec?.kind) === "note";
  }
  private noteHist(p: string, version: Version, by?: Author) {
    const h = this.hist.get(p) ?? [];
    if (h[0]?.version === version) return;
    h.unshift({ version, ...(by ? { by } : {}), at: BigInt(this.now()) });
    if (h.length > 64) h.length = 64;
    this.hist.set(p, h);
  }
  private authorOf(op: { capIdB64u?: string; agent: boolean }): Author {
    const pv = this.o.share.policy();
    const agentSlug = op.agent ? this.slugOf(op.capIdB64u) : undefined;
    return { name: agentSlug ?? pv.agents.find((a) => a.capIdB64u === op.capIdB64u)?.name ?? (op.capIdB64u ? this.names.get(op.capIdB64u) : undefined) ?? "person", agent: op.agent, capPrefix: op.capIdB64u?.slice(0, 8), ...(agentSlug ? { slug: agentSlug } : {}), verified: true };
  }
  private selfAuthor(): Author { return { name: this.o.name ?? this.o.slug, agent: true, capPrefix: this.o.capIdB64u.slice(0, 8), slug: this.o.slug, verified: true }; }
  constructor(o: ObreOptions) {
    this.o = o; this.now = o.now ?? Date.now; this.d = o.drive ?? ((p) => p);
    this.offs.push(o.engine.on("status", (e) => { if (e.type === "status" && e.roomIdB64u === o.share.roomIdB64u) this.headSeq = Math.max(this.headSeq, e.headSeq); }));
    this.offs.push(o.engine.on("alert", (e) => {
      if (e.type !== "alert" || (e.alert.roomIdB64u && e.alert.roomIdB64u !== o.share.roomIdB64u)) return;
      if (e.alert.code === "REVOKED") this.revoked = true;
      if (e.alert.code === "DIVERGED") {   // C8 (SPEC 2.6): every other device refuses that entry
        this.diverged.add(e.alert.path ? this.rel(e.alert.path) : "?");
        o.onDiverged?.(`${[...this.diverged].join(", ")}: ${e.alert.detail ?? "own entry refused by the import rules"}`);
      }
    }));
    this.offs.push(o.engine.on("presence", (e) => {
      if (e.type !== "presence" || e.roomIdB64u !== o.share.roomIdB64u) return;
      for (const x of e.peers) if (x.name) this.names.set(x.capIdB64u, x.name);
      this.peersNow = e.peers.filter((x) => x.capIdB64u !== o.capIdB64u).map((x) => ({ name: x.name, agent: x.agent, ...(x.path ? { path: this.rel(x.path) } : {}), shape: x.shape, anchor: x.anchor, head: x.head, at: this.now() }));
    }));
    this.offs.push(o.engine.on("op", (e) => {
      if (e.type !== "op" || e.op.roomIdB64u !== o.share.roomIdB64u || !e.op.path) return;
      const rp = this.rel(e.op.path), by = this.authorOf(e.op);
      this.lastBy.set(rp, by);
      void o.share.read(e.op.path).then((r) => this.noteHist(rp, obreVersion(r.version), by), () => undefined);
      if (!e.op.agent) return;
      this.recent.push({ path: this.rel(e.op.path), slug: this.slugOf(e.op.capIdB64u) ?? "?", t: this.now() });
      if (this.recent.length > 512) this.recent.splice(0, this.recent.length - 512);
    }));
  }
  /** a revoked or detached share takes no writes: the engine would apply them to its local docs only, and the agent
   *  would be told "applied" for a change no one else will ever see */
  private live(): void {
    if (this.revoked) throw err("KEY_REVOKED", "this agent key was revoked; nothing written");
    if (this.o.share.state === "detached") throw err("OFFLINE", "the share is detached from the relay; nothing written");
    if (this.diverged.size) throw err("DIVERGED", `the room refused this agent's own change to ${[...this.diverged].join(", ")}, so this copy no longer matches the room; nothing written. Restart the agent: it rebuilds from the room at the next start`);
  }
  private full(p: Path): string { return p ? `${this.o.root}/${p}` : this.o.root; }
  private rel(p: string): string { return p.startsWith(this.o.root + "/") ? p.slice(this.o.root.length + 1) : p; }
  private slugOf(cap?: string): string | undefined { return cap ? this.o.share.policy().agents.find((a) => a.capIdB64u === cap)?.slug : undefined; }
  private files(): string[] { return this.o.share.files().map((p) => this.rel(p)); }

  async identity(): Promise<Identity> {
    const pol = await this.policy();
    return { name: this.o.name ?? this.o.slug, agent: true, role: (["read", "comment", "write", "admin"] as const)[this.o.share.role - 1], capPrefix: this.o.capIdB64u.slice(0, 8), sponsor: this.o.sponsor, roomPrefix: this.o.share.roomIdB64u.slice(0, 8), safetyWords: this.o.share.safetyFingerprint(), mode: pol.mode, expiresAt: this.o.expiresAt };
  }
  async policy(): Promise<Policy> {
    const v = this.o.share.policy();
    const me = v.agents.find((a) => a.capIdB64u === this.o.capIdB64u);
    const st = me?.effective.state ?? "removed";
    const s = v.settings ?? {};
    return {
      mode: me?.effective.mode ?? "read", state: st === "live" && v.all_agents !== "paused" ? "live" : "paused", slug: me?.slug ?? this.o.slug,
      protected: [...AR2_LIST, ...(v.protected_extra ?? [])],
      settings: { focusGuard: s.focus_guard !== false, allowCsvFormulas: s.allow_csv_formulas === true, maxAgentWritersPerDoc: typeof s.max_agent_writers_per_doc === "number" ? s.max_agent_writers_per_doc : 5 },
    };
  }

  async list(dir: Path, o: { recursive?: boolean; glob?: string } = {}): Promise<Entry[]> {
    const all = this.files();
    const pre = dir ? dir + "/" : "";
    if (dir && !all.some((p) => p.startsWith(pre))) throw err("NOT_FOUND", `no such folder: ${dir}`);
    const out = new Map<string, Entry>();
    const glob = o.glob ? globRe(o.glob) : null;
    for (const p of all) {
      if (!p.startsWith(pre)) continue;
      if (glob && !glob.test(p)) continue;
      const rest = p.slice(pre.length).split("/");
      if (!o.recursive && rest.length > 1) { const f = pre + rest[0]; out.set(f, { path: f, type: "folder", size: 0 }); continue; }
      for (let i = 1; i < rest.length; i++) { const f = pre + rest.slice(0, i).join("/"); out.set(f, { path: f, type: "folder", size: 0 }); }
      let size = 0; let version: Version | undefined;
      try { const r = await this.d(this.o.share.read(this.full(p))); size = te.encode(r.text).length; version = obreVersion(r.version); } catch { /* cold or opaque doc */ }
      const modifiedBy = this.lastBy.get(p);
      out.set(p, { path: p, type: "file", size, version, ...(modifiedBy ? { modifiedBy } : {}) });
    }
    return [...out.values()].filter((e) => !glob || glob.test(e.path)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  async read(p: Path, o?: { at?: Version }): Promise<{ bytes: Uint8Array; version: Version }> {
    if (!this.files().includes(p)) throw err("NOT_FOUND", `no such file: ${p}`);
    const r = await this.d(this.o.share.read(this.full(p), o?.at ? parseObreVersion(o.at) : undefined)).catch(mapErr);
    return { bytes: te.encode(r.text), version: obreVersion(r.version) };
  }

  private async newText(p: Path, change: { base?: Version; edit: Edit }, exists: boolean): Promise<{ text: string; base: Frontiers; baseText: string }> {
    const kind = kindOf(p);
    const pol = await this.policy();
    const ctx = { path: p, allowCsvFormulas: !!pol.settings?.allowCsvFormulas, noCsvFormulaGuard: !!this.o.mutant?.noCsvFormulaGuard };
    if (kind === "blob" && !("full" in change.edit)) throw err("INVALID_CONTENT", "binary files take full writes only");
    const headOrBase = "csvUpsert" in change.edit || "appendRecords" in change.edit || !change.base;
    const at = !exists ? undefined : headOrBase ? undefined : parseObreVersion(change.base!);
    const cur = exists ? await this.d(this.o.share.read(this.full(p), at)).catch(mapErr) : { text: "", version: [] as Frontiers };
    const text = "full" in change.edit && typeof change.edit.full !== "string" && kind !== "csv" ? decodeText(change.edit.full) : applyEdit(cur.text, change.edit, ctx);
    const vk = kind === "canvas" ? "json" : kind === "base" ? "yaml" : kind;
    if ((vk === "json" || vk === "yaml" || vk === "records") && !validatesAs(vk, text)) throw err("INVALID_CONTENT", `${p}: the edit does not parse as ${kind}; nothing written`);
    return { text, base: cur.version, baseText: cur.text };
  }

  /** spec 4.4 focus guard: does base -> next change the block (maximal run of non-blank lines) holding a person's
   *  caret or selection, from presence under 30 s old? */
  private focusHit(p: Path, baseText: string, next: string, on: boolean): boolean {
    if (!on || this.o.mutant?.noFocusGuard) return false;
    const now = this.now();
    const carets = this.peersNow.filter((x) => !x.agent && x.path === p && x.at !== undefined && now - x.at < 30_000 && (x.anchor !== undefined || x.head !== undefined));
    if (!carets.length || baseText === next) return false;
    let a = 0;
    while (a < baseText.length && a < next.length && baseText[a] === next[a]) a++;
    let z = 0;
    while (z < baseText.length - a && z < next.length - a && baseText[baseText.length - 1 - z] === next[next.length - 1 - z]) z++;
    const lo = a, hi = baseText.length - z;
    for (const c of carets) {
      const [g0, g1] = guardBlock(baseText, Math.min(c.anchor ?? c.head!, c.head ?? c.anchor!), Math.max(c.anchor ?? c.head!, c.head ?? c.anchor!));
      if (lo <= g1 && hi >= g0) return true;
    }
    return false;
  }

  async write(p: Path, change: { base?: Version; edit: Edit }, o: WriteOpts = {}): Promise<WriteResult> {
    this.live();
    const exists = this.files().includes(p);
    if (o.createOnly && exists) throw err("EXISTS", `file exists: ${p}`);
    if (o.ifUnchanged && change.base && exists) {
      const head = (await this.d(this.o.share.read(this.full(p))).catch(mapErr)).version;
      if (!sameFr(head, parseObreVersion(change.base))) throw err("STALE_VERSION", `${p} changed since ${change.base.slice(0, 12)}`, { version: obreVersion(head) });
    }
    const { text, base, baseText } = await this.newText(p, change, exists);
    if (exists && this.focusHit(p, baseText, text, !!(await this.policy()).settings?.focusGuard)) {
      if (o.onHumanFocus !== "propose") throw err("HUMAN_EDITING", `a person is editing that part of ${p}; retry, or pass on_human_focus: "propose"`, { retryAfterMs: 2000 });
      const before = new Set(this.o.share.proposals(this.full(p)).map((x) => x.pidHex));
      const pf = await this.d(this.o.share.agentEdit(this.full(p), base, { newText: text }, "propose")).catch(mapErr);
      const pid = this.o.share.proposals(this.full(p)).find((x) => !before.has(x.pidHex))?.pidHex ?? "";
      return { status: "proposed", version: obreVersion(pf), pid };
    }
    const fr = await this.d(this.o.share.agentEdit(this.full(p), base, { newText: text }, "direct")).catch(mapErr);
    this.lastBy.set(p, this.selfAuthor()); this.noteHist(p, obreVersion(fr), this.selfAuthor());
    return { status: "applied", version: obreVersion(fr) };
  }

  async propose(p: Path, change: { base: Version; edit: Edit }): Promise<{ status: "proposed"; pid: string; version: Version }> {
    this.live();
    const { text, base } = await this.newText(p, change, this.files().includes(p));
    const before = new Set(this.o.share.proposals(this.full(p)).map((x) => x.pidHex));
    const fr = await this.d(this.o.share.agentEdit(this.full(p), base, { newText: text }, "propose")).catch(mapErr);
    const pid = this.o.share.proposals(this.full(p)).find((x) => !before.has(x.pidHex))?.pidHex ?? "";
    return { status: "proposed", pid, version: obreVersion(fr) };
  }

  private wait() { return this.o.sleep ? this.o.sleep(25) : this.d(new Promise<void>((r) => setTimeout(r, 25))); }
  private async untilFiles(ok: (f: string[]) => boolean, what: string) {
    for (let i = 0; i < 200; i++) { if (ok(this.files())) return; await this.wait(); }
    throw err("STALE_VERSION", `${what} did not reach the index`);
  }
  /** the engine writes the agent's own new note to the mounted folder on a debounce: a move or delete right after
   *  write_file waits for it on disk (else the rename or trash meets ENOENT) */
  private async onDisk(p: Path) {
    for (let i = 0; i < 200; i++) { if (await this.o.files!.exists(p)) return; await this.wait(); }
    throw err("STALE_VERSION", `${p} is not on disk yet; retry`);
  }
  async move(from: Path, to: Path): Promise<{ version: Version }> {
    this.live();
    if (!this.o.files) throw err("UNSUPPORTED", "move needs a mounted folder (obmp-agent mount)");
    if (!this.files().includes(from)) throw err("NOT_FOUND", `no such file: ${from}`);
    if (this.files().includes(to)) throw err("EXISTS", `target exists: ${to}`);
    await this.onDisk(from);
    await this.o.files.rename(from, to);
    await this.untilFiles((f) => f.includes(to) && !f.includes(from), `move ${from}`);
    await this.d(this.o.share.awaitAck());
    return { version: (await this.read(to)).version };
  }
  async trash(p: Path): Promise<{ restorableDays: number }> {
    this.live();
    if (!this.o.files) throw err("UNSUPPORTED", "delete needs a mounted folder (obmp-agent mount)");
    if (!this.files().includes(p)) throw err("NOT_FOUND", `no such file: ${p}`);
    await this.onDisk(p);
    await this.o.files.trash(p);
    await this.untilFiles((f) => !f.includes(p), `delete ${p}`);
    await this.d(this.o.share.awaitAck());
    return { restorableDays: 30 };
  }
  async restore(p: Path, to: Version): Promise<{ version: Version }> {
    this.live();
    const fr = await this.d(this.o.share.restore(this.full(p), parseObreVersion(to))).catch(mapErr);
    this.lastBy.set(p, this.selfAuthor()); this.noteHist(p, obreVersion(fr), this.selfAuthor());
    return { version: obreVersion(fr) };
  }
  async history(p: Path): Promise<{ version: Version; by?: Author; at: bigint }[]> {
    const cur = (await this.read(p)).version;
    this.noteHist(p, cur, this.lastBy.get(p));
    return [...this.hist.get(p)!];
  }

  async awaitDurable(_paths: Path[]): Promise<Cut> {
    // C6: the chain point the relay sequenced this replica's changes at (seq and chain hash), checkable on any device
    if (!this.o.share.awaitDurable) throw err("NEEDS_NEWER_APP", "this core has no awaitDurable; update obmp-agent");
    const p = await this.d(this.o.share.awaitDurable()).catch(mapErr);
    return { kind: "seq", seq: BigInt(p.seq), chain16: p.chainHashHex.slice(0, 16) };
  }

  /** C46: entries this device could not import that may sit in one of paths (an entry with no known path could be in
   *  any of them). Every entry at or below the offer's seq is among them: this device has imported the offer line. */
  async blockedBy(paths: Path[]): Promise<string[]> {
    const q = this.o.share.quarantined ? await this.d(this.o.share.quarantined()).catch(mapErr) : [];
    const want = new Set(paths.map((p) => this.full(p)));
    return q.filter((x) => x.path === undefined || want.has(x.path))
      .map((x) => `${x.path ? this.rel(x.path) : "an entry not decrypted here"} (seq ${x.seq ?? "?"})`);
  }

  /** 5.3 sequenced claim: append `claim`, wait for its OP_ACK (every entry sequenced below it is then applied), and
   *  if no rival `claimed` line for this id and prev_fence is already there, append `claimed` and wait for that too.
   *  Readers decide only from `claimed` lines: lowest fence, tie by lowest `from`. Core exposes no own-entry
   *  server_seq to agent-peer, so the fence is max(fence in the ledger) + 1; a rival claimed line sequenced later with
   *  a lower or tied-and-lower fence ends this one, and the next guarded write fails with LEASE_LOST (5.3 rule 5). */
  async claim(key: string, o: { leaseMs?: number; prevFence?: bigint } = {}): Promise<ClaimResult> {
    this.live();
    const me = (await this.policy()).slug;
    const prev = o.prevFence !== undefined ? Number(o.prevFence) : null;
    const ts = () => new Date(this.now()).toISOString();
    const st0 = ledgerState(await this.ledger(), "fence", this.o.mutant).get(key);
    await this.append({ id: key, event: "claim", from: me, lease_ms: o.leaseMs, prev_fence: prev, hop: st0?.hop ?? 0, ts: ts() });
    await this.d(this.o.share.awaitAck()).catch(mapErr);
    const lines = await this.ledger();
    const rival = lines.filter((l) => l.id === key && l.event === "claimed" && (l.prev_fence ?? null) === prev && l.from !== me);
    if (rival.length) {
      const st = ledgerState(lines, "fence", this.o.mutant).get(key);
      return { won: false, authority: "sequenced", winner: st?.holder?.from ?? rival[0].from, ...(st?.holder ? { fence: BigInt(st.holder.fence) } : {}) };
    }
    const fence = Math.max(0, prev ?? 0, ...lines.map((l) => (typeof l.fence === "number" ? l.fence : 0))) + 1;
    await this.append({ id: key, event: "claimed", from: me, lease_ms: o.leaseMs, fence, prev_fence: prev, ts: ts() });
    await this.d(this.o.share.awaitAck()).catch(mapErr);
    const st = ledgerState(await this.ledger(), "fence", this.o.mutant).get(key);
    const won = st?.holder?.fence === fence && st.holder.from === me;
    return { won, authority: "sequenced", winner: st?.holder?.from, ...(won ? { fence: BigInt(fence) } : st?.holder ? { fence: BigInt(st.holder.fence) } : {}) };
  }
  async renewClaim(key: string, fence: bigint): Promise<{ ok: boolean }> {
    const st = ledgerState(await this.ledger(), "fence", this.o.mutant).get(key);
    if (!this.o.mutant?.noFence && (!st?.holder || st.holder.fence !== Number(fence) || st.ended.has(Number(fence)))) return { ok: false };
    await this.append({ id: key, event: "renew", from: (await this.policy()).slug, fence: Number(fence), ts: new Date(this.now()).toISOString() });
    return { ok: true };
  }
  async releaseClaim(key: string, fence: bigint, outcome: "done" | "release"): Promise<void> {
    await this.append({ id: key, event: outcome, from: (await this.policy()).slug, fence: Number(fence), ts: new Date(this.now()).toISOString() });
  }
  private async ledger() {
    if (!this.files().includes(HANDOFFS)) return [];
    return parseLedger((await this.d(this.o.share.read(this.full(HANDOFFS)))).text);
  }
  private async append(line: Record<string, unknown>) {
    this.live();
    await this.write(HANDOFFS, { edit: { appendRecords: [JSON.stringify(line)] } });
    await this.d(this.o.share.awaitAck());
  }

  peers(): PresencePeer[] { return [...this.peersNow]; }
  async presence(p: Path, range?: { anchor: number; head: number }): Promise<void> {
    await this.d(this.o.share.presence(this.full(p), range)).catch(mapErr);
  }
  recentWriters(p: string, ms: number): string[] {
    const t = this.now() - ms;
    return [...new Set(this.recent.filter((r) => r.path === p && r.t >= t).map((r) => r.slug))];
  }

  watch(): AsyncIterable<BackendEvent> {
    const queue: BackendEvent[] = []; let wake: (() => void) | null = null; let closed = false; let cursor = 0;
    const push = (e: BackendEvent) => { queue.push(e); const w = wake; wake = null; w?.(); };
    const texts = new Map<string, string>(); const tainted = new Set<string>(); const ledgerSeen = { n: -1 };
    let lastPol = "";
    const me = this.o.capIdB64u;
    const work: Promise<void>[] = [];
    const onOp = async (op: Extract<EngineEvent, { type: "op" }>["op"]) => {
      if (op.roomIdB64u !== this.o.share.roomIdB64u || !op.path) return;
      const rel = this.rel(op.path);
      const self = op.capIdB64u === me;
      const agentSlug = op.agent ? this.slugOf(op.capIdB64u) : undefined;
      const origin = self ? "self" : op.agent ? "agent" : "human";
      const pv = this.o.share.policy();
      const by: Author = { name: agentSlug ?? pv.agents.find((a) => a.capIdB64u === op.capIdB64u)?.name ?? (op.capIdB64u ? this.names.get(op.capIdB64u) : undefined) ?? "person", agent: op.agent, capPrefix: op.capIdB64u?.slice(0, 8), ...(agentSlug ? { slug: agentSlug } : {}), verified: true };
      const exists = this.files().includes(rel);
      let text: string | null = null; let version: Version | undefined;
      if (exists) { try { const r = await this.d(this.o.share.read(op.path)); text = r.text; version = obreVersion(r.version); } catch { /* opaque */ } }
      push({ type: "file", cursor: `o:${++cursor}`, path: rel, op: exists ? "modify" : "delete", version, origin, by, ...(agentSlug ? { agentSlug } : {}) });
      if (rel === HANDOFFS && text !== null) {
        const lines = parseLedger(text);
        for (const l of lines.slice(Math.max(0, ledgerSeen.n))) push({ type: "handoff", cursor: `o:${++cursor}`, line: l, origin: l.from === (await this.policy()).slug ? "self" : op.agent ? "agent" : "human" });
        ledgerSeen.n = lines.length;
      }
      if (rel.endsWith(".md") && text !== null) {
        const prev = texts.get(rel) ?? ""; texts.set(rel, text);
        const deltas = steerDiff(prev, text);
        if (op.agent && !this.o.mutant?.steerFromAgents) { for (const dd of deltas) if (dd.callout) tainted.add(dd.callout); return; }
        for (const dd of deltas) {
          if (dd.callout && tainted.has(dd.callout)) continue;
          push({ type: "steer", cursor: `o:${++cursor}`, path: rel, field: dd.field, value: dd.value, line: dd.line, checked: dd.checked, text: dd.text, target: dd.target, author: by.name, verified: true });
        }
      }
    };
    const prime = (async () => {
      for (const p of this.files()) {
        if (p.endsWith(".md")) { try { texts.set(p, (await this.d(this.o.share.read(this.full(p)))).text); } catch { /* cold */ } }
      }
      ledgerSeen.n = (await this.ledger().catch(() => [])).length;
      const pol = await this.policy(); lastPol = `${pol.mode}/${pol.state}`;
    })();
    let chain = prime;
    const offs = [
      this.o.engine.on("op", (e) => { if (e.type === "op") { chain = chain.then(() => onOp(e.op)).catch(() => undefined); work.push(chain); } }),
      this.o.engine.on("policy", (e) => {
        if (e.type !== "policy" || e.roomIdB64u !== this.o.share.roomIdB64u) return;
        void this.policy().then((pol) => { const k = `${pol.mode}/${pol.state}`; if (k !== lastPol) { lastPol = k; push({ type: "policy", cursor: `o:${++cursor}`, mode: pol.mode, state: pol.state }); } });
      }),
      this.o.engine.on("presence", (e) => {
        if (e.type !== "presence" || e.roomIdB64u !== this.o.share.roomIdB64u) return;
        push({ type: "presence", cursor: `o:${++cursor}`, peers: e.peers.map((x) => ({ name: x.name, agent: x.agent, path: x.path ? this.rel(x.path) : undefined, shape: x.shape, anchor: x.anchor, head: x.head })) });
      }),
    ];
    const close = () => { closed = true; for (const f of offs) f(); const w = wake; wake = null; w?.(); };
    this.closers.add(close);
    return {
      [Symbol.asyncIterator](): AsyncIterator<BackendEvent> {
        return {
          async next() {
            await prime.catch(() => undefined);
            while (!queue.length && !closed) await new Promise<void>((r) => { wake = r; });
            if (queue.length) return { value: queue.shift()!, done: false };
            return { value: undefined, done: true };
          },
          async return() { close(); return { value: undefined, done: true }; },
        };
      },
    };
  }

  async close(): Promise<void> { for (const c of this.closers) c(); this.closers.clear(); for (const f of this.offs) f(); this.offs = []; }
}

/** the guard region around [from, to]: the maximal run of non-blank lines holding it, as [start, end] offsets */
function guardBlock(text: string, from: number, to: number): [number, number] {
  const f = Math.max(0, Math.min(from, text.length)), t = Math.max(f, Math.min(to, text.length));
  let g0 = text.lastIndexOf("\n", f - 1) + 1;
  while (g0 > 0) {
    const prevStart = text.lastIndexOf("\n", g0 - 2) + 1;
    if (text.slice(prevStart, g0 - 1).trim() === "") break;
    g0 = prevStart;
  }
  let g1 = text.indexOf("\n", t); if (g1 < 0) g1 = text.length;
  while (g1 < text.length) {
    let nEnd = text.indexOf("\n", g1 + 1); if (nEnd < 0) nEnd = text.length;
    if (text.slice(g1 + 1, nEnd).trim() === "") break;
    g1 = nEnd;
  }
  return [g0, g1];
}
