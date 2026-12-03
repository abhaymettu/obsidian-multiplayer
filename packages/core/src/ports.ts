import type { SyncScope } from "./sync-scope.js";
// Public API of @obsidian-mp/core, SPEC section 4.1 verbatim.
// BUILD-3 codes against exactly these types; any change is a contract bump through the driver.

export type DocId = Uint8Array;            // 16 bytes; index doc = 16 zero bytes
export type Frontiers = Array<{ peer: bigint; counter: number }>;
export type Role = 1 | 2 | 3 | 4;          // READ COMMENT WRITE ADMIN
export type Invite = string;               // "i1.<b64u>" member invite (5.3) or a full share-link URL with "#v1." fragment (5.13)
export type TextDelta = { from: number; to: number; insert: string };   // CM6 ChangeSpec in UTF-16 offsets of the pre-change doc
export type Splice = { pos: number; del: number; insert: string };      // agent edit, UTF-16 offsets against `base`
export interface HttpReq { method: "GET" | "PUT" | "POST"; url: string; headers: Record<string, string>; body?: Uint8Array }
export interface HttpRes { status: number; headers: Record<string, string>; body: Uint8Array }
export interface Socket {                  // one WebSocket, binary frames only
  send(frame: Uint8Array): void; close(code?: number): void;
  onMessage(cb: (frame: Uint8Array) => void): void; onClose(cb: (code: number) => void): void;
  readonly open: boolean;
}
export interface PresenceIn { anchor: number; head: number; following?: string; noCaret?: boolean }   // UTF-16 offsets in the bound doc; noCaret: listed, no caret drawn (flags bit 2)
export type FileSyncState = "CLEAN" | "BEHIND" | "SETTLING" | "HOLD" | "INGEST" | "FLUSH" | "DRAFT" | "DETACHED";   // 6.2
export type Alert = { code: string; roomIdB64u: string; path?: string; capIdB64u?: string; detail: string };   // code from 5.16
export type EngineEvent =
  | { type: "status"; roomIdB64u: string; state: ShareHandle["state"]; epoch: number; headSeq: number }
  | { type: "presence"; roomIdB64u: string; peers: Array<{ capIdB64u: string; name: string; initials: string; colorIdx: number; shape: number; agent: boolean; path?: string; anchor?: number; head?: number }> }
  | { type: "alert"; alert: Alert }
  | { type: "policy"; roomIdB64u: string; policy: PolicyView }
  | { type: "op"; op: OpEvent };
// ---------- agent drive additions (UNIFIED-SPEC 2.6, 2.7, 3.7, O 6 D10); additive, 4.1 calls unchanged ----------
export type AgentMode = "editor" | "propose" | "read";
export type AgentState = "live" | "paused" | "removed";
export interface AgentKey { key: string; capIdB64u: string; expiresAt: bigint; slug: string; role: 1 | 3 }
export interface PolicyAgent {
  capIdB64u: string; name: string; slug: string; sponsorCapB64u: string; createdAt: number; expiresAt: number;
  sponsor: { mode: AgentMode; state: AgentState }; owner?: { mode_max: AgentMode; state: "live" | "paused" };
  effective: { mode: AgentMode; state: AgentState };
}
export interface PolicyView { agents: PolicyAgent[]; all_agents: "live" | "paused"; protected_extra: string[]; settings: Record<string, unknown> }
export interface PolicyChange {
  agent?: string;                                         // capIdB64u of the agent the sponsor/owner layers apply to
  sponsor?: { mode?: AgentMode; state?: AgentState };      // sponsor or ADMIN
  owner?: { mode_max?: AgentMode; state?: "live" | "paused" };   // ADMIN only
  all_agents?: "live" | "paused"; protected_extra?: string[]; settings?: Record<string, unknown>;   // ADMIN only
}
/** one accepted remote entry (attributed op stream, AINV-10) */
export interface OpEvent { roomIdB64u: string; docIdB64u: string; path?: string; capIdB64u?: string; seq: number; /** relay sequencing time, ms (U1) */ tsMs?: number; agent: boolean; kind: 1 | 2; spans: Array<{ peer: string; from: number; to: number }> }
export interface ProposalInfo { pidHex: string; base: Frontiers; fromCapB64u?: string;
  /** the file as accepting the proposal would leave it (its base plus the proposal, projected as read() does) */
  text?: string }
