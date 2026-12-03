// Agent import rules (UNIFIED-SPEC 2.4 to 2.6): policy doc, protected paths, effects of an entry, AR1, AR2, AR4.
// Every rule is a pure function of the accepted state before the entry and the scratch fork after it, so a late
// joiner, a checkpoint attester and a live peer reach the same verdict.
import type { LoroDoc } from "loro-crdt";
import { hex } from "../util/bytes.js";
import { CONFIG_DIR } from "./ignore.js";

/** Policy doc id `00 x15 || 01` (2.6): pinned, never projected, never evicted. */
export const POLICY_DOC_ID = (() => { const b = new Uint8Array(16); b[15] = 1; return b; })();

export type Mode = "editor" | "propose" | "read";
export type State = "live" | "paused" | "removed";
export interface AgentRec {
  cert?: Uint8Array; sponsor_cap?: string; name?: string; slug?: string; created_at?: number; expires_at?: number;
  sponsor?: { mode?: Mode; state?: State }; owner?: { mode_max?: Mode; state?: "live" | "paused" };
}
export interface Policy {
  agents: Record<string, AgentRec>;
  all_agents?: "live" | "paused"; protected_extra?: string[];
  settings?: { focus_guard?: boolean; media_shield?: string; allow_csv_formulas?: boolean; max_agent_writers_per_doc?: number };
}
/** Policy JSON of a policy LoroDoc: root map `agents` (cap hex -> record) and root map `conf` (the ADMIN-only keys). */
export function policyOf(doc: LoroDoc): Policy {
  return { agents: doc.getMap("agents").toJSON() as Record<string, AgentRec>, ...(doc.getMap("conf").toJSON() as Omit<Policy, "agents">) };
}

const RANK: Record<Mode, number> = { read: 0, propose: 1, editor: 2 };
const isMode = (m: unknown): m is Mode => m === "read" || m === "propose" || m === "editor";
/** Effective setting of agent X (2.6): most restrictive layer wins. `null` = not registered. */
export function effective(p: Policy, capHex: string, mut?: { sponsorOverridesOwner?: boolean }): { mode: Mode; state: State; rec: AgentRec } | null {
  const a = p.agents[capHex]; if (!a || !(a.cert instanceof Uint8Array)) return null;
  const sm: Mode = isMode(a.sponsor?.mode) ? a.sponsor.mode : "editor";
  const om: Mode = isMode(a.owner?.mode_max) ? a.owner.mode_max : "editor";
  const mode = mut?.sponsorOverridesOwner ? sm : (RANK[sm] <= RANK[om] ? sm : om);
  const state: State = a.sponsor?.state === "removed" ? "removed"
    : mut?.sponsorOverridesOwner ? (a.sponsor?.state === "paused" ? "paused" : "live")
    : (a.sponsor?.state === "paused" || a.owner?.state === "paused" || p.all_agents === "paused") ? "paused" : "live";
  return { mode, state, rec: a };
}

/** Flattened leaves of a JSON value: "a.b.c" -> canonical string of the leaf. */
export function flatten(v: unknown, pre = "", out = new Map<string, string>()): Map<string, string> {
  if (v instanceof Uint8Array) out.set(pre, "b:" + hex(v));
  else if (v && typeof v === "object" && !Array.isArray(v)) { for (const [k, x] of Object.entries(v)) flatten(x, pre ? `${pre}.${k}` : k, out); }
  else out.set(pre, JSON.stringify(v));
  return out;
}
export function changedKeys(before: unknown, after: unknown): string[] {
  const a = flatten(before), b = flatten(after); const out: string[] = [];
  for (const [k, v] of a) if (b.get(k) !== v) out.push(k);
  for (const k of b.keys()) if (!a.has(k)) out.push(k);
  return out;
}

export const SLUG_RE = /^[a-z0-9-]{1,32}$/;
/** fields of agents[X] a non-ADMIN member may write for an agent it issued (AR1) */
const MEMBER_KEYS = new Set(["cert", "sponsor_cap", "name", "slug", "created_at", "expires_at"]);
const FROZEN = new Set(["cert", "sponsor_cap", "slug", "created_at", "expires_at"]);

export interface Author { capId: Uint8Array; role: number; agent: boolean; pub: Uint8Array; leaf: Uint8Array }
/**
 * AR1 (2.4, 2.6) on the policy doc. `verifySponsored(cert, author)` checks the chain [cert, author's leaf] under 2.1 and
 * returns the decoded leaf, or throws. Returns null (accept) or the reason.
 */
