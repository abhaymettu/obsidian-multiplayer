// NativeVaultBackend (UNIFIED-SPEC 1.4): a careful local file editor over a plain vault folder that some other sync
// layer (Obsidian Sync, iCloud, git, Obsidian native multiplayer) keeps in step. No relay, no keys. Agent-side state
// (base cache, history copies, claim locks, the local write log) lives under $OBMP_HOME/native/<vault_hash>/,
// outside the synced vault.
import * as fs from "node:fs";
import { setTimeout, clearTimeout } from "node:timers";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { err } from "../errors.js";
import type { Mutants } from "../mutants.js";
import { VaultJail } from "../ports/jail.js";
import { AR2_LIST, HANDOFFS, proposalTarget } from "../convention/protected.js";
import { LEASE_DEFAULT_MS, LEASE_MAX_MS, ledgerState, parseLedger } from "../convention/ledger.js";
import { steerDiff, callouts } from "../convention/steer.js";
import { applyEdit, decodeText, kindOf, validatesAs } from "../merge/edit.js";
import { mergeLines, mergeText } from "../merge/text.js";
import type {
  AgentState, Author, BackendCaps, BackendEvent, ClaimResult, Cut, Edit, Entry, HandoffLine, Identity, Mode, Path, Policy,
  SyncBackend, Version, WriteOpts, WriteResult,
} from "./types.js";