/** one sequenced entry that changed a file (attribution ledger, AINV-10); `version` is the file right after it */
export interface VersionInfo { seq: number; capIdB64u: string; agent: boolean; name?: string; version: Frontiers }
/** a run of characters [from, to) of read() text written by one peer; prefix characters (BOM, frontmatter) have peer "" */
export interface AuthorRun { from: number; to: number; peer: string; capIdB64u?: string; agent?: boolean }
/** the chain point (server seq, chain hash) that covers a device's acknowledged changes */
export interface DurablePoint { seq: number; chainHashHex: string }
/** an entry this device could not import (undecryptable, undecodable, or refused by Loro) */
export interface QuarantineInfo { opHashHex: string; seq?: number; docIdB64u?: string; path?: string }
export interface RollbackResult { capIdB64u: string; fromSeq: number; toSeq: number; revoked: boolean; docs: number; restoredRuns: number; removedRuns: number; untrashed: number; limits: string[];
  /** S-deleted runs with no restore position and projection hunks no longer as S left them (not rolled back) */
  orphans?: Array<{ docIdB64u: string } & ({ peer: string; counter: number; len: number } | { hunk: string })>;
  /** other peers' changes that depend on S: they stay */
  tainted?: Array<{ docIdB64u: string; peer: string; counter: number }>;
  /** another device holds the single-flight claim for this rollback (5.3): nothing was done here */
  claimedBy?: string }

export interface DiskPort {                // Obsidian Vault, Node fs, or none (guest)
  list(prefix: string): Promise<Array<{ path: string; size: number; mtimeNs: bigint }>>;
  read(path: string): Promise<Uint8Array | null>;
  /** compare-and-swap write: write only if current bytes hash to expectH128 (null = must not exist) */
  process(path: string, expectH128: Uint8Array | null, next: Uint8Array): Promise<"written" | "moved">;
  rename(from: string, to: string): Promise<void>;   // Vault.rename, never FileManager.renameFile
  trash(path: string): Promise<void>;                 // Obsidian .trash
  watch(cb: (ev: { kind: "create" | "modify" | "delete" | "rename"; path: string; oldPath?: string }) => void): () => void;
  caseInsensitive: boolean; illegalChars: RegExp;
  /** P0-8: the volume treats the NFC and NFD spellings of a name as one file (APFS). Unset: same as caseInsensitive.
   *  The plugin sets both from a boot probe of the vault volume (NTFS folds case but keeps both spellings apart). */
  normInsensitive?: boolean;
  /** P0-4 (design-gate C23): a file or folder exists at `path`. Cold start trips DETACHED only when the share root
   *  itself is missing; a root still there with every file gone is a mass delete, held for Share delete | Undo.
   *  Unset: a root with nothing listed under it counts as missing (the pre-P0-4 reading). */
  exists?(path: string): Promise<boolean>;
}
export interface EditorPort {              // one per bound CM6 view
  docId: DocId; applyRemote(changes: TextDelta[], scrollAnchor: boolean): void; text(): string;
}
export interface TransportPort { open(url: string): Promise<Socket>; http(req: HttpReq): Promise<HttpRes> }
export interface KeyPort {                 // SecretStorage / localStorage-isolated; NEVER data.json
  get(name: string): Promise<Uint8Array | null>; set(name: string, v: Uint8Array): Promise<void>;
}
export interface StorePort {               // IndexedDB (plugin, guest) or memory (tests)
  get(store: string, key: string): Promise<Uint8Array | null>;
  put(store: string, key: string, v: Uint8Array): Promise<void>;
  del(store: string, key: string): Promise<void>;
  reopen(): Promise<void>;                 // called after InvalidStateError (FM-13)
}
export interface ClockPort { now(): number; setTimeout(f: () => void, ms: number): unknown; clearTimeout(h: unknown): void }
export interface RandomPort { fill(b: Uint8Array): void }   // crypto.getRandomValues; tests inject zero RNG