export function judgeAR1(before: Policy, after: Policy, au: Author, verifySponsored: (cert: Uint8Array) => { capId: Uint8Array; issuerPub: Uint8Array; expiresAt: bigint }): string | null {
  if (au.agent) return "agents never write the policy doc";
  const keys = changedKeys(before, after);
  // creation rules hold for every author, ADMIN included; an empty agents[X] map changes no leaf but is still a creation
  for (const [x, a] of Object.entries(after.agents)) {
    if (before.agents[x]) continue;
    if (!(a.cert instanceof Uint8Array)) return `agents[${x}] created without a cert`;
    let leaf: { capId: Uint8Array; issuerPub: Uint8Array; expiresAt: bigint };
    try { leaf = verifySponsored(a.cert); } catch (e) { return `agents[${x}] cert: ${(e as Error).message}`; }
    if (hex(leaf.capId) !== x) return `agents[${x}] cert names another cap`;
    if (a.expires_at !== Number(leaf.expiresAt)) return `agents[${x}] expires_at differs from the cert`;
    if (typeof a.slug !== "string" || !SLUG_RE.test(a.slug)) return `agents[${x}] slug invalid`;
    if (Object.entries(after.agents).some(([y, b]) => y !== x && b.slug === a.slug)) return `agents[${x}] slug already registered`;
  }
  if (!keys.length) return null;
  if (au.role === 4) return null;
  for (const k of keys) {
    const m = /^agents\.([0-9a-f]+)\.(.+)$/.exec(k);
    if (!m) return `member wrote ${k}`;
    const [, x, field] = m as unknown as [string, string, string];
    const top = field.split(".")[0];
    if (!(MEMBER_KEYS.has(top) || top === "sponsor")) return `member wrote agents[${x}].${field}`;
    const b = before.agents[x], a = after.agents[x];
    if (!a) return `member deleted agents[${x}]`;
    if (!(a.cert instanceof Uint8Array)) return `agents[${x}] has no cert`;
    let leaf: { capId: Uint8Array; issuerPub: Uint8Array };
    try { leaf = verifySponsored(a.cert); } catch (e) { return `agents[${x}] not issued by the author: ${(e as Error).message}`; }
    if (hex(leaf.issuerPub) !== hex(au.pub) || a.sponsor_cap !== hex(au.capId)) return `agents[${x}] not issued by the author`;
    if (b) {
      if (FROZEN.has(top)) return `member changed agents[${x}].${top} after creation`;
      if (b.sponsor?.state === "removed" && a.sponsor?.state !== "removed") return `agents[${x}] stays removed`;
    }
  }
  return null;
}

// ---------- protected paths (2.5.2) ----------
/** canonical form for matching: NFC then simple case fold */
export const canon = (p: string) => p.normalize("NFC").toLowerCase();
const PROT_BASE = new Set(["agents.md", "claude.md", "gemini.md", "skill.md", ".cursorrules", ".windsurfrules", "copilot-instructions.md", ".mcp.json"]);
const PROT_DIR = new Set([CONFIG_DIR, ".github", ".claude", ".codex", ".cursor", ".vscode"]);
/** true when the canonical path is on the contract list (2.5.2), before agent exceptions */
export function isProtected(path: string): boolean {
  const parts = canon(path).split("/");
  if (PROT_BASE.has(parts[parts.length - 1])) return true;
  if (parts[0] === ".agents") return true;
  return parts.some((s) => PROT_DIR.has(s));
}

export type EffKind = "create" | "delete" | "move" | "data" | "body";
export interface Effect { kind: EffKind; path: string; node: "file" | "folder"; appendOnly?: boolean; role: "old" | "new" | "at"; /** the path as written, before case fold (AINV-01) */ raw?: string }
/** Index effects that touch no path but are refused for agents (index.meta, index.roster, existing blobs keys, doc_id reuse) */
export interface IndexEffects { effects: Effect[]; refused: string | null }

type JNode = { id: string; meta: Record<string, unknown>; children?: JNode[] };
interface NodeInfo { path: string; raw: string; data: string; kind: string; docId?: string; trashed: boolean }
/** every tree node: canonical path (trashed nodes at their `trashed_from`), data fingerprint */
export function treeNodes(doc: LoroDoc): Map<string, NodeInfo> {
  const out = new Map<string, NodeInfo>();
  const walk = (ns: JNode[], pre: string, trashed: boolean) => {
    for (const n of ns) {
      const kind = String(n.meta.kind ?? "");
      if (kind === "trash") { walk(n.children ?? [], "", true); continue; }
      const name = String(n.meta.name ?? "");
      const from = n.meta.trashed_from;
      const path = trashed && pre === "" && typeof from === "string" ? from : pre ? `${pre}/${name}` : name;
      const data = JSON.stringify(Object.entries(n.meta).filter(([k]) => k !== "moved_to" && k !== "trashed_from" && k !== "trashed_moved").sort(([a], [b]) => (a < b ? -1 : 1)));
      out.set(n.id, { path: canon(path), raw: path, data, kind, docId: typeof n.meta.doc_id === "string" ? n.meta.doc_id : undefined, trashed });
      walk(n.children ?? [], path, trashed);
    }
  };
  walk(doc.getTree("tree").toJSON() as JNode[], "", false);
  return out;
}

