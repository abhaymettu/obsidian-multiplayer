// SyncBackend seam (UNIFIED-SPEC 1.2). Layer 2 (CLI, MCP server, mount daemon) talks to a share only through
// this interface; ObreSyncBackend (1.3) and NativeVaultBackend (1.4) implement it.

export type Path = string;                 // POSIX, relative to share root, validated by validateRelPath (6.1)
export type Version = string;              // "f1.<b64url(canon_fr)>" (Obre) | "n1.<b64url(sha256)>" (Native)
export type Cut = { kind: "seq"; seq: bigint; chain16: string } | { kind: "local"; mtimeNs: bigint; hash: string };
export type Authority = "sequenced" | "local" | "eventual";
export type Mode = "editor" | "propose" | "read";
export type AgentState = "live" | "paused";

export interface BackendCaps {
  liveMerge: boolean;        // concurrent writers merge per character / cell / record
  sequencedClaims: boolean;  // a total order decides claim races
  presence: boolean;         // live carets and focus guard
  revocation: boolean;       // a key can be cut off remotely
  attribution: boolean;      // per-range author is verifiable
  history: boolean;          // restore to any prior version
}

/** Who made a change. `agent` is undefined when the backend cannot tell (Native remote edit: origin "unknown"). */
export interface Author { name: string; agent?: boolean; capPrefix?: string; slug?: string; verified: boolean }

export interface Entry { path: Path; type: "file" | "folder" | "symlink"; size: number; version?: Version; modifiedBy?: Author; mtimeNs?: bigint }

export type SectionOp = "replace" | "append" | "prepend" | "delete";
export type Edit =
  | { full: Uint8Array | string }
  | { replace: Array<{ old: string; new: string; all?: boolean }> }
  | { section: { heading: string; op: SectionOp; body?: string } }
  | { appendRecords: string[] }
  | { csvUpsert: { key: string; row: Record<string, string> | string[] } };

export interface WriteOpts { ifUnchanged?: boolean; createOnly?: boolean; onHumanFocus?: "error" | "propose" }
export interface WriteResult { status: "applied" | "proposed"; version: Version; pid?: string; conflictPath?: Path }

export type Origin = "self" | "human" | "agent" | "unknown";
export type BackendEvent =
  | { type: "file"; cursor: string; path: Path; op: "create" | "modify" | "delete" | "rename"; oldPath?: Path; version?: Version; origin: Origin; by?: Author; agentSlug?: string }
  | { type: "steer"; cursor: string; path: Path; field?: string; value?: string; line?: number; checked?: boolean; text?: string; target?: string; author?: string; verified: boolean }
  | { type: "handoff"; cursor: string; line: HandoffLine; origin: Origin }
  | { type: "presence"; cursor: string; peers: PresencePeer[] }
  | { type: "policy"; cursor: string; mode: Mode; state: AgentState };

export interface PresencePeer { name: string; agent: boolean; path?: string; state?: string; shape?: number; anchor?: number; head?: number; at?: number }

export interface HandoffLine {
  id: string; event: "offer" | "claim" | "claimed" | "renew" | "done" | "release";
  from: string; to?: string; lease_ms?: number; fence?: number | null; prev_fence?: number | null; hop?: number;
  paths?: Path[]; version?: Record<Path, Version>; cut?: string; note?: string; ts: string;
  seq?: number;              // ledger position assigned by the backend when reading (line index or server_seq)
}

export interface Identity { name: string; agent: true; role?: "read" | "comment" | "write" | "admin"; capPrefix?: string; sponsor?: string; roomPrefix?: string; safetyWords?: string; mode: Mode; expiresAt?: bigint }
export interface Policy { mode: Mode; state: AgentState; protected: string[]; slug: string; settings?: { focusGuard?: boolean; allowCsvFormulas?: boolean; maxAgentWritersPerDoc?: number } }
export interface ClaimResult { won: boolean; authority: Authority; winner?: string; fence?: bigint }

export interface SyncBackend {
  readonly kind: "obre" | "native";
  readonly caps: BackendCaps;
  /** true for an Obre note share: it has no .agents/ folder, so no handoffs, proposals or ledger (spec 1.5) */
  noteShare?(): boolean;
  identity(): Promise<Identity>;
  policy(): Promise<Policy>;
  list(dir: Path, o?: { recursive?: boolean; glob?: string }): Promise<Entry[]>;
  read(p: Path, o?: { at?: Version }): Promise<{ bytes: Uint8Array; version: Version }>;
  write(p: Path, change: { base?: Version; edit: Edit }, o?: WriteOpts): Promise<WriteResult>;
  propose(p: Path, change: { base: Version; edit: Edit }): Promise<{ status: "proposed"; pid: string; version: Version }>;
  move(from: Path, to: Path): Promise<{ version: Version }>;
  trash(p: Path): Promise<{ restorableDays: number }>;
  restore(p: Path, to: Version): Promise<{ version: Version }>;
  history(p: Path): Promise<{ version: Version; by?: Author; at: bigint }[]>;
  watch(since?: string): AsyncIterable<BackendEvent>;   // file | steer | handoff | presence | policy
  awaitDurable(paths: Path[]): Promise<Cut>;             // every op on paths + index acknowledged
  blockedBy?(paths: Path[]): Promise<string[]>;           // entries not imported here that may sit in paths (C46)
  claim(key: string, o?: { leaseMs?: number; prevFence?: bigint }): Promise<ClaimResult>;
  renewClaim(key: string, fence: bigint): Promise<{ ok: boolean }>;          // false = LEASE_LOST
  releaseClaim(key: string, fence: bigint, outcome: "done" | "release"): Promise<void>;
  presence?(p: Path, range?: { anchor: number; head: number }): Promise<void>;
  peers?(): PresencePeer[];                              // current presence snapshot (caps.presence)
  close(): Promise<void>;
}