export interface EngineOptions {
  disk?: DiskPort; transport: TransportPort; keys: KeyPort; store: StorePort; clock: ClockPort; random: RandomPort;
  platform: "desktop" | "mobile" | "web" | "node"; relayUrl: string; deviceName: string;
  agent?: string;                          // agent peer name: presence flags bit0 agent
  initials?: string;                       // explicit initials, else derived from deviceName (B24)
  /** P0-5: what Obsidian Sync syncs (plugin, from Sync's settings); shares it covers run in dual-channel mode */
  syncScope?: SyncScope | null;
}
export interface Engine {
  createShare(rootPath: string, kind: "note" | "folder"): Promise<ShareHandle>;
  /** member invite or link fragment. `claimNonce` (16 bytes): the nonce a single-use link is claimed with; a caller
   *  that keeps it (Web Guest sessionStorage) mounts again with it for 10 min after a join that failed past the claim */
  mountShare(invite: Invite, rootPath: string, o?: { claimNonce?: Uint8Array }): Promise<ShareHandle>;
  shares(): ShareHandle[]; suspend(o?: { drainMs?: number }): Promise<void>; resume(): Promise<void>; dispose(): Promise<void>;
  /** P0-5: Sync's settings changed (turned on or off, a folder excluded): every share re-applies dual-channel mode */
  setSyncScope?(s: SyncScope | null): Promise<void>;
  /** Web Guest "Your name" after joining: presence carries the new name; single-use links forbid a remount */
  setName?(name: string, initials?: string): void;
  /** Web Guest hidden, pagehide or beforeunload: every share sends a presence leave (ttl 0) at once, past the rate
   *  bucket; the socket stays; resume() announces the caret again */
  leave?(): void;
  on(ev: "status" | "presence" | "alert" | "policy" | "op", cb: (x: EngineEvent) => void): () => void;
}
export interface ShareHandle {
  roomIdB64u: string; role: Role; state: "live" | "catching-up" | "offline" | "detached";
  makeLink(role: 1 | 3, origin?: string): Promise<string>;  // returns <origin, default SHARE_ORIGIN>/r/<room>#v1.<...>
  invite(memberKxPub: Uint8Array, memberSignPub: Uint8Array, role: Role): Promise<Invite>;
  revoke(capId: Uint8Array): Promise<void>;                         // EPOCH_ROTATE
  bind(path: string, editor: EditorPort): Promise<BoundDoc>;        // CM6 attach
  agentEdit(path: string, base: Frontiers, edit: { splices?: Splice[]; newText?: string }, mode: "direct" | "propose"): Promise<Frontiers>;
  read(path: string, at?: Frontiers): Promise<{ text: string; version: Frontiers }>;   // `at`: the text at that version
  claim(c: { agent: string; session: string; principal: string; path: string; resultHash: Uint8Array }): void;
  fileState(path: string): FileSyncState;  // CLEAN..DETACHED, for the status bar
  safetyFingerprint(): string;             // 6 words, section 5.8
  safetySeq(): string;                     // the relay seq those words were read at: they change with every op
  files(): string[];                       // sorted relative paths from the index tree; "status" fires when it changes
  rotate(): Promise<void>;                 // EPOCH_ROTATE with n_revoked = 0
  rejoin(): Promise<void>;                 // leave DETACHED (5.6 step 6): drop relay state, keep LoroDocs and outbox
  // agent drive additions
  makeAgentKey(o: { name: string; slug: string; role?: 1 | 3; expiresInS?: number; mode?: AgentMode; origin?: string }): Promise<AgentKey>;   // mint, register, wait OP_ACK; key on `origin` (default SHARE_ORIGIN)
  revokeMany(capIds: Uint8Array[]): Promise<void>;          // one EPOCH_ROTATE (AINV-09)
  policy(): PolicyView;                                     // "policy" fires when it changes
  setPolicy(c: PolicyChange): Promise<void>;                // resolves on OP_ACK
  restore(path: string, to: Frontiers): Promise<Frontiers>; // new ops that bring the text back to `to`
  awaitAck(docIds?: DocId[]): Promise<void>;                // every local change to those docs (all: undefined) is sequenced
  presence(path: string, p?: PresenceIn): Promise<void>;    // presence without a bound editor
  proposals(path: string): ProposalInfo[];
  acceptProposal(path: string, pidHex: string): Promise<Frontiers>;   // 2.7 re-authoring under the acceptor's peer
  rejectProposal(path: string, pidHex: string): Promise<void>;
  // core hardening additions (2026-11-30); optional so existing fakes and wrappers still type-check
  proposalText?(path: string, pidHex: string): string | undefined;   // = proposals(path)[i].text
  listVersions?(path: string): Promise<VersionInfo[]>;               // sequenced entries of a file, oldest first
  ownCertExpiry?(): number;                                          // this device's leaf cert expiry (unix s), 0: none
  renewedCaps?(): string[];                                          // caps (b64u) the ADMIN renewed (claimed Edit links)
  renewedLink?(invite: Invite): Invite;                              // an opened link of this share with this device's current (renewed) chain
  ownCapIdB64u?(): string;                                           // this device's cap id (presence slot settling)
  awaitDurable?(docIds?: DocId[]): Promise<DurablePoint>;            // awaitAck, then the chain point of those changes
  authorship?(path: string, from?: number, to?: number): Promise<AuthorRun[]>;   // who wrote each character (C42)
  quarantined?(): Promise<QuarantineInfo[]>;                         // entries not imported here (C46)
  diverged?(): Promise<Array<{ docIdB64u: string; path?: string }>>; // own acked entries the rules refused (C8)
  setDual?(on: boolean): Promise<void>;                               // P0-5: Obsidian Sync covers this share (plugin, from Sync settings)
  heldDeletes?(): Promise<string[]>;                                 // P0-4: local deletes held unsent (MASS_DELETE_HELD)
  shareDeletes?(): Promise<number>;                                  // send them; returns deletes sent
  undoDeletes?(): Promise<number>;                                   // write them back from the share; returns files restored
  readonly rootPath?: string;                                        // mount path; a note joined into a folder: <folder>/<name> (C5)
  rollbackCap(capId: Uint8Array, o: { fromSeq: number; toSeq?: number; revokeFirst?: boolean }): Promise<RollbackResult>;   // 3.7
}
export interface BoundDoc { local(tr: TextDelta[]): void; undo(): boolean; redo(): boolean; presence(p: PresenceIn): void; unbind(): void }

export { claimLink, createEngine, type EngineInternals } from "./engine.js";