/** Effects of an index entry: before = accepted index, after = scratch fork with the entry. */
export function indexEffects(before: LoroDoc, after: LoroDoc): IndexEffects {
  const b = treeNodes(before), a = treeNodes(after);
  const effects: Effect[] = [];
  const node = (k: string): "file" | "folder" => (k === "file" ? "file" : "folder");
  const refs = new Set<string>(); for (const n of b.values()) if (n.docId) refs.add(n.docId);
  let refused: string | null = null;
  for (const [id, n] of a) {
    const o = b.get(id);
    if (!o) {
      effects.push({ kind: n.trashed ? "delete" : "create", path: n.path, node: node(n.kind), role: "new", raw: n.raw });
      if (n.docId && refs.has(n.docId)) refused = "a node reuses a doc_id already referenced";
      continue;
    }
    if (n.trashed && !o.trashed) { effects.push({ kind: "delete", path: o.path, node: node(o.kind), role: "old" }); continue; }
    if (o.path !== n.path) { effects.push({ kind: "move", path: o.path, node: node(o.kind), role: "old" }, { kind: "move", path: n.path, node: node(n.kind), role: "new", raw: n.raw }); }
    if (o.data !== n.data) {
      effects.push({ kind: "data", path: o.path, node: node(o.kind), role: "old" }, { kind: "data", path: n.path, node: node(n.kind), role: "new", raw: n.raw });
      if (n.docId && n.docId !== o.docId && refs.has(n.docId)) refused = "a node is pointed at a doc_id already referenced";
      // a data change touches every descendant's paths too
      for (const m of a.values()) if (m.path.startsWith(n.path + "/")) effects.push({ kind: "data", path: m.path, node: node(m.kind), role: "at" });
      for (const m of b.values()) if (m.path.startsWith(o.path + "/")) effects.push({ kind: "data", path: m.path, node: node(m.kind), role: "at" });
    }
  }
  for (const [id, o] of b) if (!a.has(id)) effects.push({ kind: "delete", path: o.path, node: node(o.kind), role: "old" });
  const j = (d: LoroDoc, n: string) => JSON.stringify([...flatten(d.getMap(n).toJSON()).entries()].sort(([x], [y]) => (x < y ? -1 : 1)));
  if (j(before, "meta") !== j(after, "meta")) refused = "index.meta changed";
  if (j(before, "roster") !== j(after, "roster")) refused = "index.roster changed";
  { const bb = flatten(before.getMap("blobs").toJSON()), ab = flatten(after.getMap("blobs").toJSON()); for (const [k, v] of bb) if (ab.get(k) !== v) { refused = "an existing index.blobs key changed"; break; } }
  return { effects, refused };
}

/** Paths of every node referencing a file doc (live path, or `trashed_from` for a trashed one). */
export function pathsOfDoc(index: LoroDoc, docIdB64u: string): string[] {
  const out: string[] = [];
  for (const n of treeNodes(index).values()) if (n.docId === docIdB64u) out.push(n.path);
  return out;
}

export const HANDOFFS_PATH = ".agents/handoffs.jsonl";
const HANDOFFS = HANDOFFS_PATH;
const AGENT_FOLDERS = (slug: string) => new Set([".agents", ".agents/proposals", `.agents/proposals/${canon(slug)}`]);
/** own proposals subtree (C32): the subtree is an exception to `.agents/**`, never to instruction-file names or
 *  agent-config folders, so `.agents/proposals/<slug>/AGENTS.md` stays protected and `AGENTS.md.proposed` does not */
const inOwn = (p: string, slug: string) => {
  const own = `.agents/proposals/${canon(slug)}/`;
  return p.startsWith(own) && !isProtected(p.slice(own.length));
};
/** an agent exception (2.5.2): own proposals subtree, creating the agent folders, appending to the handoffs file */
function excepted(e: Effect, slug: string | undefined): boolean {
  if (slug === undefined) return false;
  if (inOwn(e.path, slug)) return true;
  if (e.kind === "create" && e.role === "new" && e.node === "folder" && AGENT_FOLDERS(slug).has(e.path)) return true;
  if (e.path === HANDOFFS && ((e.kind === "create" && e.node === "file") || (e.kind === "body" && e.appendOnly))) return true;
  return false;
}
/** AR2: the first effect on a protected path that no agent exception covers, or null */
export function judgeAR2(effects: Effect[], slug: string | undefined): string | null {
  for (const e of effects) if (isProtected(e.path) && !excepted(e, slug)) return `${e.kind} on protected path ${e.path}`;
  return null;
}
/** AR4 for kind 1 (2.6): mode `propose` allows only own-subtree effects, agent folder creation and handoff appends */
export function judgeAR4(mode: Mode, state: State, effects: Effect[] | null, slug: string, kind: number): string | null {
  if (state !== "live") return `agent is ${state}`;
  if (mode === "read") return "agent mode is read";
  if (kind === 2) return null;
  if (mode === "editor") return null;
  if (!effects) return "propose: effect unknown";
  if (!effects.length) return "propose: an entry with no path effect";
  for (const e of effects) if (!excepted(e, slug)) return `propose: ${e.kind} on ${e.path} outside .agents/proposals/${slug}/`;
  return null;
}