export const HYDRATE_MAX = 16 * 1024 * 1024;
const BASE_CACHE_MAX = 256 * 1024 * 1024, HISTORY_KEEP = 50, HISTORY_DAYS = 30, SWAP_RETRIES = 3, DEBOUNCE_MS = 120;
/** 3.5 staging-name ignore list (Fable R1 merged with Carbon STAGING_RE). */
export const STAGING_RE = /(^|\/)(\.obmp-tmp-[^/]*|[^/]*\.tmp|[^/]*\.swp|[^/]*~|\.#[^/]*|4913|[^/]*\.crswap|\.~lock\.[^/]*#)$/;
const POLICY_PATH = ".agents/policy.json";

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest();
export const nativeVersion = (b: Uint8Array): Version => "n1." + sha256(b).toString("base64url");
const versionHex = (v: Version): string => {
  if (!/^n1\.[A-Za-z0-9_-]{43}$/.test(v)) throw err("STALE_VERSION", `not a version of this backend: ${v.slice(0, 12)}`);
  return Buffer.from(v.slice(3), "base64url").toString("hex");
};
const te = new TextEncoder();
const MODES: Mode[] = ["read", "propose", "editor"];

export interface NativeOptions { home: string; slug: string; name?: string; device?: string; mutant?: Mutants; now?: () => number }

interface WriteLogLine { t: number; slug: string; path: string; h: string; op: string }

export class NativeVaultBackend implements SyncBackend {
  readonly kind = "native" as const;
  readonly caps: BackendCaps = { liveMerge: false, sequencedClaims: false, presence: false, revocation: false, attribution: false, history: true };
  readonly jail: VaultJail;
  readonly slug: string;
  private readonly state: string;
  private readonly mutant: Mutants;
  private readonly now: () => number;
  private readonly name: string;
  private readonly device: string;
  private closers = new Set<() => void>();

  constructor(vaultDir: string, o: NativeOptions) {
    this.mutant = o.mutant ?? {};
    this.jail = new VaultJail(vaultDir, this.mutant);
    if (!/^[a-z0-9-]{1,32}$/.test(o.slug)) throw err("USAGE", `agent slug must match [a-z0-9-]{1,32}: ${o.slug}`);
    this.slug = o.slug;
    this.name = o.name ?? o.slug;
    this.device = o.device ?? "agent";
    this.now = o.now ?? Date.now;
    const vh = sha256(this.jail.root).toString("hex").slice(0, 16);
    this.state = path.join(o.home, "native", vh);
    for (const d of ["base", "history", "claims"]) fs.mkdirSync(path.join(this.state, d), { recursive: true, mode: 0o700 });
  }

  // ---------- identity and policy ----------
  async identity(): Promise<Identity> { return { name: this.name, agent: true, mode: (await this.policy()).mode }; }

  async policy(): Promise<Policy> {
    let raw: unknown = {};
    const b = await this.jail.readFile(POLICY_PATH).catch(() => null);
    if (b) { try { raw = JSON.parse(decodeText(b)); } catch { raw = { all_agents: "paused" }; } }   // a broken policy file fails closed
    const p = raw as { agents?: Record<string, { mode?: string; state?: string }>; all_agents?: string; protected_extra?: unknown; settings?: Record<string, unknown> };
    const me = p.agents?.[this.slug] ?? {};
    const mode: Mode = MODES.includes(me.mode as Mode) ? (me.mode as Mode) : "editor";
    const state: AgentState = me.state === "paused" || me.state === "removed" || p.all_agents === "paused" ? "paused" : "live";
    const extra = Array.isArray(p.protected_extra) ? p.protected_extra.filter((x): x is string => typeof x === "string") : [];
    const s = p.settings ?? {};
    return {
      mode, state, slug: this.slug, protected: [...AR2_LIST, ...extra],
      settings: { focusGuard: false, allowCsvFormulas: s.allow_csv_formulas === true, maxAgentWritersPerDoc: typeof s.max_agent_writers_per_doc === "number" ? s.max_agent_writers_per_doc : 5 },
    };
  }

  // ---------- reads ----------
  async list(dir: Path, o?: { recursive?: boolean; glob?: string }): Promise<Entry[]> {
    const ents = await this.jail.list(dir, !!o?.recursive);
    const out: Entry[] = [];
    const glob = o?.glob ? globRe(o.glob) : null;
    for (const e of ents) {
      if (STAGING_RE.test(e.path) || e.path.split("/")[0] === ".trash") continue;
      if (glob && !glob.test(e.path)) continue;
      const ent: Entry = { path: e.path, type: e.type, size: e.size, mtimeNs: e.mtimeNs };
      if (e.type === "file" && e.size <= HYDRATE_MAX) {
        const b = await this.jail.readFile(e.path).catch(() => null);
        if (b) { ent.version = nativeVersion(b); ent.modifiedBy = this.authorOf(e.path, sha256(b).toString("hex")); }
      }
      out.push(ent);
    }
    return out;
  }

  async read(p: Path, o?: { at?: Version }): Promise<{ bytes: Uint8Array; version: Version }> {
    if (o?.at) {
      const b = await this.cached(o.at) ?? await this.fromHistory(p, o.at);
      if (!b) throw err("NOT_FOUND", `version not held locally for ${p}`);
      return { bytes: b, version: o.at };
    }
    const b = await this.jail.readFile(p);
    if (!b) throw err("NOT_FOUND", `no such file: ${p}`);
    const version = nativeVersion(b);
    await this.cachePut(b);
    return { bytes: b, version };
  }

  // ---------- writes ----------
  async write(p: Path, change: { base?: Version; edit: Edit }, o: WriteOpts = {}): Promise<WriteResult> {
    const rel = this.jail.rel(p);
    const kind = kindOf(rel);
    const policy = await this.policy();
    for (let attempt = 0; attempt < SWAP_RETRIES; attempt++) {
      const cur = await this.jail.readFile(rel);
      if (o.createOnly && cur) throw err("EXISTS", `file exists: ${rel}`);
      let baseBytes: Uint8Array | null;
      if (change.base) {
        baseBytes = await this.cached(change.base);
        if (!baseBytes) throw err("BASE_REQUIRED", `base version is not in this replica's cache; read ${rel} again`);
        if (o.ifUnchanged && (!cur || nativeVersion(cur) !== change.base)) throw err("STALE_VERSION", `${rel} changed since ${change.base.slice(0, 12)}`, { version: cur ? nativeVersion(cur) : undefined });
      } else baseBytes = cur;
      const curText = cur ? this.text(cur, kind) : "";
      let next: string;
      let conflictPath: string | undefined;
      if (kind === "blob") {
        if (!("full" in change.edit)) throw err("INVALID_CONTENT", "binary files take full writes only");
        if (cur && baseBytes && nativeVersion(cur) !== nativeVersion(baseBytes)) throw err("STALE_VERSION", `${rel} changed since your read`);
        const full = typeof change.edit.full === "string" ? te.encode(change.edit.full) : change.edit.full;
        const r = await this.commit(rel, cur, full);
        if (r === "stale") continue;
        return { status: "applied", version: nativeVersion(full) };
      }
      const ctx = { path: rel, allowCsvFormulas: !!policy.settings?.allowCsvFormulas, noCsvFormulaGuard: !!this.mutant.noCsvFormulaGuard };
      if ("csvUpsert" in change.edit || "appendRecords" in change.edit) {
        next = applyEdit(curText, change.edit, ctx);   // keyed upsert and appends are merges by construction: apply to head
      } else {
        const baseText = baseBytes ? this.text(baseBytes, kind) : "";
        const ours = applyEdit(baseText, change.edit, ctx);
        if ((kind === "json" || kind === "yaml" || kind === "canvas" || kind === "base") && !validatesAs(kind === "canvas" || kind === "base" ? (kind === "canvas" ? "json" : "yaml") : kind, ours))
          throw err("INVALID_CONTENT", `${rel}: the edit does not parse as ${kind}; nothing written`);
        next = kind === "records" || kind === "csv" ? mergeLines(baseText, ours, curText) : mergeText(baseText, ours, curText);
        const vk = kind === "canvas" ? "json" : kind === "base" ? "yaml" : kind;
        if ((vk === "json" || vk === "yaml") && !validatesAs(vk, next)) {
          // 3.4: a merge whose projection fails to parse writes a conflict file beside it and keeps the parsed side
          conflictPath = conflictName(rel, this.device, new Date(this.now()));
          await this.commit(conflictPath, null, te.encode(ours));
          next = curText;
        }
      }
      const bytes = te.encode(next);
      if (cur && Buffer.compare(Buffer.from(cur), Buffer.from(bytes)) === 0) return { status: "applied", version: nativeVersion(bytes), ...(conflictPath ? { conflictPath } : {}) };
      const r = await this.commit(rel, cur, bytes);
      if (r === "stale") continue;
      return { status: "applied", version: nativeVersion(bytes), ...(conflictPath ? { conflictPath } : {}) };
    }
    throw err("STALE_VERSION", `${rel} kept changing during the write; read it again`);
  }

  private text(b: Uint8Array, kind: string): string {
    if (b.length > HYDRATE_MAX && kind !== "blob") throw err("INVALID_CONTENT", "file over 16 MiB");
    return decodeText(b);
  }

  /** W1 swap commit + history copy + local write log. "stale" when head moved after it was read. */
  private async commit(rel: string, expect: Uint8Array | null, bytes: Uint8Array): Promise<"ok" | "stale"> {
    const eh = expect ? nativeVersion(expect) : null;
    const r = await this.jail.swapWrite(rel, bytes, (cur) => (cur ? nativeVersion(cur) : null) === eh);
    if (r === "stale") return "stale";
    if (r.displaced) await this.historyPut(rel, r.displaced);
    await this.cachePut(bytes);
    this.logWrite(rel, sha256(bytes).toString("hex"), "write");
    return "ok";
  }

  async propose(p: Path, change: { base: Version; edit: Edit }): Promise<{ status: "proposed"; pid: string; version: Version }> {
    const rel = this.jail.rel(p);
    const baseBytes = await this.cached(change.base);
    if (!baseBytes) throw err("BASE_REQUIRED", `base version is not in this replica's cache; read ${rel} again`);
    const policy = await this.policy();
    const proposed = te.encode(applyEdit(decodeText(baseBytes), change.edit, { path: rel, allowCsvFormulas: !!policy.settings?.allowCsvFormulas, noCsvFormulaGuard: !!this.mutant.noCsvFormulaGuard }));
    // C35: same on-disk rule as propose_file (instruction file -> `<name>.proposed`, agent-config folders refused)
    const target = proposalTarget(rel, this.slug);
    if (!target) throw err("PROTECTED_PATH", `${rel} is in an agent-config folder; agents never write it, not even as a proposal`);
    const r = await this.jail.swapWrite(target, proposed, () => true);
    if (r !== "stale" && r.displaced) await this.historyPut(target, r.displaced);
    this.logWrite(target, sha256(proposed).toString("hex"), "propose");
    return { status: "proposed", pid: "p_" + randomBytes(8).toString("base64url"), version: nativeVersion(proposed) };
  }

  async move(from: Path, to: Path): Promise<{ version: Version }> {
    const a = this.jail.rel(from), b = this.jail.rel(to);
    const bytes = await this.jail.readFile(a);
    if (!bytes) throw err("NOT_FOUND", `no such file: ${a}`);
    await this.jail.rename(a, b);
    this.logWrite(b, sha256(bytes).toString("hex"), "move");
    this.logWrite(a, "", "delete");
    return { version: nativeVersion(bytes) };
  }

  async trash(p: Path): Promise<{ restorableDays: number }> {
    const rel = this.jail.rel(p);
    const bytes = await this.jail.readFile(rel);
    if (!bytes) throw err("NOT_FOUND", `no such file: ${rel}`);
    await this.historyPut(rel, bytes);
    let dest = `.trash/${rel}`;
    if (await this.jail.exists(dest)) dest = `.trash/${rel.replace(/(\.[^./]+)?$/, ` ${this.now()}$1`)}`;
    await this.jail.rename(rel, dest);
    this.logWrite(rel, "", "delete");
    return { restorableDays: HISTORY_DAYS };
  }

  async restore(p: Path, to: Version): Promise<{ version: Version }> {
    const rel = this.jail.rel(p);
    const bytes = await this.cached(to) ?? await this.fromHistory(rel, to);
    if (!bytes) throw err("NOT_FOUND", `version not held locally for ${rel}`);
    for (let i = 0; i < SWAP_RETRIES; i++) {
      const cur = await this.jail.readFile(rel);
      if ((await this.commit(rel, cur, bytes)) === "ok") return { version: to };
    }
    throw err("STALE_VERSION", `${rel} kept changing during the restore`);
  }

  async history(p: Path): Promise<{ version: Version; by?: Author; at: bigint }[]> {
    const rel = this.jail.rel(p);
    const dir = this.historyDir(rel);
    const names = await fsp.readdir(dir).catch(() => [] as string[]);
    const out: { version: Version; by?: Author; at: bigint }[] = [];
    for (const n of names.sort().reverse()) {
      const b = new Uint8Array(await fsp.readFile(path.join(dir, n)));
      out.push({ version: nativeVersion(b), at: BigInt(n.split(".")[0]) });
    }
    const cur = await this.jail.readFile(rel);
    if (cur) out.unshift({ version: nativeVersion(cur), at: BigInt(this.now()) });
    return out;
  }

  // ---------- events ----------
  watch(_since?: string): AsyncIterable<BackendEvent> {
    const queue: BackendEvent[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    let cursor = 0;
    const push = (e: BackendEvent) => { queue.push(e); const w = wake; wake = null; w?.(); };
    const known = new Map<string, string>();          // path -> sha256 hex of last seen bytes
    const texts = new Map<string, string>();          // .md text for steer diffs
    const tainted = new Set<string>();                // callout lines an agent wrote or touched (L3)
    const ledgerSeen = { n: 0 };
    let lastPolicy = "";
    const pending = new Map<string, NodeJS.Timeout>();

    const prime = async () => {
      const ents = await this.jail.list("", true).catch(() => []);
      for (const e of ents) {
        if (e.type !== "file" || e.size > HYDRATE_MAX || STAGING_RE.test(e.path)) continue;
        const b = await this.jail.readFile(e.path).catch(() => null);
        if (!b) continue;
        known.set(e.path, sha256(b).toString("hex"));
        if (e.path.endsWith(".md") && b.length <= 1 << 20) texts.set(e.path, decodeText(b));
        if (e.path === HANDOFFS) ledgerSeen.n = parseLedger(decodeText(b)).length;
      }
      const pol = await this.policy(); lastPolicy = `${pol.mode}/${pol.state}`;
    };

    const handle = async (rel: string) => {
      if (closed) return;
      const b = await this.jail.readFile(rel).catch(() => null);
      const h = b ? sha256(b).toString("hex") : "";
      const prevH = known.get(rel);
      if (prevH === h || (!b && prevH === undefined)) return;          // hash-only echo classification
      if (b) known.set(rel, h); else known.delete(rel);
      const log = this.findWrite(rel, h);
      const origin = log ? (log.slug === this.slug ? "self" : "agent") : "unknown";
      const by: Author | undefined = log ? { name: log.slug, agent: true, slug: log.slug, verified: false } : undefined;
      const op = !b ? "delete" : prevH === undefined ? "create" : "modify";
      push({ type: "file", cursor: `n:${++cursor}`, path: rel, op, version: b ? nativeVersion(b) : undefined, origin, ...(by ? { by } : {}), ...(log ? { agentSlug: log.slug } : {}) });
      if (rel === POLICY_PATH) {
        const pol = await this.policy(); const k = `${pol.mode}/${pol.state}`;
        if (k !== lastPolicy) { lastPolicy = k; push({ type: "policy", cursor: `n:${++cursor}`, mode: pol.mode, state: pol.state }); }
      }
      if (rel === HANDOFFS && b) {
        const lines = parseLedger(decodeText(b));
        for (const l of lines.slice(ledgerSeen.n)) push({ type: "handoff", cursor: `n:${++cursor}`, line: l, origin: l.from === this.slug ? "self" : "unknown" });
        ledgerSeen.n = lines.length;
      }
      if (rel.endsWith(".md") && b && b.length <= 1 << 20) {
        const next = decodeText(b), prev = texts.get(rel) ?? "";
        texts.set(rel, next);
        const deltas = steerDiff(prev, next);
        if (origin === "self" || origin === "agent") {
          // L3: agent-written callouts never steer, now or later
          if (!this.mutant.steerFromAgents) { for (const d of deltas) if (d.callout) tainted.add(d.callout); return; }
        }
        for (const d of deltas) {
          if (d.callout && tainted.has(d.callout)) continue;
          push({ type: "steer", cursor: `n:${++cursor}`, path: rel, field: d.field, value: d.value, line: d.line, checked: d.checked, text: d.text, target: d.target, verified: false });
        }
        void callouts;
      }
    };

    let watcher: fs.FSWatcher | null = null;
    const ready = prime().then(() => {
      if (closed) return;
      watcher = fs.watch(this.jail.root, { recursive: true }, (_ev, f) => {
        if (!f) return;
        const rel = f.toString().split(path.sep).join("/").normalize("NFC");
        if (!this.mutant.syncTempFiles && STAGING_RE.test(rel)) return;     // temp names absorbed: only the rename target counts
        if (rel.split("/")[0] === ".trash") return;
        const t = pending.get(rel);
        if (t) clearTimeout(t);
        pending.set(rel, setTimeout(() => { pending.delete(rel); void handle(rel).catch(() => undefined); }, DEBOUNCE_MS));
      });
    });
    const close = () => { closed = true; watcher?.close(); for (const t of pending.values()) clearTimeout(t); const w = wake; wake = null; w?.(); };
    const closers = this.closers;
    closers.add(close);

    return {
      [Symbol.asyncIterator](): AsyncIterator<BackendEvent> {
        return {
          async next() {
            await ready;
            while (!queue.length && !closed) await new Promise<void>((r) => { wake = r; });
            if (queue.length) return { value: queue.shift()!, done: false };
            return { value: undefined, done: true };
          },
          async return() { close(); closers.delete(close); return { value: undefined, done: true }; },
        };
      },
    };
  }

  async awaitDurable(paths: Path[]): Promise<Cut> {
    const h = createHash("sha256");
    let mt = 0n;
    for (const p of paths) {
      const rel = this.jail.rel(p);
      const st = await this.jail.lstat(rel);
      if (!st) throw err("NOT_FOUND", `no such file: ${rel}`);
      const fh = await fsp.open(this.jail.abs(rel), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        // U7: the same post-open compare as VaultJail.readFile: a file swapped in after the lstat is never hashed
        const fst = await fh.stat({ bigint: true });
        if (fst.ino !== st.ino || fst.dev !== st.dev) throw err("PATH_TRAVERSAL", `file changed under the jail check: ${rel}`);
        await fh.sync(); h.update(rel + "\0" + nativeVersion(new Uint8Array(await fh.readFile())) + "\n");
      } finally { await fh.close(); }
      if (st.mtimeNs > mt) mt = st.mtimeNs;
    }
    return { kind: "local", mtimeNs: mt, hash: h.digest("base64url") };
  }

  // ---------- claims (1.4: O_EXCL lock outside the vault, local authority; ledger judged eventually) ----------
  private lockPath(key: string, prev: bigint | undefined) { return path.join(this.state, "claims", `${sha256(key + "\0" + (prev ?? "root")).toString("hex")}.lock`); }

  async readLedger(): Promise<HandoffLine[]> {
    const b = await this.jail.readFile(HANDOFFS).catch(() => null);
    return b ? parseLedger(decodeText(b)) : [];
  }
  async appendLedger(line: HandoffLine): Promise<void> {
    const { seq: _seq, ...clean } = line;
    await this.write(HANDOFFS, { edit: { appendRecords: [JSON.stringify(clean)] } });
  }

  async claim(key: string, o?: { leaseMs?: number; prevFence?: bigint }): Promise<ClaimResult> {
    const leaseMs = Math.min(o?.leaseMs ?? LEASE_DEFAULT_MS, LEASE_MAX_MS);
    const lp = this.lockPath(key, o?.prevFence);
    let fd: number;
    try { fd = fs.openSync(lp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const w = JSON.parse(fs.readFileSync(lp, "utf8") || "{}") as { from?: string; fence?: number };
      return { won: w.from === this.slug, authority: "local", winner: w.from, fence: w.fence !== undefined ? BigInt(w.fence) : undefined };
    }
    const lines = await this.readLedger();
    const st = ledgerState(lines, "ts", this.mutant).get(key);
    const prev = o?.prevFence !== undefined ? Number(o.prevFence) : null;
    const rival = lines.find((l) => l.id === key && l.event === "claimed" && (l.prev_fence ?? null) === prev && l.from !== this.slug);
    if (rival) {   // another machine's claim already synced in: eventual order decides, it was first here
      fs.writeSync(fd, JSON.stringify({ from: rival.from, fence: rival.fence })); fs.closeSync(fd);
      return { won: false, authority: "eventual", winner: rival.from, fence: typeof rival.fence === "number" ? BigInt(rival.fence) : undefined };
    }
    const fence = Math.max(0, ...lines.map((l) => (typeof l.fence === "number" ? l.fence : 0)), prev ?? 0) + 1;
    fs.writeSync(fd, JSON.stringify({ from: this.slug, fence })); fs.closeSync(fd);
    const ts = new Date(this.now()).toISOString();
    await this.appendLedger({ id: key, event: "claim", from: this.slug, lease_ms: leaseMs, prev_fence: prev, hop: st?.hop ?? 0, ts });
    await this.appendLedger({ id: key, event: "claimed", from: this.slug, lease_ms: leaseMs, fence, prev_fence: prev, ts });
    return { won: true, authority: "local", fence: BigInt(fence) };
  }

  async renewClaim(key: string, fence: bigint): Promise<{ ok: boolean }> {
    const st = ledgerState(await this.readLedger(), "ts", this.mutant).get(key);
    if (!st?.holder || BigInt(st.holder.fence) !== fence || st.holder.from !== this.slug || (!this.mutant.noFence && st.ended.has(Number(fence)))) return { ok: false };
    await this.appendLedger({ id: key, event: "renew", from: this.slug, fence: Number(fence), ts: new Date(this.now()).toISOString() });
    return { ok: true };
  }

  async releaseClaim(key: string, fence: bigint, outcome: "done" | "release"): Promise<void> {
    await this.appendLedger({ id: key, event: outcome, from: this.slug, fence: Number(fence), ts: new Date(this.now()).toISOString() });
  }

  async close(): Promise<void> { for (const c of this.closers) c(); this.closers.clear(); }

  // ---------- local state: base cache, history, write log ----------
  private async cachePut(b: Uint8Array) {
    const f = path.join(this.state, "base", sha256(b).toString("hex"));
    if (!fs.existsSync(f)) {
      await fsp.writeFile(f, b, { mode: 0o600 });
      await this.cachePrune();
    } else { const t = new Date(); await fsp.utimes(f, t, t).catch(() => undefined); }
  }
  private async cachePrune() {
    const dir = path.join(this.state, "base");
    const names = await fsp.readdir(dir);
    const st = await Promise.all(names.map(async (n) => ({ n, s: await fsp.stat(path.join(dir, n)) })));
    let total = st.reduce((a, x) => a + x.s.size, 0);
    if (total <= BASE_CACHE_MAX) return;
    for (const x of st.sort((a, b) => a.s.mtimeMs - b.s.mtimeMs)) { if (total <= BASE_CACHE_MAX) break; await fsp.rm(path.join(dir, x.n)); total -= x.s.size; }
  }
  private async cached(v: Version): Promise<Uint8Array | null> {
    const f = path.join(this.state, "base", versionHex(v));
    try { return new Uint8Array(await fsp.readFile(f)); } catch { return null; }
  }
  private historyDir(rel: string) { return path.join(this.state, "history", sha256(rel).toString("hex").slice(0, 32)); }
  private async historyPut(rel: string, b: Uint8Array) {
    const dir = this.historyDir(rel);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const name = `${String(this.now()).padStart(15, "0")}.${sha256(b).toString("hex").slice(0, 8)}`;
    await fsp.writeFile(path.join(dir, name), b, { mode: 0o600 });
    await this.cachePut(b);
    const names = (await fsp.readdir(dir)).sort();
    const cutoff = this.now() - HISTORY_DAYS * 86400_000;
    for (let i = 0; i < names.length; i++) if (i < names.length - HISTORY_KEEP || Number(names[i].split(".")[0]) < cutoff) await fsp.rm(path.join(dir, names[i]));
  }
  private async fromHistory(p: Path, v: Version): Promise<Uint8Array | null> {
    const dir = this.historyDir(this.jail.rel(p));
    const want = versionHex(v).slice(0, 8);
    for (const n of await fsp.readdir(dir).catch(() => [] as string[])) if (n.endsWith("." + want)) {
      const b = new Uint8Array(await fsp.readFile(path.join(dir, n)));
      if (nativeVersion(b) === v) return b;
    }
    return null;
  }
  private get writeLog() { return path.join(this.state, "writes.log"); }
  private logWrite(rel: string, h: string, op: string) {
    const line: WriteLogLine = { t: this.now(), slug: this.slug, path: rel, h, op };
    fs.appendFileSync(this.writeLog, JSON.stringify(line) + "\n", { mode: 0o600 });
  }
  /** Last local write-log line for (path, hash): the agent on this machine that produced these bytes. */
  findWrite(rel: string, h: string): WriteLogLine | undefined {
    let txt: string;
    try { txt = fs.readFileSync(this.writeLog, "utf8"); } catch { return undefined; }
    const lines = txt.split("\n");
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 5000; i--) {
      if (!lines[i]) continue;
      try { const l = JSON.parse(lines[i]) as WriteLogLine; if (l.path === rel && l.h === h) return l; } catch { /* torn tail */ }
    }
    return undefined;
  }
  /** Agents on this machine that wrote `rel` within `windowMs` (writers-per-doc limit without presence). */
  recentWriters(rel: string, windowMs: number): string[] {
    let txt: string;
    try { txt = fs.readFileSync(this.writeLog, "utf8"); } catch { return []; }
    const t = this.now(), out = new Set<string>();
    const lines = txt.split("\n");
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 5000; i--) {
      if (!lines[i]) continue;
      try { const l = JSON.parse(lines[i]) as WriteLogLine; if (t - l.t > windowMs) break; if (l.path === rel) out.add(l.slug); } catch { /* torn tail */ }
    }
    return [...out];
  }
  private authorOf(rel: string, h: string): Author | undefined {
    const l = this.findWrite(rel, h);
    return l ? { name: l.slug, agent: true, slug: l.slug, verified: false } : undefined;
  }
}

export function conflictName(rel: string, device: string, d: Date): string {
  const stamp = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}${String(d.getUTCHours()).padStart(2, "0")}${String(d.getUTCMinutes()).padStart(2, "0")}`;
  const m = /^(.*?)(\.[^./]+)?$/.exec(rel)!;
  return `${m[1]} (conflict ${device} ${stamp})${m[2] ?? ""}`;
}
export function globRe(g: string): RegExp {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") { if (g[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i++; } }
    else if (c === "*") re += "[^/]*"; else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