// ---------- AINV-01 (1): path jail ----------
/** core `validateRelPath`: NFC, no `..`, no leading `/`, no NUL, no drive letter, no backslash, no component over 255 B */
export function validateRelPath(p: string, o: { nfc?: boolean } = {}): string | null {
  if (typeof p !== "string" || p === "") return "empty path";
  if (o.nfc !== false && p !== p.normalize("NFC")) return "path not NFC";
  if (p.startsWith("/")) return "leading /";
  if (p.includes("\\")) return "backslash";
  if (p.includes("\u0000")) return "NUL";
  if (/^[A-Za-z]:/.test(p)) return "drive letter";
  for (const s of p.split("/")) {
    if (s === "" ) return "empty component";
    if (s === "." || s === "..") return "dot component";
    if (new TextEncoder().encode(s).length > 255) return "component over 255 bytes";
  }
  return null;
}

/** AINV-01 (1) at every DiskPort call: each path is the share root or root + "/" + a valid relative path. NFC is not
 *  required here (macOS disks hand back NFD names); tree names are NFC-checked at import. */
export function jailDisk<D extends { list(p: string): unknown; read(p: string): unknown; process(p: string, h: Uint8Array | null, n: Uint8Array): unknown; rename(a: string, b: string): unknown; trash(p: string): unknown }>(disk: D, root: () => string): D {
  const ok = (p: string) => {
    const r = root();
    if (p === r || p === r + "/") return;
    const bad = !p.startsWith(r + "/") ? "outside the share root" : validateRelPath(p.slice(r.length + 1), { nfc: false });
    if (bad) throw new Error(`ERR_PATH_TRAVERSAL: refused disk path ${JSON.stringify(p)} (${bad})`);
  };
  return Object.assign(Object.create(disk) as D, {
    list: (p: string) => { ok(p); return disk.list(p); },
    read: (p: string) => { ok(p); return disk.read(p); },
    process: (p: string, h: Uint8Array | null, n: Uint8Array) => { ok(p); return disk.process(p, h, n); },
    rename: (a: string, b: string) => { ok(a); ok(b); return disk.rename(a, b); },
    trash: (p: string) => { ok(p); return disk.trash(p); },
    ...(typeof (disk as { exists?: unknown }).exists === "function" ? { exists: (p: string) => { ok(p); return (disk as unknown as { exists(p: string): Promise<boolean> }).exists(p); } } : {}),
  });
}
/**
 * P0-8 (G2.3): on a volume that treats the NFC and NFD spellings of a name as one file (APFS), the OS may hand back
 * either spelling of the same file, so every path the port reports is put in NFC below the share root before the
 * disk peer sees it: the tree stores NFC names and one note never becomes two docs. Writes go through the NFC path
 * and the volume keeps its own spelling of an existing file. A byte-exact volume (ext4, NTFS) is left as is: there
 * the two spellings are two files.
 */
export function nfcDisk<D extends { list(p: string): Promise<Array<{ path: string; size: number; mtimeNs: bigint }>>; watch(cb: (ev: { kind: "create" | "modify" | "delete" | "rename"; path: string; oldPath?: string }) => void): () => void }>(disk: D, root: () => string): D {
  const nfc = (p: string) => { const r = root(); return p.startsWith(r + "/") ? r + "/" + p.slice(r.length + 1).normalize("NFC") : p; };
  return Object.assign(Object.create(disk) as D, {
    list: async (p: string) => (await disk.list(p)).map((f) => ({ ...f, path: nfc(f.path) })),
    watch: (cb: Parameters<D["watch"]>[0]) => disk.watch((ev) => cb({ ...ev, path: nfc(ev.path), ...(ev.oldPath === undefined ? {} : { oldPath: nfc(ev.oldPath) }) })),
  });
}
export { CONFIG_DIR, DEFAULT_IGNORES, ignoredByDefault } from "./ignore.js";
