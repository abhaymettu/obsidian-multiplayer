# Obsidian Multiplayer v0.1: Unified Implementation Spec

Status: locked for Stage 3 (2026-11-29). Sources: `DECISIONS.md` (Abhay, 16:07 PST), papers `01` (internals, prior art), `02` (Loro, Disk-as-a-Peer), `03` (OBRE-1, relay), `04` (FM-01..FM-15, KILL-01..KILL-12). Where this file and a paper disagree, this file wins; every override is an ADR in section 3 with its reason.

Normative words: MUST, MUST NOT, SHOULD. Numbers are constants unless marked "test parameter".

Canonical contract: `contracts/obre1-v1.json` (layouts, labels, constants) and `contracts/obre1-vectors.json` (golden vectors, generator `contracts/gen/gen.mjs`). Section 5 is the prose form of the same contract. If prose and vectors disagree, the vectors win and the prose is fixed.

---

## 0. Scope of v0.1

In: share one note or one folder from Obsidian 1.15+ desktop and mobile; live co-editing between Obsidian peers and a zero-install Web Guest (READ or WRITE link); E2EE OBRE-1 from the first frame; Rust blind relay on `hearth`; coexistence with Obsidian Sync, Git, Linter, CLI and MCP agents through Disk-as-a-Peer; Okabe-Ito presence with name and shape badges; the 12 KILL scenarios as CI gates.

Out of v0.1 (reserved, never half-built): PIN-wrapped links (fragment prefix `p1.` is reserved; a v0.1 guest shows "This link needs a newer app" and stops); COMMENT role UI (role value 2 and frame `0x11` are fully specified and enforced by the relay; the plugin ships no comment UI); history trim epochs (02 D11: no automatic trim; the trim path of 02 1.6 is specified in 4.6 and tested only by KILL-02c); Keyhive/BeeKEM (`epoch_key_source = 2` reserved); whole-vault sharing; outside-vault files; Cloudflare DO deployment (blueprint only, section 11).

---

## 1. Locked decisions (DECISIONS.md, restated as build rules)

1. Engine: Loro 1.19.x WASM, one `LoroDoc` per file plus one index doc per share. Yjs 13.6 is a documented fallback that is built only if a trigger in 4.5 fires.
2. Unit of sharing: a note or a folder ("share" = one relay room). Web Guest is a static app.
3. Relay: single Rust binary (`axum`, `tokio-tungstenite`, SQLite WAL, local blob dir) behind Caddy and the existing `cloudflared` tunnel on `hearth`.
4. Crypto: OBRE-1 with `@noble/*` 2.4.x in TypeScript and RustCrypto/dalek crates in Rust; XChaCha20-Poly1305 + CTX commitment, Ed25519 per-op signatures, epoch rotation, verifiable CAS checkpoints, `#fragment` keys, `epoch_key_source` slot.
5. Invariants: KILL-01..KILL-12 are CI gates; `@obsidian-mp/core` has zero `obsidian` imports; no em dashes in any prose or UI copy; collaborator identity is never colour alone.

---

## 2. Monorepo layout and ownership

Repository: `~/code/obsidian-multiplayer`, git branch `main`, seeded by Stage 2 with `contracts/`, `docs/SPEC.md` (a frozen copy of this file) and a minimal `.gitignore` (`node_modules/`, `dist/`, `target/`, `.design-gate/`, `*.log`) and nothing else. pnpm 10 workspace (hearth has 10.20), TypeScript 5.x strict, Node 26, vitest, Playwright 1.5x, Rust stable (cargo 1.99 at `~/.cargo/bin`).

| Path | Owner | Contents |
|---|---|---|
| `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.gitignore` (extends the seed), `AGENTS.md`, `README.md`, `.github/workflows/ci.yml` | BUILD-1 | workspace root; workspace globs are exactly `packages/*`, `tests/kill-suite`, `tests/kill-suite/e2e`, `tests/kill-suite/agent` (E-A, P0); CI runs all three builders' suites |
| `docs/SPEC.md` | driver (frozen copy) | this file; changes only with a contract bump |
| `docs/design/BUILD-<n>.md` | BUILD-n, one file each | each lane's design statement for `design-gate check --design` |
| `contracts/` | driver (frozen, seeded) | `obre1-v1.json`, `obre1-vectors.json`, `gen/gen.mjs` (vectors), `gen/contract.py` (writes `obre1-v1.json` and checks every fixed layout total and parses the vectors with the layouts), `README.md`. Copied verbatim from `stage2/contracts/`. Any change is a contract bump the driver approves; no builder edits it alone |
| `packages/core/` | BUILD-1 | `@obsidian-mp/core` |
| `tests/kill-suite/package.json`, `tests/kill-suite/README.md` | BUILD-1 | package `@obsidian-mp/kill-suite` (core and harness tests; exports the in-memory relay as script `relay:mem` and module `@obsidian-mp/kill-suite/harness`) |
| `tests/kill-suite/core/` | BUILD-1 | KILL-01..KILL-11 engine halves plus `kill-12-sync-lifecycle.test.ts`, and KA1..KA14, all against `packages/core` with the in-memory relay |
| `tests/kill-suite/harness/` | BUILD-1 | virtual FS, monotonic clock, Obsidian Sync simulator, Byzantine in-memory relay (`ByzRelay`), seeded RNG |
| `relay/` | BUILD-2 | Rust crate `obre1-relay` (binary `obre1-relay`), `relay/tests/` (Rust integration, contract vector replay, KILL-03/06/11 relay halves), `relay/deploy/` (systemd unit, Caddyfile, tunnel yml, `README.md`) |
| `packages/plugin/` | BUILD-3 | Obsidian plugin `obsidian-multiplayer` |
| `packages/web-guest/` | BUILD-3 | static guest app, package `@obsidian-mp/web-guest` |
| `packages/agent-peer/`, `packages/obmp-agent/`, `tests/kill-suite/agent/` | BUILD-4 | agent peer package (CLI `obmp-agent`, MCP server, mount daemon), the `obmp-agent` npm shim, and the agent kill suite (UNIFIED-SPEC-v0.1 sections 4 and 7, packet P4) |
| `tests/kill-suite/e2e/` | BUILD-3 | package `@obsidian-mp/kill-suite-e2e` (scripts `test` = browser and guest suites, `test:obsidian` = live Obsidian suites); Playwright: KILL-11 guest half, KILL-12 UI half, live two-peer E2E against the real relay binary |

Git workflow (zero shared files): each lane works in its own worktree, `git -C ~/code/obsidian-multiplayer worktree add ../obsidian-multiplayer-wt/build-<n> -b build-<n> main`; the main checkout stays on `main` and is only ever merged into. A lane merges its branch into `main` when its acceptance list is green, with merge and lockfile in one lock: `flock ~/code/obsidian-multiplayer/.git/obmp-merge.lock sh -c 'git -C ~/code/obsidian-multiplayer merge --no-ff build-<n> && cd ~/code/obsidian-multiplayer && pnpm install --lockfile-only && git add pnpm-lock.yaml && git commit -m "lockfile after build-<n>"'` (the commit step is skipped when the lockfile is unchanged: use `git diff --cached --quiet || git commit ...`). `pnpm-lock.yaml` is the one generated shared file: build branches never commit it. `.design-gate/`, `node_modules/`, `dist/`, `target/` are git-ignored (BUILD-1's `.gitignore`; the seed `.gitignore` already covers them; a lane that needs another local ignore writes it to `"$(git rev-parse --git-common-dir)/info/exclude"`, never to a tracked file it does not own). Outside the repo: the guest build is published to `~/.local/share/obmp/guest/` (BUILD-2 creates the directory once if absent and its Caddyfile serves it; BUILD-3 publishes with `rm -rf guest.new && cp -r dist/. guest.new/ && mv guest guest.old && mv guest.new guest && rm -rf guest.old` inside `~/.local/share/obmp/`); relay state is `~/.local/state/obre1-relay/` (BUILD-2).

Rule: a builder never writes outside its rows. Cross-package needs go through the public API of 4.1 (BUILD-3 consumes `@obsidian-mp/core` via `workspace:*`) or through the contract. `tests/kill-suite/README.md` is BUILD-1's and lists every test file of all three owners (section 12).

---

## 3. ADR table: cross-paper conflict resolutions

| ADR | Seam | Papers | Resolution | Why |
|---|---|---|---|---|
| ADR-01 | Compaction trigger | 03: 250 ops or 256 KiB; 02: 256 entries or 1 MiB | Trigger: `head_seq - covers_seq >= 256` OR uncompacted tail ciphertext `>= 256 KiB` OR an `EPOCH_ROTATE` was sequenced since the last checkpoint | one rule, the tighter byte bound keeps mobile joins small |
| ADR-02 | Checkpoint content | 03 "full canonical snapshot"; 04 KILL-05 "shallow snapshot" | Checkpoints are always full Loro snapshots (`mode: "snapshot"`). Shallow snapshots are forbidden in v0.1 | 02 1.6: a shallow root rejects late offline updates, which is FM-06 itself |
| ADR-03 | KILL-05 wire size | 04: 10 KB note, 50k edits, <= 32 KB | Bound becomes <= 256 KiB for the sealed checkpoint blob (driver ruling 2026-11-30 01:45, raised from the I12 estimate of 128 KiB: Loro 1.19.1 full snapshot measured 139 KiB, sealed 140 KiB) | 32 KB is only reachable with shallow snapshots (ADR-02) |
| ADR-04 | Mobile memory | 02: `MAX_LOADED_DOCS = 32`; 04: `MAX_HYDRATED_MOBILE = 3`, 32 MiB WASM | Engine runs in a dedicated Worker. Hydrated `LoroDoc`s: mobile 3, desktop 32 (LRU, bound views pinned). Up to 32 encoded snapshots cached as `Uint8Array` outside WASM. Worker recycled when WASM `memory.buffer.byteLength > 24 MiB` and no view is bound to a doc being evicted. Hard ceiling 32 MiB (mobile), enforced by `WebAssembly.Memory({maximum: 512})` where the Loro build allows it, else by recycle | WASM memory never shrinks; only a new instance reclaims it (FM-10) |
| ADR-05 | KILL-02 Carol at 45 days | 04: `ERR_ANCHOR_PRUNED` + 3-way merge + conflict file | Normal path: full snapshots make every offline peer mergeable; Carol imports the checkpoint, overlapping line merges by Fugue with both sides kept, 0 conflict files, 0 bytes lost. `ERR_ANCHOR_PRUNED` (relay code 10) exists only after an explicit trim epoch (4.6), tested as KILL-02c | 02 D11; a conflict file where a CRDT merge is possible is a regression |
| ADR-06 | Mass-delete threshold | 02: > max(20, 25%); 04: > 10% | Trip when files vanishing within one 2,000 ms batch window `> max(5, ceil(0.10 * share_file_count))`, or the share root is missing, or the vault root changed | 02's bound lets a 40-file share lose 19 files |
| ADR-07 | Nonce under broken CSPRNG | 03: random 192-bit nonce; 04 KILL-07: zeroed RNG must still give 0 collisions | Hedged nonce (5.5): HMAC of device secret, fresh randomness, a device counter and the plaintext hash | plaintext-bound hedging survives RNG failure and cloned state |
| ADR-08 | Back-dated ops by revoked members | 04 KILL-06 `cutoff_heads`; 03 epochs | An `EPOCH_ROTATE` is a sequenced log entry. Its own `server_seq` is the cutoff: an entry authored by a revoked `cap_id` is valid iff its `server_seq` is lower. Relay and clients both check | uses the relay's linear chain, which clients already verify; no DAG walk |
| ADR-09 | Delegation depth | 04 FM-08 "room delegation certs", Keyhive G1 | Chain length 1 or 2: root `admin_pub` signs any cert; a non-revoked ADMIN cert's subject may sign non-ADMIN certs. Only ADMIN issues. Revoking a cert invalidates every cert it issued | blocks self-delegation escape (KILL-06d) |
| ADR-10 | Web Guest after rotation | 03 wraps keys only to named members | Link caps carry an X25519 key derived from the link seed (5.3). `EPOCH_ROTATE` wraps the new epoch key to every non-revoked cap including links. Revoking a link = omit its wrap and list its `cap_id` | otherwise every rotation silently kills guest links |
| ADR-11 | Epoch wrap primitive | 03: HPKE RFC 9180 | OBRE-1 sealed box (5.10): X25519 + HKDF-SHA256 + XChaCha20-Poly1305 | same primitives as the rest of OBRE-1; trivial parity in Rust and TS; HPKE needs two more libraries |
| ADR-12 | Older epoch keys for newcomers | 03 silent | Each `EPOCH_ROTATE` carries `prev_key_box` (K_epoch[e-1] under K_meta[e]); holders of K_e walk back to epoch 0 | a member invited at epoch 3 must read epoch 1 ops still in the log |
| ADR-13 | Stamps on the wire | 02 2.7 needs a register; 03 has no frame | Frames `0x40 STAMP_PUT` / `0x41 STAMP_FANOUT`, LWW per `(device_tag, file_tag, slot 0..3)`, encrypted under `K_meta`. Stamps are self-verifying: a receiver accepts `(h, v)` only if `H128(project(v)) == h` | a forged stamp can then only cost a re-ingest, never a lost edit |
| ADR-14 | Attachment ids | 02: keyed BLAKE3 id; 03: random `blob_id` + manifest | Wire `blob_id` = 16 random bytes. Dedup key = `BLAKE3(key = K_dedup, plaintext)` stored only in the encrypted index doc. `K_dedup` = 32 random bytes at share creation, in the index doc `meta` | relay sees no content-derived id (TOB-OBSYNC-9); dedup stays per share |
| ADR-15 | Attestation | 03: attestors compare digest without downloading | Attestor downloads the blob, verifies commit and signature, imports into scratch docs, and attests only if (a) its own `keyed_state_digest` matches and (b) every scratch doc's version vector includes its confirmed version vector at `covers_seq` | a digest alone cannot detect a garbage blob with a correct digest |
| ADR-16 | Frame size caps | 03: 1 MiB op; 04 KILL-11: 256 KiB | Pre-auth frames: 4 KiB. Authenticated `OP_DELTA`/`OP_COMMENT` body: <= 1,049,600 B (1 MiB padded plaintext + 1 KiB envelope). `EPHEMERAL` body exactly 184 B (5.1). Checkpoints only over HTTP, <= 64 MiB | agents paste whole files; KILL-11 keeps its flood and bomb assertions at these caps |
| ADR-17 | Obsidian Sync on a shared folder | 01 S1 and 02 F1(a): exclusion required; DECISIONS 2: safe coexistence | Mount is allowed. Sync settings detection (02 2.14; 0.2 replaced the canary) puts the share in dual-channel mode; one notice offers exclusion. No refusal | Abhay's decision; dual-channel mode is what KILL-01 tests |
| ADR-18 | Undo engine | 01 written for Y.UndoManager | Loro `UndoManager` per document per device (tracks only the local peer and the local agent peers it owns), keymap at `Prec.highest`, remote dispatches carry `addToHistory.of(false)` and `remote.of(true)`; `Editor.undo/redo` patched via `monkey-around` | 01 U1..U3 carried to Loro |
| ADR-19 | Git branch switch vs remote moves | 04 KILL-08 `REMOTE_FRONTIER_MERGED` | Cold start and reconnect hold the local scan until `SYNC_DONE` for the share (state `HOLD`, max 10 s, then scan with mass-delete guard armed) | 01 3.3 and Relay #119/#145 |
| ADR-20 | Caddy vs cloudflared | DECISIONS 3: Caddy HTTPS; 03: cloudflared | TLS terminates at Cloudflare; `cloudflared` (existing `hearth-tunnel@<name>` pattern) forwards to Caddy on `127.0.0.1:8790`, which serves the guest with CSP and reverse-proxies `/v1/*` to the relay on `127.0.0.1:8787`. Self-hosters with port 443 use the same Caddyfile with automatic HTTPS | `driver` has no sudo, so nothing binds 443 on hearth |
| ADR-21 | Agent default (02 F3) | open fork | Raw disk writers land directly with claims. First-class MCP/CLI agents `propose` by default when the share roster has more than one human; per-share toggle | 02 recommendation |
| ADR-22 | Frontmatter fidelity (02 F2) | open fork | Entry map (02 3.2), LWW per scalar key, item merge for lists | 0 of 2,000 invalid vs 7.6% |

---

## 4. Engine: `@obsidian-mp/core`

### 4.1 Public API (BUILD-3 codes against exactly this)

```ts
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
export interface PresenceIn { anchor: number; head: number; following?: string }       // UTF-16 offsets in the bound doc
export type FileSyncState = "CLEAN" | "BEHIND" | "SETTLING" | "HOLD" | "INGEST" | "FLUSH" | "DRAFT" | "DETACHED";   // 6.2
export type Alert = { code: string; roomIdB64u: string; path?: string; capIdB64u?: string; detail: string };   // code from 5.16
export type EngineEvent =
  | { type: "status"; roomIdB64u: string; state: ShareHandle["state"]; epoch: number; headSeq: number }
  | { type: "presence"; roomIdB64u: string; peers: Array<{ capIdB64u: string; name: string; initials: string; colorIdx: number; shape: number; agent: boolean; path?: string; anchor?: number; head?: number }> }
  | { type: "alert"; alert: Alert };

export interface DiskPort {                // Obsidian Vault, Node fs, or none (guest)
  list(prefix: string): Promise<Array<{ path: string; size: number; mtimeNs: bigint }>>;
  read(path: string): Promise<Uint8Array | null>;
  /** compare-and-swap write: write only if current bytes hash to expectH128 (null = must not exist) */
  process(path: string, expectH128: Uint8Array | null, next: Uint8Array): Promise<"written" | "moved">;
  rename(from: string, to: string): Promise<void>;   // Vault.rename, never FileManager.renameFile
  trash(path: string): Promise<void>;                 // Obsidian .trash
  watch(cb: (ev: { kind: "create" | "modify" | "delete" | "rename"; path: string; oldPath?: string }) => void): () => void;
  caseInsensitive: boolean; illegalChars: RegExp;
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
}
export function createEngine(o: EngineOptions): Engine;
export interface Engine {
  createShare(rootPath: string, kind: "note" | "folder"): Promise<ShareHandle>;
  mountShare(invite: Invite, rootPath: string): Promise<ShareHandle>;      // member invite or link fragment
  shares(): ShareHandle[]; suspend(): Promise<void>; resume(): Promise<void>; dispose(): Promise<void>;
  on(ev: "status" | "presence" | "alert", cb: (x: EngineEvent) => void): () => void;
}
export interface ShareHandle {
  roomIdB64u: string; role: Role; state: "live" | "catching-up" | "offline" | "detached";
  makeLink(role: 1 | 3): Promise<string>;  // returns https://mp-share.abhaymettu.com/r/<room>#v1.<...>
  invite(memberKxPub: Uint8Array, memberSignPub: Uint8Array, role: Role): Promise<Invite>;
  revoke(capId: Uint8Array): Promise<void>;                         // EPOCH_ROTATE
  bind(path: string, editor: EditorPort): Promise<BoundDoc>;        // CM6 attach
  agentEdit(path: string, base: Frontiers, edit: { splices?: Splice[]; newText?: string }, mode: "direct" | "propose"): Promise<Frontiers>;
  read(path: string): Promise<{ text: string; version: Frontiers }>;
  claim(c: { agent: string; session: string; principal: string; path: string; resultHash: Uint8Array }): void;
  fileState(path: string): FileSyncState;  // CLEAN..DETACHED, for the status bar
  safetyFingerprint(): string;             // 6 words, section 5.8
}
export interface BoundDoc { local(tr: TextDelta[]): void; undo(): boolean; redo(): boolean; presence(p: PresenceIn): void; unbind(): void }
```

Packages inside core: `src/wire/` (codec, the only place that knows byte layouts), `src/crypto/` (OBRE-1), `src/doc/` (Loro wrappers, index doc, frontmatter, canvas, bases), `src/disk/` (state machine, diff `ALGO = 1`, stamps, repair, governor, attic), `src/sync/` (room client, outbox, catch-up, compaction), `src/worker/` (Worker host and RPC), `src/ports.ts`. `import "obsidian"` anywhere in core fails CI (`rg -n "from ['\"]obsidian" packages/core` must be empty).

### 4.2 Document model

- File doc: `body` (LoroText), `fm` (LoroMap, 7.1), `meta` (LoroMap: `kind`, `bom: bool`, `schema: 1`), `proposals` (LoroMap, agent proposals, 02 2.12). Canvas: `nodes`, `edges` maps by stable id (02 3.3). Bases: map of views/filters by id (02 3.4).
- Index doc (doc id = 16 zero bytes): `tree` (LoroTree, 7.4), `roster` (map peer id string to actor record `{kind: human|agent|disk|derived, name, principal, device, cap_id}`), `blobs` (map dedup key hex to manifest `{blob_id, CEK, size, chunk_count, root_hash, mime}`), `meta` (`K_dedup`, `share_kind`, `created_by`).
- Every OP_DELTA plaintext is `doc_id(16) || kind(u8) || loro_update`. `kind`: 1 = update, 2 = proposal blob (stored, not imported).
- Stable human peer id per (device, share): 64 random bits, top bit cleared, stored via `StorePort` (never `data.json`), bound to the device signing key; a device that sees its peer id at a higher counter than its own mints a new one (02 1.7).

### 4.3 Lazy WASM lifecycle (FM-10, FM-13)

1. `main.js` carries Loro WASM as base64; nothing instantiates at plugin load. The Worker starts on the first `mountShare`/`createShare`/`bind`, never in `onload`.
2. Worker RPC is message-based; the UI thread never holds a `LoroDoc`.
3. Hydration cap: mobile 3, desktop 32, guest 8. Evict LRU unbound docs: `export({mode:"snapshot"})` to the snapshot cache (32 entries) and IndexedDB, then `free()`.
4. Recycle: when `memory.buffer.byteLength > 24 MiB` (mobile) or `> 512 MiB` (desktop), persist all docs, terminate the Worker, start a fresh one, rehydrate bound docs only. Target after recycle: <= 8 MiB resident (KILL-05). Check cadence (E4): `memory.buffer.byteLength` is read after every import, every eviction and every 1,000 local commits; the wasm-bindgen module owns its memory, so no external maximum is imposed, and KILL-05 asserts the recycle fires before the 32 MiB line on its workload, measured at each of those points.
5. Decode guard: every `import()` of remote bytes runs in the Worker with a 300 ms watchdog, the scratch imports that judge an entry before it is accepted included (the shadow or fork import of an agent or unbound-peer entry, the reused-OpId guard's scratch decode, a cold doc's deferred guard, a checkpoint snapshot's attest decode keyed by its SHA-256): one window covers the judge and the import of one entry, or of one run of a doc's buffered entries (`watchdog-judge.test.ts`, `watchdog-one-window.test.ts`). The header decodes of remote bytes are watched too: the room's decode of each entry, a checkpoint doc's header at Plan 2, a cold doc's peer-id check at hydration. A cold doc's queued update that fails the reused-OpId guard at hydration is dropped and its op quarantined, as on the hot path (`reused-opid-guard.test.ts`). A trap in any of them, header decodes included, is never read as unreadable bytes; it reaches the window (`trap-propagates.test.ts`, `trap-propagates-meta.test.ts`). A quarantined attest snapshot is a DISPUTE, also when it replaced the Worker during a live attest: the attest in progress is stored, and the next Worker, once live, disputes a bundle snapshot that is quarantined or does not decode (the relay sends a live checkpoint notice once; `attest-trap-dispute.test.ts`). It sends no ATTEST after a restart: that needs confirmed_vv exactly at covers_seq. On timeout the Worker is killed and respawned, and the respawned Worker imports the op again: a thread starved of CPU (a loaded runner, a throttled phone) cannot be told apart from a stuck decode, and a quarantine is permanent. A second timeout on the same op hash, or a trap, kills and respawns the Worker, quarantines the op hash (never re-applied, reported with its `cap_id`), and fires an `alert` event (dev#2: CI runs 46817752379 and 46839011448 quarantined an honest HeavyLog op on one timeout; `watchdog-retry.test.ts`). Size and change-count guards before import: 5.19 (E3). V8 compiles a WASM function on its first call, once per isolate, so each Worker generation runs every remote-import code path once on throwaway docs at init (`warmLoro`), before any watched import: compile time never counts against the 300 ms (dev#2: an honest op's first import cost 180 ms at load 16 and passed 300 ms on a CI runner). `stats()` reports the warm-up (`warmMs`) and the longest watched import (`impMaxMs`) of the current generation.
6. `setGlobalMemoryBudget` (Loro 1.19.0+) set to 24 MiB on mobile. BUILD-1 confirms this export and `decodeImportBlobMeta(...).partialEndVersionVector` against the pinned `loro-crdt` before relying on them (E8); if either is absent, the recycle path of item 4 is the only budget and `confirmed_vv` comes from `doc.oplogVersion()` after a throwaway import in the Worker.
7. Shallow snapshots are never created (ADR-02).

### 4.4 Sync client

- Outbox: every local update is written to `StorePort` store `outbox` before send (01 L2). Entries leave the outbox only on `OP_ACK` whose `op_id` matches. The outbox stores `plain`; resend after reconnect keeps the same `op_id` and re-encrypts under the current epoch (5.7, B19); the relay dedups on `(room, op_id)`.
- On `visibilitychange: visible`, `resume()`, or 25 s idle: send `PING`; no `PONG` within 1,500 ms means the socket is a zombie, close it and reconnect (backoff 0.25 s doubling to 30 s, full jitter). Any `InvalidStateError` from IndexedDB triggers `StorePort.reopen()` and one retry; never an unhandled rejection (FM-13).
- High-water mark per room `(epoch, seq, chain_hash)` persisted after each verified batch; sent in `AUTH_RESPONSE`; never allowed to decrease (KILL-03B).

### 4.5 Yjs fallback triggers (02 1.5, verbatim)

Switch the engine to Yjs 13.6 with the reduced disk protocol of 02 1.5 if any of these holds on an iPhone SE (3rd gen) class device in Stage 3: T1 first shared-file open cold (decode + compile + instantiate + load 100 kB note) p50 > 400 ms or p95 > 1,000 ms; T2 resident memory with 32 loaded 100 kB notes of 250k edits each > 150 MB; T3 any WKWebView termination attributable to the engine in a 2 h soak; T4 Obsidian review rejects a 5.7 MB `main.js`. The wire, crypto and relay do not change on a switch: `OP_DELTA` plaintext `kind` 1 then carries Yjs v2 updates and `meta.schema = 2`.

### 4.6 History and the trim epoch

No automatic trim in v0.1. The trim path exists only for KILL-02c: admin issues `EPOCH_ROTATE` with `ext` TLV `0x01 TRIM(root_frontiers)`; the relay may then answer a `SYNC_REQ` whose `since_seq` precedes the trim checkpoint with `ERROR 10 ANCHOR_PRUNED`; the stale device rejoins as a disk peer (02 1.6): base = last synced text, ours = local text, replay through ingest; with no last synced text it writes a conflict file (6.9).

---

## 5. OBRE-1 v1 wire and crypto contract

### 5.0 Conventions

All integers big-endian. `||` is concatenation. Labels are ASCII bytes with no terminator; every label is unique, so the fixed layout after it is unambiguous. `H128(x)` = first 16 bytes of BLAKE3-256(x). `HMAC` = HMAC-SHA256. `HKDF(ikm, salt, info)` = HKDF-SHA256, L = 32. AEAD outputs are `ciphertext || tag16` (noble and RustCrypto both). Ed25519 signatures are RFC 8032 pure Ed25519; verifiers MUST reject non-canonical S and small-order public keys (`ed25519-dalek` `verify_strict`; noble `zip215: false`). X25519 shared secrets that are all zero MUST be rejected.

### 5.1 Outer frame (16 bytes + body)

`version u8 = 0x01 || frame_type u8 || flags u8 = 0x00 || suite u8 || epoch u32 || body_len u32 || request_id u32 || body`.
`suite`: `0x01` XChaCha20-Poly1305 + CTX-HMAC-SHA256 (all frames in v0.1); `0x02` reserved for AES-256-GCM bulk. Nonzero `flags`, unknown `frame_type`, or `body_len` not equal to the remaining WebSocket message length: reject with `ERROR 5 BAD_FRAME`. `version != 1` or `suite != 1`: `ERROR 11 UNSUPPORTED_VERSION`.

Header `epoch` (normative, B9): for 0x10, 0x11, 0x20, 0x30, 0x31, 0x32, 0x40 it is the key epoch, equal to the AAD epoch where there is one; the relay rejects 0x10/0x11/0x30/0x31/0x32/0x40 whose epoch != `cur_epoch` with `ERROR 8 EPOCH_STALE` and drops a stale 0x20 silently. For 0x50 (and the OP_FANOUT/OP_BATCH carrying it) it is `new_epoch`, and the relay requires `new_epoch == cur_epoch + 1`. Every other frame carries the sender's current epoch and receivers ignore it. `request_id` is an opaque u32 the client picks; the relay never interprets it. S to C frames set 0, except `ERROR`, `OP_ACK` and the `CAP_CERTS` frame(s) replying to a `CAP_QUERY`, which echo the `request_id` of the frame that caused them; a pushed `CAP_CERTS` (join sync, fanout, live checkpoint author) carries 0, so a client picks a nonzero `CAP_QUERY.request_id` to tell its reply apart (plain-9). One WebSocket binary message carries exactly one frame.

| Type | Name | Dir | Body |
|---|---|---|---|
| 0x01 | AUTH_CHALLENGE | S to C | `nonce 32 || cur_epoch u32 || head_seq u64 || head_hash 32 || active_ckpt_id 16 || active_ckpt_seq u64 || admin_pub 32` |
| 0x02 | AUTH_RESPONSE | C to S | `chain_len u8 (1..2) || certs (223 each, leaf first) || proof_sig 64 || client_last_epoch u32 || client_last_seq u64 || client_last_hash 32` |
| 0x03 | AUTH_OK | S to C | `conn_id u32 || role u8 || sync_plan u8` (1 DELTA_TAIL, 2 CHECKPOINT_THEN_TAIL, 3 ROLLBACK_ERROR) |
| 0x04 | PING | both | `nonce u64` |
| 0x05 | PONG | both | `nonce u64` (echo) |
| 0x06 | ERROR | S to C | `code u16 || msg_len u16 || msg utf8` |
| 0x07 | SYNC_REQ | C to S | `since_seq u64 || since_chain_hash 32` |
| 0x08 | OP_BATCH | S to C | `count u32 || SequencedEntry * count` (`1 <= count <= 512` and body <= 8 MiB; one entry larger than that goes alone) |
| 0x09 | SYNC_CHECKPOINT | S to C | `status u8 (1 PROVISIONAL, 2 VERIFIED) || CheckpointHeader 213 || author_sig 64` |
| 0x0A | SYNC_DONE | S to C | `head_seq u64 || head_hash 32` |
| 0x0B | CAP_CERTS | S to C | `n u16 || (chain_len u8 || certs 223*chain_len) * n`: chains of caps this socket has not been sent yet (5.19) |
| 0x14 | CAP_QUERY | C to S | `n u16 || cap_id 16 * n`; `n = 0` asks for every non-revoked cap of the room (READ+) |
| 0x10 | OP_DELTA | C to S | ClientOp (5.7) |
| 0x11 | OP_COMMENT | C to S | ClientOp, key `K_comment` |
| 0x12 | OP_ACK | S to C | `op_id 16 || server_seq u64 || chain_hash 32` |
| 0x13 | OP_FANOUT | S to C | one SequencedEntry (live) |
| 0x20 | EPHEMERAL | both | `cap_id 16 || nonce 24 || ct 144` (always 128 B padded + tag; body exactly 184 B) |
| 0x21 | PEER_GONE | S to C | `cap_id 16` (0.2.4): the last authenticated socket of that cap left the room; sent to every other authenticated socket of the room, never before AUTH_OK; the receiver drops every presence entry of the cap at once. A 0.2.3 client rejects the unknown type with a local `ERR_BAD_FRAME` alert and changes no state |
| 0x30 | CHECKPOINT_COMMIT | C to S | `CheckpointHeader 213 || author_sig 64` (blob uploaded first over HTTP) |
| 0x31 | CHECKPOINT_ATTEST | C to S | `checkpoint_id 16 || keyed_state_digest 32 || cap_id 16 || sig 64` |
| 0x32 | CHECKPOINT_DISPUTE | C to S | same layout as ATTEST, label `obre1-dispute-v1` |
| 0x33 | CHECKPOINT_STATUS | S to C | `checkpoint_id 16 || status u8 (1 PROVISIONAL, 2 VERIFIED, 3 ROLLED_BACK)` |
| 0x40 | STAMP_PUT | C to S | StampRecord (5.14) |
| 0x41 | STAMP_FANOUT | S to C | StampRecord |
| 0x50 | EPOCH_ROTATE | C to S (ADMIN), S to C as SequencedEntry | EpochRecord (5.10) |

`SequencedEntry` = `server_seq u64 || prev_chain_hash 32 || chain_hash 32 || server_ts_ms u64 || entry_type u8 (0x10, 0x11, 0x50) || epoch u32 || entry_len u32 || entry` where `entry` is the exact ClientOp body or EpochRecord bytes received. `SequencedEntry.epoch` is the op's AAD epoch for 0x10/0x11 and `new_epoch` for 0x50 (B3); the chain hash (5.8) uses the same value.

Body size caps (relay, B16; any fixed-size frame whose `body_len` differs is `ERROR 5`): AUTH_CHALLENGE 132, AUTH_OK 6, PING/PONG 8, SYNC_REQ 40, SYNC_CHECKPOINT 278, SYNC_DONE 40, OP_ACK 56, EPHEMERAL 184, PEER_GONE 16, CHECKPOINT_COMMIT 277, ATTEST/DISPUTE 128, CHECKPOINT_STATUS 17 exact; AUTH_RESPONSE <= 555; ERROR <= 1,028; STAMP_PUT <= 1,024; CAP_QUERY <= 2 + 16*2,000; CAP_CERTS <= 8 MiB; EPOCH_ROTATE <= 262,144 (`n_wraps <= 2,000`, `n_revoked <= 2,000`); OP_DELTA/OP_COMMENT <= 1,049,600 (5.7); OP_BATCH <= 8 MiB plus one oversize entry. Over cap: `ERROR 3 FRAME_TOO_LARGE` and close.

### 5.2 Key schedule

```
room_id      = HMAC(K_root, "obre1-room-id-v1")                         32 B, routing key, b64url in URLs
K_epoch[0]   = HKDF(K_root, salt = room_id, info = "obre1-epoch-0-v1")
K_epoch[e>0] = CSPRNG(32)                                               never ratcheted
salt_e       = room_id || u32(e)
K_op[e]      = HKDF(K_epoch[e], salt_e, "obre1-op-aead-v1")
K_commit[e]  = HKDF(K_epoch[e], salt_e, "obre1-ctx-commit-v1")
K_ephem[e]   = HKDF(K_epoch[e], salt_e, "obre1-ephem-aead-v1")
K_meta[e]    = HKDF(K_epoch[e], salt_e, "obre1-meta-aead-v1")
K_comment[e] = HKDF(K_epoch[e], salt_e, "obre1-comment-aead-v1")
K_nonce      = HKDF(device_nonce_secret, salt = room_id, "obre1-nonce-key-v1")   per device, never shared
K_dedup      = CSPRNG(32) at share creation, stored in index doc meta (epoch independent)
```
`K_root` lives only on ADMIN devices (KeyPort). `device_nonce_secret` (32 B) lives in KeyPort; the guest makes a fresh one per page load.

### 5.3 Identities, capability certificates, roles

- Device keys: Ed25519 signing seed and X25519 private key, 32 B each, KeyPort only (FM-09: `data.json` holds zero keys, zero counters).
- Link keys: `link_seed` 32 B random; `link_sign_seed = HKDF(link_seed, salt = empty, "obre1-link-sign-v1")`; `link_kx_priv = HKDF(link_seed, salt = empty, "obre1-link-kx-v1")`. READ and WRITE links have independent seeds.
- CapCert payload (159 B): `version u8 = 1 || room_id 32 || cap_id 16 || subject_pub 32 || subject_kx_pub 32 || role u8 || min_epoch u32 || expires_at u64 (unix s, 0 = never) || flags u8 (bit0 is_link) || issuer_pub 32`. CapCert = payload `|| Ed25519(issuer, "obre1-cap-v1" || payload)` = 223 B.
- Validity of a chain (relay and client, identical; `certs[0]` is the leaf): every cert's `room_id` equals the room's; every signature verifies (strict predicate below); no cert's `cap_id` is in the room's revoked set. Length 1: `certs[0].issuer_pub == admin_pub`. Length 2 (B1): `certs[0].issuer_pub == certs[1].subject_pub`, `certs[1].issuer_pub == admin_pub`, `certs[1].role == 4`, `certs[0].role < 4`, `certs[1].flags` bit0 == 0 (a link cert never issues). The AUTH proof and every op signature verify under `certs[0].subject_pub`. The root admin authenticates with a self-issued role-4 cert (`subject_pub = issuer_pub = admin_pub`, `cap_id` random 16 B, vector `capcert.admin_cert_self_issued`). Vectors: `capcert.delegated_chain_dave` valid, `NEG-07` invalid.
- Time and epoch checks (B13): the relay checks `expires_at == 0 || relay_now < expires_at` at AUTH and closes the socket at expiry; `min_epoch <= cur_epoch` at AUTH. A client judging a sequenced entry checks `expires_at` against that entry's `server_ts_ms` and `min_epoch` against that entry's `epoch`, never against its local clock, so a late joiner and a long-lived client reach the same verdict on history (expiry is advisory against a malicious relay that lies about `server_ts_ms`).
- Signature predicate (B12; relay `ed25519-dalek` `verify_strict`, core noble `verify(..., {zip215: false})` plus an explicit small-order check on `A` and `R`): `S < L`; `R` and `A` canonical encodings (`y < p`); neither `A` nor `R` of small order (`[8]P != identity`); cofactorless `[S]B == R + [k]A`. Vectors NEG-09 (small-order `A`, accepted by ZIP-215 verifiers, MUST be rejected), NEG-10 (`S + L`), NEG-11 (`R` = identity encoded non-canonically as `y = p + 1` with `S = k*a mod L`, so the cofactorless equation holds and only the `y < p` check rejects it; ZIP-215 verifiers accept it). X25519: an all-zero shared secret is rejected (NEG-12).
- Member invite (B21): a member device makes its own Ed25519 and X25519 keys and sends both public keys to an ADMIN out of band (copy-paste or QR); the ADMIN picks a random `cap_id`, `min_epoch = cur_epoch`, `expires_at` (0 by default) and returns `Invite = "i1." || b64url(role u8 || epoch u32 || K_epoch 32 || admin_pub 32 || chain_len u8 || certs)`, the 5.13 fragment layout without `link_seed`, by the same channel. `mountShare(invite)` checks the chain against `admin_pub` before storing anything.
- Role enforcement (03 table, unchanged): READ: SYNC/EPHEMERAL/STAMP read only (STAMP_PUT rejected); COMMENT: + OP_COMMENT; WRITE: + OP_DELTA, STAMP_PUT, CHECKPOINT_*; ADMIN: + EPOCH_ROTATE. The relay rejects with `ERROR 1 WS_CAPABILITY_DENIED` and persists 0 bytes. Every client re-checks the author's chain and role before importing (ERR_UNAUTHORIZED_WRITER).

### 5.4 Padding

`pad(pt, bucket) = u32(len(pt)) || pt || 0x80 || 0x00 *` to exactly `bucket` bytes. Unpad checks the 0x80 marker and that the tail is zero. Buckets: ops: smallest power of two `bucket >= 256` with `4 + len + 1 <= bucket`, max 1,048,576; EPHEMERAL: always 128 (max plaintext 114 B, B23); checkpoint bundle: `ceil((4 + len + 1) / 4096) * 4096` (B30). Attachments: 5.12.

### 5.5 Hedged nonce (FM-09, ADR-07)

```
nonce24 = HMAC(K_nonce, "obre1-nonce-v1" || rand32 || u64(ctr) || u32(epoch) || u8(frame_type) || SHA256(pt))[0..24]
```
`pt` is the exact byte string handed to the AEAD: the padded plaintext for OP, EPHEMERAL and the checkpoint bundle; the unpadded plaintext for STAMP, Wrap and `prev_key_box`. `frame_type` is the frame that carries the ciphertext (`0x10`, `0x11`, `0x20`, `0x40`, `0x50` for wraps and `prev_key_box`, `0x30` for the checkpoint blob). `rand32` from RandomPort per encryption; `ctr` per (device, room) in StorePort, incremented per encryption (best effort, not a safety requirement). At engine start, two 32-byte draws that are equal or all zero emit `alert ERR_CSPRNG_FAULT` (warning, encryption continues: the plaintext hash keeps distinct frames distinct). Used for OP, EPHEMERAL, STAMP, checkpoint blob, wraps and `prev_key_box`. Verifiers never recompute nonces, so a receiver MUST accept any 24-byte nonce. The vectors pin the hedged inputs (`hedged_nonce` section: `ctr`, `rand32`, `epoch`, `frame_type`, `SHA256(pt)`, nonce) for the two ops, the EPHEMERAL and the stamp; wraps, `prev_key_box` and the checkpoint blob use fixed nonces in the vectors so their AEAD outputs can be replayed without a device secret.

### 5.6 Handshake

1. `GET wss://<relay>/v1/ws?room=<room_id_b64u>`; pre-auth frames > 4 KiB close the socket; 10 s to authenticate.
2. Relay sends AUTH_CHALLENGE (fresh 32 B CSPRNG nonce). A client that already knows the room's `admin_pub` aborts if the challenge carries a different one (B29). Residual risk accepted for v0.1: the proof binds no relay identity, so a relay in the middle can forward a challenge from another relay; it gains nothing it could not already see as the relay.
3. Client sends AUTH_RESPONSE: `proof_sig = Ed25519(leaf_key, "obre1-auth-v1" || room_id || nonce || u32(cur_epoch))`.
4. Relay validates chain (5.3) and proof, binds `socket.cap_id`, `socket.role`. Plan: 3 ROLLBACK_ERROR if `client_last_seq > head_seq` or `chain_hash_at(client_last_seq) != client_last_hash` (when that seq is still known); 2 if `client_last_seq < active VERIFIED checkpoint covers_seq`; else 1. Then AUTH_OK, CAP_CERTS for every cap with an entry in what follows (5.19), then the plan's data, then all STAMP_FANOUT records, then SYNC_DONE. Plan 1 data: OP_BATCH frames from `client_last_seq + 1`. Plan 2 data (B14): SYNC_CHECKPOINT; one OP_BATCH holding every 0x50 entry with `seq <= covers_seq` in seq order (verified by admin signature and the `prev_record_hash` chain only, not by chain-hash continuity); then OP_BATCH frames from `covers_seq + 1`, whose first entry's `prev_chain_hash` MUST equal `header.covers_chain_hash`.
5. Classification (B8): a relay head (AUTH_CHALLENGE or SYNC_DONE `head_seq`) below the client's persisted high-water mark first tries tail recovery (P0-3): the head's hash must equal the client's own `chain_hash[head_seq]` (else ERR_RELAY_EQUIVOCATION), and the client must hold every entry from `head_seq + 1` to its high-water mark in its tail cache (the newest 1,024 sequenced entries, at most 32 MiB), each an OP_DELTA or OP_COMMENT. The client then authenticates at the relay's head and re-uploads those signed op bodies verbatim, in order; the relay accepts another member's op when the author's stored chain is current (every cert unrevoked, unexpired, at or above `min_epoch`) and its leaf signature verifies. Each OP_ACK must land at the original seq with the original chain hash (else ERR_RELAY_EQUIVOCATION); after the last one the share is live again. Any other case (a missing or non-op entry, an unknown head seq), plan 3 with no recovery prepared, is ERR_RELAY_ROLLBACK. A SequencedEntry whose `prev_chain_hash` differs from the client's chain head, or whose `chain_hash` does not recompute, is ERR_RELAY_EQUIVOCATION (NEG-03). Both: no disk writes for the share (state DETACHED), local edits stay in the outbox.
6. Recovery from DETACHED (B15): the relay can be restored from backup, so DETACHED is not terminal. The share view shows both safety fingerprints and a "Rejoin" action; Rejoin drops the share's relay state (high-water mark, chain, checkpoint cache) but keeps every LoroDoc and the outbox, re-authenticates as a fresh device of the same cap, and remounts the vault folder as a disk peer through 6.9 (unknown base), so local edits made before and during DETACHED merge as CRDT ops and nothing is lost. A restore is announced to members out of band by the ADMIN.

### 5.7 ClientOp (OP_DELTA, OP_COMMENT)

```
plain    = doc_id 16 || kind u8 || update
padded   = pad(plain, op bucket)
AAD      = u8(2) || u8(frame_type) || room_id 32 || u32(epoch) || op_id 16 || cap_id 16 || u64(last_seq) || chain16 16 || u8(n) || parent_hash 32 * n    (n = 0..8)
ct_tag   = XChaCha20-Poly1305(K_op[e] or K_comment[e], nonce24, AAD).encrypt(padded)
t_commit = HMAC(K_commit[e], "obre1-ctx-v1" || nonce24 || u32(len(AAD)) || AAD || tag16)
sig      = Ed25519(author, "obre1-op-v1" || AAD || SHA256(ct_tag || t_commit))
body     = op_id 16 || cap_id 16 || u64(last_seq) || chain16 16 || u8(n) || parent_hash*n || nonce24 || u32(len(ct_tag)) || ct_tag || t_commit 32 || sig 64
op_hash  = SHA256(body)
```
`op_id` 16 random bytes (idempotency key). `last_seq` and `chain16` (v0.2 layout, AAD version byte 2): the author's chain head when it built the op, `chain16` the first 16 B of `chain_hash[last_seq]`; a reader holding that seq whose own chain differs there raises ERR_RELAY_EQUIVOCATION (5.8 b); `last_seq = 0` binds nothing. `parent_hash`: op_hashes of the newest relay-sequenced entries the author had applied (frontier, at most 8, strictly ascending byte order, no duplicates; a violation is `ERROR 5` at the relay and ignore-with-alert at a client, B28). `parent_hash` is an advisory causal hint used only for equivocation checks (5.8); CRDT merge never depends on it. Relay checks: header epoch == `cur_epoch` (else `ERROR 8 EPOCH_STALE`), `cap_id == socket.cap_id`, role, size, rate, `sig` under `certs[0].subject_pub` of the socket's chain with AAD rebuilt from header and body; a tail-recovery re-upload (5.6 item 5) instead names another member's `cap_id` and is checked against that author's stored chain, and the sender's rate budget is charged. Duplicate `(room_id, op_id)`: the relay returns the stored OP_ACK and never replaces the stored body, even if the new body differs.
- Outbox (B19): the outbox stores `plain`, never ciphertext. On `ERROR 8`, or on reconnect into a newer epoch, core re-encrypts under the current epoch with the same `op_id`, a new hedged nonce and current parents; if the first copy was sequenced the relay's dedup returns its OP_ACK.
- Oversize updates (B18): if `plain` would exceed 1,048,571 B (bucket 1,048,576 minus `u32` length and marker), core exports the change as consecutive Loro updates by version range (`doc.export({mode: "update", from: vv})` after committing in slices of at most 512 KiB of encoded bytes), each its own OP_DELTA, sent in order; core test `oversize-split.test.ts`. Client order: chain and role, `sig`, `t_commit` (constant time) before AEAD open, AEAD, unpad, then Worker import (4.3). A failed check drops the entry and raises an alert; it never mutates state (KILL-03C).

### 5.8 Chain, catch-up, equivocation

```
chain_hash[s] = SHA256("obre1-chain-v1" || chain_hash[s-1] || u64(s) || u32(epoch) || u8(entry_type) || SHA256(entry))
chain_hash[0] = 32 zero bytes; seq starts at 1; EPOCH_ROTATE entries share the sequence and are never pruned
```
Client verifies every SequencedEntry links to its high-water mark. Equivocation detection (KILL-03A): (a) a `parent_hash` in a verified op that names no op in the client's chain after catch-up, counted only when the client holds a continuous verified range that covers every seq the parent could occupy (from seq 1, or from a checkpoint whose `covers_seq` is below the author's previous op seen by this client); a parent that falls in a pruned range is `unverifiable-pruned`, accepted and never an alert (B4: Carol's 45-day outbox raises 0 ERR_RELAY_EQUIVOCATION); (b) a verified op whose `(last_seq, chain16)` (5.7) names a seq this client holds with a different chain hash, or an EPHEMERAL plaintext from a cap whose verified role is WRITE or ADMIN reporting `(epoch, last_seq, chain16)` where `last_seq <= own head` and `chain16` (first 16 B of `chain_hash[last_seq]`) differs from the own chain at that seq; READ and COMMENT presence never triggers it (B5, NEG-08); (c) an outer header epoch above the client's epoch with no admin-signed EPOCH_ROTATE delivered within 5 s of asking (`SYNC_REQ`). Any of these raises ERR_RELAY_EQUIVOCATION: stop encrypting outbound under the stale epoch, DETACHED, show both safety fingerprints. `safetyFingerprint` = first 66 bits of `SHA256("obre1-fpr-v1" || admin_pub || u64(head_seq) || chain_hash[head_seq])` over the device's verified chain head, as 6 words of the BIP-39 English list: the 66 bits are read MSB first from byte 0, word `i` is bits `11i .. 11i+10` as an index into the list. Two devices at the same `head_seq` on one chain show the same words; the words change with every sequenced entry. Before the first entry the hashed values are `u64(0)` and `chain_hash[0]` (32 zero bytes).

### 5.9 EPHEMERAL (presence)

Plaintext (variable, max 114 B, always padded to 128): `color_idx u8 (0..7) || shape u8 (0..7) || flags u8 (bit0 agent, bit1 following, bit2 no_caret) || initials 3 B (ASCII, space padded) || name_len u8 (<= 40) || name utf8 || doc_id 16 || anchor (peer u64 || counter u32) || anchor_side u8 || head (peer u64 || counter u32) || ttl_ms u16 || last_seq u64 || chain16 16`. AAD = `u8(1) || 0x20 || room_id || u32(epoch) || cap_id`. Key `K_ephem[e]`. No commit, no signature (presence is advisory). Relay: RAM only, never persisted or logged, dropped under backpressure, 30/s per socket, READ allowed; the relay MUST drop an EPHEMERAL whose body `cap_id` differs from `socket.cap_id` (B5, NEG-08b). Fields (B24): `initials` is up to 3 ASCII letters taken from the display name (non-ASCII names use `?`), space padded; `name_len` counts UTF-8 bytes; `anchor_side` 0 = before, 1 = after the anchor op; `flags` bit2 (0.2.4) marks a view that never had focus: the peer is listed with no caret (a 0.2.3 receiver masks it off and draws the caret at the sent position); `flags` bit3 (0.2.4) says the frame carries a 14-bit session tag, one per engine, so several holders of one cap (a View link) are listed apart: tag bits 0..3 in `flags` bits 4..7, bits 4..8 in `color_idx` bits 3..7, bits 9..13 in `shape` bits 3..7 (a 0.2.3 receiver masks all of them off; length, layout and padding are unchanged, and the pad tail stays zero because a 0.2.3 `unpad` rejects any other). A receiver keys entries by cap and tag (by cap alone when bit3 is 0); a leave drops only its own session's entry. With bit3 at 0, bits 4..7 and the upper bits of `color_idx` and `shape` are 0 and ignored; a head equal to the anchor means no selection. Lifetime (0.2.4): an entry lasts `min(ttl_ms, 60000)` from receipt unless re-sent; a bound editor re-sends every 10 s with `ttl_ms` 30000; `ttl_ms` 0 is a leave and drops the entry at once (sent at once, past the rate bucket, with an all-`0xff` `doc_id` that no share holds, on the last unbind of the doc, dispose, suspend and Web Guest hidden, `pagehide` and `beforeunload`; a 0.2.3 receiver resolves no path or offset for it and draws no caret); a receiver whose own room is offline, suspended or detached lists nobody, and at a revoke the entries of every cap whose chain holds the revoked cert go. A held caret is re-resolved from its op ids when its doc changes, so it follows edits around it. Guests send presence but never stamps (E7.9).

### 5.10 EPOCH_ROTATE record

```
unsigned = u8(1) || room_id 32 || new_epoch u32 || prev_record_hash 32 (SHA256 of the whole previous record, signature included; zeros for epoch 1)
        || u16(n_revoked) || cap_id 16 * n_revoked
        || u16(n_wraps) || Wrap * n_wraps
        || prev_key_box (nonce 24 || ct 48)
        || epoch_key_source u8 (1 = OBRE1_ADMIN_WRAP; 2 reserved KEYHIVE_BEEKEM; other: reject)
        || u16(ext_len) || ext (TLVs: type u8 || len u16 || value; 0x01 TRIM reserved for 4.6)
        || issuer_pub 32
record  = unsigned || Ed25519(issuer, "obre1-epoch-v1" || unsigned)
Wrap    = cap_id 16 || eph_pub 32 || nonce 24 || ct 48
          ss = X25519(eph_priv, recipient_kx_pub)   (reject all-zero)
          wk = HKDF(ss, salt = room_id || u32(new_epoch), info = "obre1-wrap-v1" || eph_pub || recipient_kx_pub || cap_id)
          ct = XChaCha20-Poly1305(wk, nonce, "obre1-wrap-aad-v1" || room_id || u32(new_epoch) || cap_id).encrypt(K_epoch[new])
prev_key_box ct = XChaCha20-Poly1305(K_meta[new], nonce, "obre1-prevkey-v1" || room_id || u32(new_epoch)).encrypt(K_epoch[new-1])
```
`issuer_pub` must be `admin_pub` or the subject of a valid ADMIN cert at the relay's check time. Strictness (B27): `cap_id`s in `wraps` strictly ascending, in `revoked` strictly ascending, no wrap for a revoked cap, `n_wraps <= 2,000`, `n_revoked <= 2,000`, `ext` TLVs must exactly fill `ext_len` (overrun or duplicate: `ERROR 5`); unknown TLV types are skipped by readers but stay covered by the signature. Wrap recipients (B2): the rotating ADMIN sends `CAP_QUERY n = 0`, receives every non-revoked cap chain in CAP_CERTS (including link caps and caps issued by other ADMINs), verifies each chain, and wraps to each `certs[0].subject_kx_pub`. The relay validates the signature, `new_epoch == cur_epoch + 1`, `prev_record_hash`, appends it to the log, sets `cur_epoch`, adds the revoked set, and within 100 ms closes every socket whose chain contains a revoked `cap_id` (KILL-06). CTX is not applied to wraps: the record is admin-signed over every ciphertext byte and each recipient has its own wrap key. Rotation triggers: any revoke, link disable, and ADMIN "Rotate keys". After rotation the admin also commits a checkpoint (ADR-01).

### 5.11 Checkpoints

```
bundle  = u32(n_docs) || (doc_id 16 || u32(len) || loro_snapshot)*  sorted by doc_id; padded to 4 KiB multiple
blob    = nonce24 || XChaCha20-Poly1305(K_op[e], nonce24, AAD_b).encrypt(padded) || t_commit 32
AAD_b   = "obre1-ckpt-blob-v1" || room_id || u32(epoch) || checkpoint_id 16;  t_commit as 5.7 over AAD_b
header  = u8(1) || room_id 32 || u32(epoch) || checkpoint_id 16 || prev_checkpoint_id 16 || covers_seq u64
        || covers_chain_hash 32 || keyed_state_digest 32 || blob_id 16 || SHA256(blob) 32 || u64(len(blob)) || author_cap_id 16   (213 B)
author_sig = Ed25519(author, "obre1-ckpt-v1" || header)
fingerprint = SHA256("obre1-state-v1" || u32(n_docs) || (doc_id || canon_vv(confirmed_vv[doc] at covers_seq))*)   sorted by doc_id
keyed_state_digest = HMAC(K_commit[e], "obre1-digest-v1" || fingerprint)
canon_vv = u32(n) || (peer u64 || counter u32)*  sorted by peer ascending; counter = exclusive end (next counter, Loro vv semantics). canon_fr (5.14) uses inclusive op counters: never mix them
attest sig  = Ed25519(attestor, "obre1-attest-v1" || room_id || checkpoint_id || keyed_state_digest || cap_id)
dispute sig = Ed25519(attestor, "obre1-dispute-v1" || room_id || checkpoint_id || keyed_state_digest || cap_id)
```
`confirmed_vv[doc]` (B22) = per-peer maximum of `decodeImportBlobMeta(update).partialEndVersionVector` over `kind = 1` OP_DELTA entries with `seq <= covers_seq` (kind 2 proposals are not Loro updates and are skipped); the index doc (doc_id all zero) is a doc like any other; a doc with no kind-1 entry is omitted. The checkpoint vector gives `confirmed_vv` directly (`checkpoint.confirmed_vv`) because its placeholder updates carry no Loro metadata. Trigger (E7.2): every WRITE+ client evaluates the ADR-01 trigger after applying each OP_BATCH or OP_FANOUT. Election (03 2.3.1, E7.1): ADMIN if online, else the online WRITE peer with the lowest `cap_id`; "online" means this client plus every cap whose EPHEMERAL it received in the last 10 s; others wait a uniform 2,000 to 5,000 ms jitter from RandomPort and then commit only if no CHECKPOINT_COMMIT arrived; the relay's CAS resolves the rest. ATTEST/DISPUTE (B6): the relay requires `frame.cap_id == socket.cap_id`, verifies the signature under that socket's `certs[0].subject_pub`, and counts distinct `cap_id`s other than `author_cap_id`. Upload `PUT /v1/rooms/{room}/checkpoints/{checkpoint_id_b64u}` (5.15), then CHECKPOINT_COMMIT. Relay CAS: role WRITE+, not revoked, `prev_checkpoint_id == active` (16 zero bytes for the first), `covers_seq <= head_seq`, `covers_chain_hash == chain_hash[covers_seq]`, blob present with matching length and SHA-256, signature valid; else `ERROR 6 CAS_CONFLICT`. ADMIN commits are VERIFIED at once; others PROVISIONAL until one more distinct WRITE/ADMIN attest (ADR-15). The author applies every buffered entry through `covers_seq` before it reads `confirmed_vv` at exactly `covers_seq`; an attester rebuilds `confirmed_vv` at exactly `covers_seq` whatever order its entries were confirmed in, and sends no verdict when the relay does not serve the blob (a status other than 200, or no answer) or when it cannot rebuild that point (below what its restart or checkpoint join holds); only a blob that fails its checks, or a state that does not match, is a DISPUTE. DISPUTE from an ADMIN, or from 2 distinct WRITE peers, rolls `active` back to `prev` (status ROLLED_BACK) and flags the author in an alert. Pruning: ops with `seq <= covers_seq` are deleted only 24 h after VERIFIED, keeping the previous VERIFIED checkpoint 24 h too; with no VERIFIED checkpoint, ops are kept (no time limit in v0.1). Joiners verify signature, SHA-256, commit, AEAD before import, and treat a checkpoint as one more update (02 1.6: import cannot remove local ops; authors resend unconfirmed ops).

### 5.12 Attachments

Chunking (B17): `n = ceil(max(len, 1) / 1,048,576)` chunks; `is_final = 1` only for chunk `n - 1`. Non-final chunks carry exactly 1,048,576 plaintext bytes, unpadded. The final chunk carries the remaining 1..1,048,576 bytes (0 only for an empty file), then `0x80`, then zeros up to `ceil((r + 1) / 4096) * 4096` bytes, where `r` is its plaintext length (a 4,096-byte final chunk becomes 8,192 bytes). Unpad strips trailing zeros and the `0x80`; the manifest's plaintext length must match. `CEK` 32 B random per blob, `blob_id` 16 B random. Chunk `i`: nonce `= 0x00000000 || u64(i)`, AAD `= "obre1-blob-v1" || room_id || blob_id || u64(i) || u8(is_final)`, AES-256-GCM (WebCrypto). Object = concatenation of chunk ciphertexts. `root_hash = SHA256(concat)`. Download path verifies HTTP status, `Content-Length == expected`, every chunk tag, `root_hash`, then BLAKE3 of plaintext against the manifest before any `DiskPort.process` (KILL-10 CAS poisoning). Dedup by `BLAKE3(key=K_dedup, plaintext)` lookup in index `blobs` (ADR-14). Size cap per blob 200 MiB, per room 2 GiB (relay config).

### 5.13 Share link and fragment

`https://mp-share.abhaymettu.com/r/<room_id_b64u>#v1.<b64url(role u8 || epoch u32 || K_epoch 32 || link_seed 32 || admin_pub 32 || chain_len u8 || certs)>` (no padding characters; a v0.1 link with one cert is 325 bytes, 434 chars after `v1.`). `epoch` and `K_epoch` are the room's current epoch and key when the link is made or re-wrapped; the link cert's `min_epoch` stays the epoch it was issued in (vector: epoch 1, `min_epoch` 0). Members of Obsidian receive the same link; the plugin registers `obsidian://multiplayer?open=<url-encoded https link>` and parses the fragment locally. Guest bootstrap: parse, import keys into closure scope, `history.replaceState(null, "", location.pathname)` before any network request or render. Keys never go to localStorage, cookies or IndexedDB. One tab-scoped exception (0.2.4): the opened link (a single-use link after its one claim), the chosen name and a pending claim nonce are kept in `sessionStorage` under `obmp:<path>` for this tab only, so a reload, Back, Forward or an iOS background-tab discard in the same tab returns the same person without a second claim; another tab never sees them, closing the tab drops them, and Leave, `REVOKED` and `KEY_REJECTED` clear them.

### 5.14 Disk-peer identities and stamps

```
H64(x)        = u64 from the first 8 bytes of BLAKE3-256(x), big-endian, top bit cleared
canon_fr(F)   = canon_vv layout over frontier ids (peer u64 || counter u32), sorted by peer then counter
ingest peer   = H64("obmp-ingest-v1" || doc_id || canon_fr(base) || BLAKE3-256(disk bytes) || u16(ALGO))     ALGO = 1
repair peer   = H64("obmp-repair-v1" || doc_id || canon_fr(frontiers(B1)) || canon_fr(F_s))
redelete peer = H64("obmp-redelete-v1" || doc_id || u64(repair_peer) || u32(repair_counter_start) || u64(delete_peer) || u32(delete_counter_start))
file_tag      = HMAC(K_dedup, "obre1-file-tag-v1" || doc_id)[0..16]
StampRecord   = device_tag 16 || file_tag 16 || slot u8 (0..3) || nonce 24 || u32(len) || ct_tag
                plaintext = doc_id 16 || H128(bytes) 16 || canon_fr(frontiers); key K_meta[e];
                AAD = "obre1-stamp-v1" || room_id || u32(epoch) || device_tag || file_tag || u8(slot)
```
`device_tag` = 16 random bytes per (device, share), KeyPort. Relay keeps the newest record per `(device_tag, file_tag, slot)`; cap 64 device tags and 20,000 file tags per room (a STAMP_PUT past either cap gets `ERROR 12 QUOTA_EXCEEDED`, socket stays open); WRITE+ may put; web guests never put stamps. Self-verification: ADR-13.

### 5.15 HTTP endpoints (relay)

| Method and path | Role | Purpose |
|---|---|---|
| `POST /v1/rooms` | none (body signed by `admin_pub`) | create: body `room_id 32 || admin_pub 32 || Ed25519(admin, "obre1-room-create-v1" || room_id || admin_pub)`; 409 if it exists |
| `PUT /v1/rooms/{room}/checkpoints/{id}` | WRITE+ | upload checkpoint blob (`application/octet-stream`), <= 64 MiB, streamed to disk; 201 `{}`; 409 if the id exists; 413 over 64 MiB; 507 with body `{"error":"QUOTA_EXCEEDED"}` over room storage. An uploaded blob with no CHECKPOINT_COMMIT within 1 h is deleted |
| `GET /v1/rooms/{room}/checkpoints/{id}` | READ+ | 200 `application/octet-stream` with `Content-Length`; 404 unknown |
| `POST /v1/rooms/{room}/blobs/presign-put` | WRITE+ | request `{"blob_id":"<b64u 16 B, client random>","size":N}`; 200 `{"url":"/v1/blob/<room>/<blob_id>?exp=<unix s>&sig=<b64u>","exp":N}` with `exp` = relay time + 300 s; `size` is the ciphertext length the PUT will carry; 413 over 200 MiB; 507 over room storage; 409 if the blob exists |
| `POST /v1/rooms/{room}/blobs/presign-get` | READ+ | request `{"blob_id":"..."}`; 200 same shape; 404 unknown |
| `PUT`/`GET /v1/blob/{room}/{blob_id}?exp=&sig=` | signed URL (relay-private HMAC, opaque to clients) | streamed `tokio::fs` I/O; PUT 201 and must match the presigned `size`; GET 200 octet-stream; 403 bad or expired URL |
| `PUT /v1/rooms/{room}/box/{lookup}` | WRITE+ | B5 single-use edit-link box: body exactly 108 B of ciphertext under a 16 B b64u lookup key; 201; 409 if the lookup exists (first write wins). Unclaimed boxes are deleted 24 h after the put |
| `POST /v1/box/{lookup}` | none (the lookup key is the capability) | claim by nonce (0.2.4, P1-7): body exactly the client's 16 random nonce bytes, `Content-Type: application/octet-stream`, else 400. The first POST claims the box for that nonce: 200 octet-stream box. The same nonce gets the same bytes again for 10 min after the claim (a lost response, a reloaded tab); another nonce, a GET, or the same nonce after 10 min: 404 `{"error":"LINK_SPENT"}`. Clients claim with POST and retry once with the same nonce on a network failure; a relay answering 405 (no POST route) is claimed with GET |
| `GET /v1/box/{lookup}` | none | 0.2.3 claim: 200 octet-stream box, burned in the same transaction; 404 `{"error":"LINK_SPENT"}` if it was claimed (by GET or by nonce) or never written |
| `GET /v1/health` | none | `{"ok":true,"version":"..."}`, no room data |

Auth headers (B10): `X-OBRE1-Chain: b64url(chain_len || certs)`, `X-OBRE1-Content-SHA256: b64url(SHA256(body))` (required; SHA256 of the empty string for GET), `Authorization: OBRE1 <b64url(cap_id)>.<ts decimal>.<b64url(sig)>`, `sig = Ed25519(certs[0].subject_pub, "obre1-http-v1" || METHOD || 0x00 || path || 0x00 || u64(ts) || content_sha256)`. `METHOD` uppercase ASCII; `path` is the raw request-target path exactly as the route template with b64url segments, no query string, no `%`, no trailing slash (authenticated routes with a query or `%`: 400); `ts` canonical decimal (no sign, no leading zeros); the `Authorization` cap_id must equal `certs[0].cap_id`. The relay verifies chain, signature, role and ts before reading the body, then hashes while streaming and aborts with 400 on a hash mismatch (the partial file is deleted). Accept `|ts - now| <= 300 s`; remember `(cap_id, ts, sig)` 600 s to refuse replays. Status mapping (B11): bad signature, stale ts or replay 401; role or revoked 403; unknown room 404. Vectors: `http.post_presign_put`, `http.get_checkpoint`, `http.put_checkpoint`. CORS: allow origin `https://mp-share.abhaymettu.com` and `app://obsidian.md`, `capacitor://localhost`, `http://localhost` only.

### 5.16 Error codes

Relay `ERROR.code`: 1 WS_CAPABILITY_DENIED, 2 AUTH_FAILED, 3 FRAME_TOO_LARGE, 4 RATE_LIMITED, 5 BAD_FRAME, 6 CAS_CONFLICT, 7 REVOKED, 8 EPOCH_STALE, 9 ROOM_NOT_FOUND, 10 ANCHOR_PRUNED, 11 UNSUPPORTED_VERSION, 12 QUOTA_EXCEEDED. Client alerts: ERR_RELAY_EQUIVOCATION, ERR_RELAY_ROLLBACK, ERR_UNAUTHORIZED_WRITER, ERR_SIG_INVALID, ERR_COMMIT_MISMATCH, ERR_DECODE_QUARANTINED, ERR_CSPRNG_FAULT (warning), ERR_MASS_DELETE, ERR_OSCILLATION, ERR_DOUBLE_IMPORT.

Mapping (B25): failed chain, proof, op, record or checkpoint signature: 2. Codes 2, 3, 5, 7 and 11 close the socket after the ERROR frame; 1, 4, 6, 8, 9, 10 and 12 keep it open, except that a socket opened on a room the relay does not hold gets ERROR 9 and then Close before any AUTH_CHALLENGE. Client handling (P1-9): 9 detaches with alert `ROOM_NOT_FOUND` and 11 (or a frame whose `version` or `suite` the client does not speak) detaches with alert `UNSUPPORTED_VERSION`; neither reconnects. 12 raises one `QUOTA_EXCEEDED` alert until an OP_ACK arrives again; the refused ops stay in the outbox. `RATE_LIMITED` drops the frame that exceeded the bucket.

### 5.17 Limits (relay config defaults)

Pre-auth frame 4 KiB; auth timeout 10 s; an authenticated socket with no frame for 90 s is closed (clients PING every 25 s; 90 s leaves room for a hidden tab's throttled timers and stays under a 100 s proxy idle); OP body 1,049,600 B; EPHEMERAL body exactly 184 B; 60 OP/s and 30 EPHEMERAL/s token buckets per socket (burst 120 / 60); 20 sockets per room per client IP pre-auth (E5: the client IP is `CF-Connecting-IP` when the TCP peer is loopback, else the peer address; kept in RAM only; one shared bucket when absent); 256 open sockets per room; checkpoint 64 MiB; blob 200 MiB; room storage 2 GiB (writes past it get 507 or `ERROR 12`, nothing is evicted); token buckets refill continuously at the stated rate; unauthenticated garbage closes the socket after the first bad frame.

### 5.18 Relay storage (SQLite WAL)

```sql
rooms(room_id BLOB PRIMARY KEY, admin_pub BLOB NOT NULL, cur_epoch INTEGER NOT NULL, head_seq INTEGER NOT NULL,
      head_hash BLOB NOT NULL, active_ckpt BLOB, created_ms INTEGER NOT NULL)
log(room_id BLOB, seq INTEGER, epoch INTEGER, entry_type INTEGER, op_id BLOB, cap_id BLOB, chain_hash BLOB,
    ts_ms INTEGER, entry BLOB, PRIMARY KEY(room_id, seq)) WITHOUT ROWID
op_ids(room_id BLOB, op_id BLOB, seq INTEGER, PRIMARY KEY(room_id, op_id)) WITHOUT ROWID
revoked(room_id BLOB, cap_id BLOB, at_seq INTEGER, PRIMARY KEY(room_id, cap_id))
checkpoints(room_id BLOB, ckpt_id BLOB, prev BLOB, epoch INTEGER, covers_seq INTEGER, header BLOB, sig BLOB,
            status INTEGER, verified_ms INTEGER, author_cap BLOB, PRIMARY KEY(room_id, ckpt_id))
attests(room_id BLOB, ckpt_id BLOB, cap_id BLOB, kind INTEGER /* 1 attest, 2 dispute */, PRIMARY KEY(room_id, ckpt_id, cap_id))
caps(room_id BLOB, cap_id BLOB, chain BLOB NOT NULL, first_seq INTEGER, PRIMARY KEY(room_id, cap_id)) WITHOUT ROWID
stamps(room_id BLOB, device_tag BLOB, file_tag BLOB, slot INTEGER, record BLOB, PRIMARY KEY(room_id, device_tag, file_tag, slot)) WITHOUT ROWID
blobs(room_id BLOB, blob_id BLOB, size INTEGER, created_ms INTEGER, PRIMARY KEY(room_id, blob_id))
boxes(lookup BLOB PRIMARY KEY, room_id BLOB NOT NULL, body BLOB NOT NULL, created_ms INTEGER NOT NULL, claim_nonce BLOB, claimed_ms INTEGER) WITHOUT ROWID
```
`caps` is filled on every successful AUTH (B2); the relay never edits a chain. Append, seq assignment, `op_ids` dedup and head update happen in one transaction; fan-out after commit. Per room a single `tokio` task (actor) owns ordering. No plaintext, no paths, no names, no IPs in logs (log `room_id` as its first 4 bytes hex only).

### 5.19 Cert distribution, encodings, decode guards

- CAP_CERTS (B2): per socket the relay remembers which `cap_id`s it has sent. Before any OP_BATCH or OP_FANOUT holding an entry whose `cap_id` the socket has not been sent, it sends CAP_CERTS with those caps' chains from `caps`. CAP_QUERY returns the named chains (unknown ids are left out); `n = 0` returns every non-revoked cap. Clients verify every chain against their own `admin_pub` (5.3), so the relay cannot forge one; an entry whose `cap_id` has no valid chain is dropped with ERR_UNAUTHORIZED_WRITER. Revoked caps arrive through EPOCH_ROTATE only. Vectors: `frames.CAP_CERTS`, `frames.CAP_QUERY_bob`, `frames.CAP_QUERY_all`.
- base64url (B26): encoders emit RFC 4648 section 5 without `=`; decoders reject `=`, whitespace, bytes outside the alphabet and non-zero trailing bits. Ids compare as decoded bytes.
- Decode guards (E3): before import, refuse a Loro blob whose encoded length exceeds 1,049,600 B or whose `decodeImportBlobMeta(...).changeNum` exceeds 1,000,000 (ERR_DECODE_QUARANTINED); then import in the Worker under the 300 ms watchdog and the 4.3 memory budget. The header bounds (`IMPORT_BOUNDS`, `doc/inspect.ts`) also refuse a version vector of more than 16,384 peers (3x a doc at `ONE_SHOT_BUDGET`, 6.4, plus its people and agents), a `changeNum` above the header's op span (each encoded change advances at least one counter: the loro#1349 shape), and an op span above `max(1,048,576, 64 x encoded bytes)`. The span floor exists because a delete encodes its whole span in a few bytes (1,000,000 chars in about 110 B) and a snapshot compresses repetitive text (100,000 chars in 1,065 B); 64 ops per byte is 2.2x the densest honest shape measured above it (`fuzz-loro-import`, `import-bounds-honest`).

---

## 6. Disk-as-a-Peer (02 section 2, made executable)

### 6.1 Shadow record (StorePort `shadow`, key `doc_id`)

`{nodeId, path, F_w (Frontiers), H_w (16 B), size, mtimeNs, gen, ring: [(H128, Frontiers)] x 16, draft?: bytes, oneShotPeers: number}`. Never in the vault.

### 6.2 State machine

States CLEAN, BEHIND, SETTLING, HOLD, INGEST, FLUSH, DRAFT, DETACHED and the transition table of 02 2.4 are normative as written there, with these constants: `SETTLE_MS = 300`, `HOLD_MAX = 10 s` (60 s in dual-channel mode), `FLUSH_MS = 1000`, `FLUSH_MAX = 5000`, ring 16, stat prefilter granularity 2 s (FAT/exFAT) else 1 s. Classification is by content hash only. Cold start runs the table once per file with a synthetic event after `SYNC_DONE` (ADR-19).

### 6.3 Flush

02 2.5 verbatim: write-ahead stamp, ring push, `DiskPort.process(path, H_w, bytes)` (Obsidian `Vault.process` with the hash compare inside the callback), `gen` tokens. Open files are never written by flush: they receive remote ops through the CM6 binding and Obsidian's own save persists them (01 V3).

### 6.4 Ingest

02 2.6 verbatim: valid UTF-8 or blob; split frontmatter; `selectBase` (02 2.8 table); `forkAt(base)`; `setPeerId(ingest peer)` (5.14); diff `ALGO = 1` (line histogram anchors, then Myers on Unicode scalar values per hunk, `D_MAX = 4096`, ties to the earliest position, absorb runs < 3 scalars, splices applied end to start in one commit, no wall-clock timeouts); commit message `{kind:"disk", base, result, algo}` with no timestamp; import into the main doc; publish stamp. Budget: above `ONE_SHOT_BUDGET = 5000` one-shot peers in a doc, use the device's stable disk peer for that doc.

### 6.5 Stamps and HOLD

02 2.7 with ADR-13 transport. A device publishes a stamp before every flush and after every ingest.

### 6.6 Repair and mapped re-delete (KA13)

02 2.9 verbatim, plus: the repair commit message records restored spans as `[(orig_peer, orig_counter_start, len, copy_peer, copy_counter_start)]`. A device importing a delete concurrent with repair `R` that covers original ids inside a restored span issues one derived delete of the mapped copy ids under the redelete peer (5.14). An insert anchored inside a restored span raises ERR_DOUBLE_IMPORT for the file. Before pushing an ingest batch created while the relay was unreachable, the device pulls and runs detection; redundant unpushed batches are dropped locally and later edits replayed onto `F_s`.

### 6.7 Oscillation governor

02 2.13: last 8 ingest result hashes per file; a repeat with another device's ingest between doubles the settle delay from 2 s to max 300 s and notifies; after 6 doublings DETACHED (ERR_OSCILLATION); reset after 10 min quiet.

### 6.8 Crash and materialization guards (FM-05, KILL-10)

1. Write intent: before `DiskPort.process`, put `{path, H_expected, gen, state: "WRITING"}` in StorePort `intent`; delete after success. On boot, an intent with state WRITING means a torn write: compare disk bytes with `project(F_w)`; on mismatch restore from the CRDT through `process` (never ingest the torn bytes, never emit deletes), torn bytes go to the attic.
2. Materialization gate: a tree node whose file doc has an empty version vector is not written to disk; a placeholder never appears; "Synced" status for a file requires its doc to be hydrated with a non-empty version vector. The plugin never writes 0 bytes over a non-empty file unless the doc's projection is empty and its version vector is non-empty.
3. Attachment downloads stage in memory or a temp path and are verified (5.12) before replacing anything.
4. Attic: StorePort `attic`, content-addressed by BLAKE3, kept 30 days, capped 256 MiB per vault (oldest out).

### 6.9 Unknown base

02 2.10: adopt if `H(D) == H(project(head))`, else adopt a matching stamp, else write `<name> (conflict <device> <YYYYMMDDHHMM>).md` beside the head projection and attic the bytes. Never a two-way diff against the head.

### 6.10 Dual-channel mode (FM-01, ADR-17)

02 2.14 (0.2, P0-5): the plugin reads Obsidian Sync's settings (core plugin enabled, a remote vault connected, no excluded folder holding the share root) and turns dual-channel mode on for that share (`ShareHandle.setDual`). No canary file is written: Sync skips dot-files, so the 0.1.x `.obmp-canary-<16 hex>.md` never crossed. A legacy canary found at boot is trashed; a foreign one still turns dual mode on (another channel copied it). In it: backward exact matches are stale, `HOLD_MAX = 60 s`, ingest drops hunks the head already contains identically. One notice per vault, ever (0.2.5): "Obsidian Sync also syncs a shared folder. Exclude it in Sync settings for the cleanest result." with Open Sync settings and Dismiss, closing by itself after 8 s. The first share Sync covers, by the plugin's check or a `DUAL_CHANNEL` alert, shows it; `syncNoticeShown: true` is saved to `data.json` before it shows, so a relaunch, another share or a later alert never shows another. While Sync covers a share, the plugin's settings tab keeps one Obsidian Sync row with the same words, opening Sync settings. Dual-channel mode never depends on the notice. Canary files are hidden from the share tree and never synced as content.

---

## 7. Structured types and tree

### 7.1 Frontmatter (ADR-22, FM-04)

02 3.2 verbatim: `fm` map of top-level key to `{raw, ord, list?}`; writer-side validation (each `raw` parses alone as a one-key block mapping, strict YAML 1.2, no anchors, aliases, tags, directives); opaque mode for flow-style, JSON, anchors; set-typed keys `tags`, `aliases`, `cssclasses` dedup at projection, first occurrence wins; LWW per scalar entry; invalid YAML never enters the CRDT (DRAFT). Never `processFrontMatter`. In the editor, the frontmatter region is a projection; while it does not parse it is a local draft and is not sent. The Linter `modified_at` write is an ordinary single-entry change.

### 7.2 Canvas, 7.3 Bases

02 3.3 and 3.4: maps keyed by stable node/edge/view ids, per-field LWW, projection emits canonical JSON (Canvas) or YAML (Bases) and is skipped when the semantic hash equals the disk's (D8). Edges whose endpoint is deleted are not projected (I8).

### 7.4 Tree (FM-03, FM-11)

02 3.5: `LoroTree`, node meta `{name, kind, doc_id | blob ref}`, cycles ignored by the engine; sibling collision under the device comparison key (NFC + case fold when `DiskPort.caseInsensitive`) keeps the lowest `(lamport, peer)` creation id, others project as `<name> (<6 hex of node id>).<ext>`; illegal characters (`DiskPort.illegalChars`, Windows set `<>:"/\|?*` and NUL) escaped as `%XX`; delete is a move under the per-share trash node kept 30 days; edit beats delete; external delete+create with equal hash in one batch is a move; iCloud evicted stubs are never deletes; mass-delete guard ADR-06 (ERR_MASS_DELETE, DETACHED, 0 tree deletes sent); remote rename via `DiskPort.rename`, out-of-share backlinks rewritten locally per 01 V4b. Undo of a tree move whose inverse would create a cycle is skipped (counts as one undo step, no throw) before the next text undo (KILL-09).

---

## 8. Obsidian plugin (`packages/plugin`)

- Ports: DiskPort = Vault API only (`Vault.process`, `Vault.rename`, `Vault.trash`, `createBinary`), never `adapter.write` (01 M1); KeyPort = `app.secretStorage` (1.11.4+), fallback `app.saveLocalStorage`; StorePort = IndexedDB `obmp-<vault id>`; Worker from a Blob URL.
- CM6: one static `ViewPlugin` + `Compartment`; file from `editorInfoField`; binding swap by compartment effect; never `updateOptions` per doc (01 E1, E2). Remote changes: minimal CM6 changes from the Loro delta, `addToHistory.of(false)`, `remote.of(true)`, batched per animation frame (C5), mapped `scrollSnapshot()` for changes above the viewport plus a post-measure re-anchor (C4), carets as `Decoration.widget({side})` (C3), clamp to widget edges in Live Preview (C1, C2). A remote unclosed fence affects only the lines the parser re-tokenizes; widgets outside the affected range are not rebuilt (KILL-12).
- Undo: ADR-18. Agent swarm: remote ops from agent peers coalesced at 10 Hz.
- Presence (Okabe-Ito, colour never alone): palette index to colour, shape: 0 orange `#E69F00` circle, 1 sky blue `#56B4E9` square, 2 bluish green `#009E73` triangle, 3 yellow `#F0E442` diamond, 4 blue `#0072B2` pentagon, 5 vermillion `#D55E00` hexagon, 6 reddish purple `#CC79A7` star, 7 black `#000000` (light theme) or `#FFFFFF` (dark theme) cross. Assignment (E7.3): `color_idx = shape = (first byte of SHA256(cap_id)) mod 8`, computed by every peer from the cap_id alone, so all peers agree with no coordination; two caps may share an index, and the initials or `[AI]` badge keeps them distinct. Every caret carries a badge: SVG shape + initials (humans) or `[AI: <name>]` (agents) with `aria-label="<name>, <role>, <shape>"`. Selections use the colour at 25% alpha plus a 1 px underline in the shape's dash pattern. Follow mode and "viewing <file>" chips from Workspace events, never force-loading deferred leaves (W1).
- Share UI: file-menu and folder-menu item "Share live..." opens a modal: role selector (Can view, Can edit), "Copy link", member list with Revoke, "Rotate keys". Copy is short: title "Share live", button "Copy link", status line "Anyone with the link can view" or "can edit". Status bar: "Live", "Catching up", "Offline, saved locally", "Paused: needs you" (DETACHED, click opens the reason).
- Settings: relay URL (default `https://mp-relay.abhaymettu.com`), Share links origin (default `https://mp-share.abhaymettu.com`, written to `data.json` only when changed), display name, initials. `data.json` holds only these fields plus share records `{room_id_b64u, root_path}` and, once the 6.10 notice has shown, `syncNoticeShown: true` (FM-09).
- Mobile: no work in `onload` beyond registration; Worker on first share use; `visibilitychange` and `layout-ready` call `engine.suspend()`/`resume()` (4.4).
- Disclosures in README and manifest description: network use (relay), account not required.

---

## 9. Web Guest (`packages/web-guest`)

- Static Vite build: `index.html`, one JS bundle with SRI, one CSS file, Loro WASM file, no third-party origins. Served by Caddy at `https://mp-share.abhaymettu.com/r/*` (all paths rewrite to `index.html`).
- Headers: `Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src wss://mp-relay.abhaymettu.com https://mp-relay.abhaymettu.com; img-src 'self' blob: data:; font-src 'self'; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin`. Title "Shared note". `'unsafe-inline'` applies to styles only (E6): CM6's style-mod injects `<style>` elements and a static Caddyfile cannot carry a per-response nonce; scripts stay `'self'` only. A Playwright CSP-report assertion (0 violations) runs in the first guest spec. All rendered links get `rel="noreferrer noopener"`.
- Ports: no DiskPort; StorePort = in-memory (nothing persisted); KeyPort = in-memory.
- UI: CM6 editor with Markdown highlighting (no Obsidian Live Preview widgets), file list for folder shares, presence bar with the same badges as 8, READ links mount the editor read-only (`EditorState.readOnly`) and send no OP frames, WRITE links edit. Name prompt on first edit: "Your name" with one "Join" button.
- Local verification: `pnpm --filter web-guest build` then Playwright against Caddy on `127.0.0.1:8790`.

---

## 10. Relay (`relay/`) and hearth deploy

- Crates: `axum 0.8`, `tokio`, `tokio-tungstenite` (via axum ws), `rusqlite` (bundled, WAL, `synchronous=FULL`: an op is on disk before its ack), `ed25519-dalek 2` (`verify_strict`), `sha2`, `hmac`, `base64`, `tower-http` (limits), `tracing`. No AEAD crate is needed on the relay; the conformance test crate (`relay/tests`, dev-dependencies) adds `chacha20poly1305`, `hkdf`, `x25519-dalek`, `blake3`, `aes-gcm` to replay every vector in `contracts/obre1-vectors.json` byte for byte.
- Binary: `obre1-relay --listen 127.0.0.1:8787 --data ~/.local/state/obre1-relay --public-origin https://mp-share.abhaymettu.com` (`--public-origin` is the only CORS origin added beyond the 5.15 list; presigned URLs are relative paths on the relay host). Data dir 0700. Relay secret for signed blob URLs generated on first start into the data dir (0600).
- systemd user unit `obre1-relay.service` (`Restart=on-failure`, `MemoryMax=512M`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=` the data dir). Caddy (static binary in `~/.local/bin/caddy`, user unit `obmp-caddy.service`) on `127.0.0.1:8790`: host `mp-share.abhaymettu.com` serves `~/.local/share/obmp/guest/` with section 9 headers; host `mp-relay.abhaymettu.com` reverse-proxies to `127.0.0.1:8787` (WebSocket upgrade passthrough). Tunnel `~/.config/hearth-tunnels/obmp.yml` with both hostnames to `http://127.0.0.1:8790`, run by the existing `hearth-tunnel@obmp.service` template. BUILD-2 creates the two DNS routes (`cloudflared tunnel route dns <tunnel> mp-relay.abhaymettu.com`, same for `mp-share`) as part of the hearth deploy Abhay asked for (brief, 2026-11-29 16:47 PST); no link is posted or sent to anyone by any lane.
- Backups: nightly rusqlite online backup API into the data dir `backups/` (keep 7). Restore: stop the unit, copy a backup over `relay.db`, start; clients then see a rollback and use 5.6 step 6 Rejoin.

---

## 11. Plugin-vs-Core and Cloudflare Durable Objects blueprint

Core slot: `@obsidian-mp/core` is the engine of 01 5.2 with ports. Obsidian Core would replace DiskPort with its internal file lifecycle (no hash ledger), TransportPort with Sync servers, IdentityPort with the Obsidian account, and wrap per-space keys under the user's Sync key for recovery; editor binding, presence and the kill suite carry over unchanged. Five asks (01 5.3): A1 write origin on `modify` and `DataWriteOptions.origin`; A2 note lifecycle hook before editor reload; A3 editor history provider used by keymap, Vim, mobile toolbar and command palette; A4 Sync path exclusion with a Sync-owned confirmation; A5 mobile background wake. Each removes one grade-B row of 01 5.1 (A1, A2: disk reconciliation and Properties capture; A3: Vim and toolbar undo; A4: Sync coexistence; A5: mobile catch-up).

Cloudflare topology (same OBRE-1 bytes, no client change): Worker router at `/v1/ws` and `/v1/rooms/*` maps `room_id` to one SQLite-backed Durable Object (`idFromName(room_id_b64u)`); the DO holds the section 5.18 tables in its SQLite storage, accepts WebSockets with the Hibernation API (`acceptWebSocket`, no `setInterval`, no pending promises while idle), coalesces log appends for up to 500 ms or 10 entries into one row write (each row holds a batch of SequencedEntries; seq assignment stays per entry), sends EPHEMERAL in memory only, and stores checkpoints and blobs in R2 with presigned URLs (zero egress). Costs from 03 3.2: $5.00/mo at 100 rooms, about $215/mo at 10,000 rooms with batching. The Rust relay and the DO pass the same `relay/tests` conformance suite pointed at a URL (`OBRE1_RELAY_URL`).

---

## 12. Executable traceability matrix

| FM | Sev | Defence (section) | Package | KILL | Test file (owner) |
|---|---|---|---|---|---|
| FM-01 Sync dual-writer storm | P0 | 6.5, 6.10, ADR-17, stamps 5.14 | core | KILL-01 | `tests/kill-suite/core/kill-01-dual-writer.test.ts` (B1) |
| FM-02 echo, offset drift, surrogates, CRLF | P0 | 6.3, 6.4 ALGO=1, round trip I3 | core | KILL-01 | same file, plus `packages/core/test/diff-algo1.test.ts` (B1) |
| FM-03 Git wipe, zombies, rename modal | P0 | ADR-06, ADR-19, 7.4, 8 DiskPort | core, plugin | KILL-08 | `tests/kill-suite/core/kill-08-git-zombie-rename.test.ts` (B1); `tests/kill-suite/e2e/kill-08-no-modal.spec.ts` (B3) |
| FM-04 YAML/canvas/base | P0 | 7.1 to 7.3, ADR-22 | core | KILL-04 | `tests/kill-suite/core/kill-04-structured.test.ts` (B1) |
| FM-05 crash, 0-byte, CAS poisoning | P0 | 6.8, 5.12 | core, relay | KILL-10 | `tests/kill-suite/core/kill-10-crash-cas.test.ts` (B1); `relay/tests/blob_integrity.rs` (B2) |
| FM-06 compaction vs offline peer | P0 | ADR-01, ADR-02, ADR-05, 5.11 | core, relay | KILL-02 | `tests/kill-suite/core/kill-02-offline-compaction.test.ts` incl. 02c (B1); `relay/tests/checkpoint_cas.rs` (B2) |
| FM-07 equivocation, rollback, polyglot | P0 | 5.6, 5.7, 5.8, 5.11, CTX | core, relay | KILL-03 | `tests/kill-suite/core/kill-03-byzantine-relay.test.ts` (B1, ByzRelay); `relay/tests/chain_rollback.rs` (B2) |
| FM-08 revoked keys, backdating, guest escalation | P0 | 5.3, ADR-08, ADR-09, 5.10 | core, relay, web-guest | KILL-06 | `tests/kill-suite/core/kill-06-revocation.test.ts` (B1); `relay/tests/revocation.rs` (B2); `tests/kill-suite/e2e/kill-06-guest-readonly.spec.ts` (B3) |
| FM-09 nonce collision via `.obsidian` | P0 | 5.5, ADR-07, 8 data.json rule | core, plugin | KILL-07 | `tests/kill-suite/core/kill-07-nonce.test.ts` (B1); `tests/kill-suite/e2e/kill-07-data-json.spec.ts` (B3) |
| FM-10 bloat, WASM Jetsam | P1 | 4.3, ADR-03, ADR-04 | core | KILL-05 | `tests/kill-suite/core/kill-05-memory.test.ts` (B1) |
| FM-11 move cycles, undo wedge, case folding | P1 | 7.4 | core | KILL-09 | `tests/kill-suite/core/kill-09-tree-case.test.ts` (B1) |
| FM-12 DoS, RLE bomb, `#key` leak | P1 | 5.17, 4.3 item 5, 5.13, 9 | relay, core, web-guest | KILL-11 | `relay/tests/dos_limits.rs` (B2); `tests/kill-suite/core/kill-11-decode-bomb.test.ts` (B1); `tests/kill-suite/e2e/kill-11-guest-key.spec.ts` (B3) |
| FM-13 zombie socket, closed IDB | P1 | 4.4 | core, plugin | KILL-12 | `tests/kill-suite/core/kill-12-sync-lifecycle.test.ts` (B1: fake clock, blackholed socket, failing StorePort; 1,500 ms probe, reconnect, `InvalidStateError` handled with 0 unhandled rejections, edit syncs within 2.5 s fake time after `visible`); `tests/kill-suite/e2e/kill-12-ux-torture.spec.ts` (B3) |
| FM-14 undo, scroll, fence, 20 agents | P1 | ADR-18, 8 CM6 | plugin | KILL-12 | same file (B3) |
| FM-15 interleaving | P2 | Loro Fugue | core | KILL-12 | same file (B3), plus `packages/core/test/fugue.test.ts` (B1) |

KILL to defence: KILL-01 (FM-01, FM-02), KILL-02 (FM-06; 02c trim path), KILL-03 (FM-07), KILL-04 (FM-04), KILL-05 (FM-10), KILL-06 (FM-08), KILL-07 (FM-09), KILL-08 (FM-03), KILL-09 (FM-11), KILL-10 (FM-05), KILL-11 (FM-12), KILL-12 (FM-13, FM-14, FM-15).

Known-answer cases 02 5.4: KA1..KA14 in `tests/kill-suite/core/ka-01..ka-14.test.ts` (B1); KA13 mapped re-delete must give 0 of 300 wrong (111 of 300 without it, null arm required). Null arms of 02 5.5 run as mutants in `tests/kill-suite/core/mutants.test.ts` and each must fail.

Test-parameter overrides inside KILL scenarios, all others exactly as 04 section 3: KILL-02 `COMPACTION_THRESHOLD = 1000` is a test parameter; KILL-02 Carol expects 0 conflict files, both sides' text (ADR-05) and 0 ERR_RELAY_EQUIVOCATION on every peer during her rejoin (B4; `relay/tests/checkpoint_cas.rs` also asserts that after pruning, a resent op whose parents were pruned is sequenced), 02c expects ANCHOR_PRUNED then disk-peer rejoin with 0 bytes lost; KILL-05 wire bound <= 256 KiB and no shallow snapshot (ADR-02, ADR-03); KILL-06 `403 WS_CAPABILITY_DENIED` means `ERROR` code 1, and KILL-06 (core and `relay/tests/revocation.rs`) adds: NEG-07 foreign leaf under a valid ADMIN cert rejected, Mallory's self-issued cert rejected, a back-dated epoch-0 op after the rotate gets `ERROR 8` at the relay and, injected straight into Bob, is rejected by the ADR-08 `server_seq` rule, and a `cap_id` with no resolvable chain gives ERR_UNAUTHORIZED_WRITER; KILL-03 adds NEG-08 (forged presence from a READ cap raises no alert); KILL-08 threshold per ADR-06; KILL-11 frame caps per ADR-16 and 5.1 body caps (bot frames of 10 MiB exceed every cap; `dos_limits.rs` keeps 04's 50 connections streaming 10 MiB frames with honest-peer p99 < 25 ms), and the guest fixture (C6) is a valid `#v1.` fragment whose `K_epoch` is the 32 bytes `ASCII("TOP_SECRET_KEY_999") || 14 zero bytes`; the spec first asserts the page reached the live state, then searches every request URL, header and body for the literal, its hex, its base64url and the whole fragment string. KILL-12 (C5): p95 frame time <= 16.7 ms exactly as 04; Live Preview, scroll and fence sub-assertions run in Obsidian (Electron/Chromium); the zombie-socket and closed-IDB sub-cases also run on the guest build in Playwright WebKit.

---

## 13. Golden test vectors

`contracts/obre1-vectors.json` sections: `inputs`, `kdf` (room_id, K_epoch0, epoch0 and epoch1 subkeys, K_nonce), `padding`, `identities`, `capcert` (Bob WRITE 223 B, link READ), `auth` (challenge and response frames, proof sig), `op_delta` (two ops: padded length, nonce, AAD, ct, t_commit, sig, body, op_hash, frame), `chain` (c1, c2, OP_BATCH frame), `ephemeral`, `epoch_rotate` (wrap keys and entries for Bob and the link, prev_key_box, 484 B record, frame), `checkpoint` (fingerprint, digest, blob, 213 B header, author and attest sigs), `attachment` (chunk 0 nonce, AAD, ciphertext hash, dedup key), `fragment` (link and URL), `peer_ids` (ingest, repair, redelete peers, stamp hash, file tag), `hedged_nonce` (inputs and output of every hedged nonce, 5.5), `stamp` (device tag, plaintext, AAD, StampRecord, STAMP_PUT frame), `room_create` (`POST /v1/rooms` body), `http` (POST presign-put, GET and PUT checkpoint, each with content hash and `Authorization` value), `fixed_seeds` (every seed the generator used), `literals` (placeholder strings, timestamps, request ids, defaults, relay- and client-chosen values), `frames` (AUTH_OK, PING, PONG, ERROR, SYNC_REQ, SYNC_CHECKPOINT, SYNC_DONE, CAP_CERTS, OP_ACK, OP_FANOUT, CAP_QUERY, CHECKPOINT_COMMIT, ATTEST, DISPUTE, STATUS, STAMP_FANOUT), `negative_bytes`, `negative` (NEG-01..NEG-06 mutations with expected errors); agent errata E-A1 and E-A3 add `capcert.agent_*`, `checkpoint.agent_frames_denied`, `checkpoint.agent_attest_not_counted`, `peer_ids.bound`, `negative_agent_bytes` and `negative_agent` (NEG-13..NEG-23), kept apart from `negative` so the NEG-01a..NEG-12 replay lists stay exact. Inputs named `fixed(x)` are `SHA256("obre1-vector-seed:" || x)`; Loro update bytes are opaque placeholders (the vectors test crypto and framing, not Loro).

Gates (A1): BUILD-1 `packages/core/test/vectors.test.ts` reproduces every byte from `inputs` + `fixed_seeds` + `literals` with production code paths (no reuse of `gen.mjs`); values under `literals.relay_chosen` and `literals.client_chosen` are taken as given; BUILD-2 `relay/tests/vectors.rs` parses and verifies every frame, signature, chain hash and CapCert, and the dev-dependency crypto reproduces AEAD and KDF outputs; both run every `negative` case (NEG-01a..NEG-12) that applies to their side. Cross conformance (D6): BUILD-1's in-memory relay is exported as a WebSocket server (`pnpm --filter @obsidian-mp/kill-suite relay:mem --port N`) and BUILD-2's `relay/tests/conformance.rs` runs against it (`OBRE1_RELAY_URL=ws://127.0.0.1:N`) as well as against the Rust binary; BUILD-1's honest-relay scenarios also run against the Rust binary once it is on `main`. First integration run: BUILD-3's `tests/kill-suite/e2e/live-two-peer.spec.ts` against the real relay binary.

---

## 14. Build split, order, done

Three Stage-3 lanes start together (briefs in `stage2/`). Order (D3): BUILD-1 merges its skeleton (root workspace, `.gitignore`, `ci.yml`, `packages/core/src/ports.ts` with the 4.1 types) first; then BUILD-1 core and BUILD-2 relay run in parallel; BUILD-3 builds plugin and guest UI on a stub engine that implements 4.1, and every BUILD-3 spec except UI and screenshot work waits for both the `createEngine` merge and the relay merge (BUILD-1 and BUILD-2 tell the driver each merge commit the moment it lands; the driver relays it). CI (D5): the cargo job runs only `if: hashFiles('relay/Cargo.toml') != ''`; the e2e package's `test` script runs the specs that need no Obsidian, and Obsidian specs run under `test:obsidian`. Done for v0.1: all three lanes' acceptance lists green, `pnpm -r test` and `cargo test --manifest-path relay/Cargo.toml` green in CI and `pnpm --filter @obsidian-mp/kill-suite-e2e test:obsidian` green on hearth or the Mac, 12 of 12 KILL scenarios and KA1..KA14 green, live demo: Obsidian desktop driven by Playwright's Electron mode (on hearth with `--ozone-platform=headless`, which has no X server; else on the Mac over `ssh mac` in the Atlas helper session) and a browser guest co-editing one note through `mp-relay` with presence badges visible.

---

## E-A. Agent errata (2026-11-29)

Contract bump P0 of `docs/UNIFIED-SPEC-v0.1.md` (copied in full beside this file). The block below is section 2 of that file, verbatim except for heading numbers (2.1 to 2.9 are E-A1 to E-A9; 2.5.1 and 2.5.2 are E-A5.1 and E-A5.2). Inside it, bare section numbers such as (2.6), (4.3), section 3 or 5.6 and tags such as AINV-06, AKILL-04, D18 refer to `docs/UNIFIED-SPEC-v0.1.md`; `[S x]` refers to this file; `[F ...]`, `[O ...]`, `[C ...]` are that file's council sources. Where an erratum and sections 1 to 14 above disagree, the erratum wins. Golden vectors: `capcert.agent_link_write`, `capcert.agent_link_read`, `capcert.agent_sponsored_by_member`, `checkpoint.agent_frames_denied`, `checkpoint.agent_attest_not_counted` (UNIFIED-SPEC section 7 calls it `ckpt.agent_attest_not_counted`), `peer_ids.bound`, `negative_agent` and `negative_agent_bytes` (NEG-13 to NEG-23) in `contracts/obre1-vectors.json`; the rules as data are under `agent` in `contracts/obre1-v1.json`, and `contracts/gen/contract.py` checks every agent vector against them.


All deltas below land as one driver-approved contract bump before the first public release: `contracts/obre1-v1.json`, regenerated `contracts/obre1-vectors.json`, and a `docs/SPEC.md` errata block "E-A (agent errata, 2026-11-29)". Contract name stays `obre1-v1`: no room exists in public, so no client ever sees the old rule set. Every rule is stateless over the sequenced log, so a late joiner, a checkpoint attester and a live peer reach the same verdict (rejected entries are excluded from `confirmed_vv` [S B22] exactly like `ERR_UNAUTHORIZED_WRITER` entries today).

### E-A1: CapCert `flags` (S 5.3)

Payload layout and sizes unchanged (159 B payload, 223 B cert). Only the meaning of the final `flags u8` before `issuer_pub` changes:

| Bit | Mask | Name | Rule |
|---|---|---|---|
| 0 | `0x01` | `is_link` | unchanged |
| 1 | `0x02` | `is_agent` | new. `is_agent = 1` requires `is_link = 1` and `role in {1, 2, 3}`. v0.1 mints only roles 1 and 3. |
| 2..7 | `0xFC` | reserved | MUST be 0. |

Chain validity additions (relay and client, identical): any cert with `flags & 0xFC != 0` is invalid; `is_agent = 1` with `is_link = 0` or `role = 4` is invalid; `certs[1]` (the issuer in a length-2 chain) MUST have `flags == 0`, so neither a link nor an agent ever issues. Relay: invalid at AUTH = `ERROR 2 AUTH_FAILED` (closes), enforced in `sig::validate_chain` (`relay/src/sig.rs`), not in `CapCert::parse` (which answers `ERROR 5`). Client: `ERR_UNAUTHORIZED_WRITER`, entry not imported.

Sponsored form (D18). A length-2 chain [S 5.3 B1] is also valid when all of these hold:

```
certs[1].issuer_pub == admin_pub          (the sponsor is a direct member, chain length 1 for itself)
certs[1].role == 3  and  certs[1].flags == 0
certs[0].cap_id == SHA-256("obre1-sponsored-cap-v1" || certs[1].cap_id || certs[0].subject_pub)[0..16]
certs[0].issuer_pub == certs[1].subject_pub
certs[0].flags == 0x03                    (is_link, is_agent)
certs[0].role <= certs[1].role
certs[0].expires_at != 0  and  (certs[1].expires_at == 0 or certs[0].expires_at <= certs[1].expires_at)
certs[0].min_epoch >= certs[1].min_epoch
```

The ADMIN-issued form (`certs[1].role == 4`) is unchanged and may also issue agent leaves. Sponsors are WRITE members only: registration writes the policy doc, and the relay and every client refuse `OP_DELTA` from role < 3 (`ERROR 1`, `relay/src/ws.rs:206-207`), so a role-1 or role-2 member could mint keys it can never register. The sponsored `cap_id` is derived, never chosen, so a sponsor cannot reuse another cap's id. Conflicting chains: the relay refuses AUTH with `ERROR 2` when `caps` already holds a different chain for the leaf's `cap_id` (live `INSERT OR IGNORE` in `relay/src/store.rs` keeps the first silently), and a client never replaces an accepted chain for a `cap_id` with a different one (live `sync/room.ts` `caps.set` on `CAP_CERTS` overwrites: fix); the second chain is rejected with `ERR_UNAUTHORIZED_WRITER`. A non-ADMIN member cert issues only agent leaves: a length-2 chain whose `certs[1].role < 4` and whose leaf is not `is_agent` is invalid. A member whose own chain has length 2 (issued by a delegated ADMIN) cannot sponsor in v0.1, because `chain_len` stays 1..2. Cascade: the existing rule "no cert's `cap_id` is in the revoked set" already voids every agent chain that contains a revoked sponsor, so one `EPOCH_ROTATE` revoking Bob closes Bob's sockets and every agent he sponsored (relay closes sockets whose chain contains a revoked `cap_id` within 100 ms [S 5.10]). Rotation wraps skip every cap whose chain contains a revoked `cap_id`.

Live gaps this closes: `relay/src/wire.rs:278-289` parses `flags` and reads only bit 0; `packages/core/src/crypto/obre1.ts:100` checks only `(mid.flags & 1) !== 0`.

Agent key format: an ordinary link fragment [S 5.13] whose leaf cert has `flags = 0x03`. `expires_at` is non-zero (24 h default; options 1 h, 24 h, 7 d, 30 d; sponsored agents may not use Never and never outlive the sponsor's own expiry; ADMIN-issued agents may use Never after an explicit confirm) [C AINV-02, O 2.1]. Fixes `engine.ts:596` (`expiresAt: 0n` hard-coded for links and invites). Expired keys still hold `K_epoch`: an ADMIN device runs one batched `EPOCH_ROTATE` revoking every expired registered agent cap, at most once per hour while any is expired [F 1.2, O D2].

New vectors: `capcert.agent_link_write` (valid, flags `0x03`, role 3, `expires_at` non-zero), `capcert.agent_link_read` (valid, role 1). Sponsored: `capcert.agent_sponsored_by_member` (valid: Bob role 3, agent role 3, expiry inside Bob's). Negative: `NEG-13` agent cert role 4; `NEG-14` agent cert as `certs[1]` issuer; `NEG-15` leaf flags `0x04`; `NEG-16` `is_agent` without `is_link`; `NEG-17` agent sponsored by a link cert (`certs[1].flags = 0x01`); `NEG-18` agent sponsored by a role-1 or role-2 member; `NEG-19` sponsored agent with `expires_at = 0`; `NEG-20` non-agent leaf under a role-3 issuer; `NEG-21` sponsored agent chain whose sponsor `cap_id` is revoked; `NEG-22` sponsored leaf whose `cap_id` is not the derived value; `NEG-23` a second, different chain for an already-accepted `cap_id`.

### E-A2: relay socket state (S 5.4, 5.18)

The relay records `socket.is_agent` from the leaf at AUTH and `socket.sponsor` = `certs[0].issuer_pub` (32 B, present on every chain: the sponsor's member key, or the issuing ADMIN key for a length-1 or ADMIN-issued chain) and stores both with the cap in the `caps` table (new columns `is_agent INTEGER NOT NULL DEFAULT 0`, `sponsor BLOB NULL` (32 B)). They drive 2.3, the rate tiers of AINV-06 and the per-sponsor ceilings of 5.6: agent op bucket shared per sponsor (120 op/s), agent bytes 2 MiB/s per cap, at most 16 agent sockets per sponsor (the 17th AUTH gets `ERROR 12 QUOTA_EXCEEDED`, as a full room does at `relay/src/room.rs:402`). No new frame, no frame byte change.

### E-A3: checkpoint quorum (S 5.11)

`is_agent` caps never send `CHECKPOINT_COMMIT`, `CHECKPOINT_ATTEST` or `CHECKPOINT_DISPUTE`: the relay answers `ERROR 1` and persists nothing, and never issues them a presign for checkpoint upload. So a rogue agent cannot hold `active` with a bogus PROVISIONAL checkpoint or fill storage with bundles. PROVISIONAL to VERIFIED therefore needs an ADMIN commit or one attest (same `keyed_state_digest`) from a distinct person's WRITE or ADMIN cap. Live: `relay/src/room.rs:817` (`role == 4 || count >= 1` counts any WRITE attest). Vector: `checkpoint.agent_frames_denied`.

### E-A4: deterministic client import rules (S 4.3, 5.7)

Applied in the Worker after signature, `t_commit` and AEAD checks and before Loro import, in sequence order, on every client including Web Guest. A rejected entry raises the named alert once per (cap, rule, doc) per minute, is not imported, and is excluded from `confirmed_vv`.

| Rule | Applies to | Reject when | Alert |
|---|---|---|---|
| G0 [F 1.3] | every file doc | `meta.schema` > client max, or `meta.kind` present and unknown: doc is opaque (no project, no ingest, `fileState = BEHIND`). Not a rejection of the entry; the doc is held. Creator writes `meta.kind` and `meta.schema` in the first content commit. | `ERR_NEEDS_NEWER_APP` |
| G0b [F 1.3] | every ClientOp | `0x10` with plaintext `kind` not in {1, 2}, or `0x11` with `kind != 2`; `kind = 2` targeting the index or policy doc (live bypass: `sync/room.ts:387` guards only `kind === 1`, `engine.ts:153` imports every other kind) | `ERR_UNAUTHORIZED_WRITER` |
| AR1 | policy doc (doc id `00 x15 || 01`) | author is `is_agent`; or author is not ADMIN and the entry changes any key outside `agents[X].{cert, sponsor_cap, name, slug, created_at, expires_at, sponsor}` for agent caps X whose registered leaf it issued (2.6); or a non-ADMIN entry deletes or replaces `agents[X]`, or changes `cert`, `sponsor_cap`, `slug`, `created_at` or `expires_at` after creation; or any entry creates `agents[X]` with `expires_at != cert.expires_at`, a `slug` outside `[a-z0-9-]{1,32}`, or a `slug` already registered at that sequence position | `ERR_UNAUTHORIZED_WRITER` |
| AR2 | `is_agent` authors | the entry's effect touches a protected path (2.5.2) | `ERR_PROTECTED_PATH` |
| AR4 | `is_agent` authors, `0x10` and `0x11` | the author cap is not registered in the policy doc, or the entry is outside its effective mode or state (2.6) | `ERR_AGENT_MODE` |
| PB | every author | the entry introduces a Loro peer id not bound to its author (2.5.1) | `ERR_PEER_UNBOUND` |

"Effect" for AR1, AR2 and AR4 is computed by a scratch import (for AR1, the changed policy-map keys): the Worker imports the entry into a fork of the accepted state, diffs the index tree (node created, deleted, moved, renamed: old and new canonical paths) and lists the file docs whose state changed, then discards the fork. Cost bound: one fork per agent-authored entry; agent entries are rate-capped (AINV-06, 5.5 L6).

Index doc effects of `is_agent` authors: any change to `index.meta`, `index.roster` or an existing `index.blobs` key is rejected (AR2). A change to any key of a tree node's data (`doc_id`, `blob`, `kind`, name) touches that node's old and new canonical paths and those of every descendant. One file doc, one node: an agent tree op that creates a node, or sets a node's `doc_id`, to a `doc_id` already referenced by any node (live or trashed) is rejected (AR2). Body ops on a file doc are judged at the path of every node that references it; on a trashed or orphaned node at its `trashed_from` path, and an agent entry never triggers `untrashOnEdit` (`engine.ts`) on a protected path.

Plan 2 joiners [S 5.5 B14] judge the first tail entry (`seq = covers_seq + 1`) only after applying every `0x50` record up to `covers_seq` and fetching, verifying and importing the checkpoint bundle; tail entries wait until then. Live: `sync/room.ts` `onSyncCheckpoint` starts the checkpoint load before the `0x50` batch delivers its epoch key and drops it when the key is missing (B11). The policy doc is pinned like the index doc: created with the share, never projected to disk, never evicted [S 4.3 hydration cap], always in checkpoints.

### E-A5: identity binding and protected paths

#### E-A5.1 PB: Loro peer ids bound to cap ids

Every Loro peer id a client uses for direct edits has the form:

```
bit 63       = 0
bits 62..31  = tag32(cap_id) = first 4 bytes of SHA-256("obmp-peer-v1" || cap_id)
bits 30..0   = 31 free bits (random for a human device peer; H31 derived for an agent replica)
```

- Human device peer [S 4.2 stable peer]: `tag32(device cap_id) || random31`. Re-mint on collision keeps the tag.
- Agent replica peer [C AINV-05]: `tag32(cap_id) || H31("obmp-agent-v1" || cap_id || replica_id16)`, one per (cap, replica), replacing the per-call random peer at `engine.ts:694`. `replica_id` is 16 random bytes made with the replica and persisted in its `StorePort`; every CLI and MCP process on that replica goes through the one owner process (4.3), so a doc sees one agent peer per replica, not one per process or call. A rebuilt replica (2.6 `DIVERGED`) gets a new `replica_id`.
- Fork rule (agents and people alike): Loro counters on a fork restart at the fork's version, so a write on a fork at `base` commits under peer `p` only when `vv(base)[p] == vv(head)[p]`. Otherwise it uses a secondary bound peer `tag32(cap_id) || random31` for that write; the replica keeps its secondary peers and reuses one whose counter is still current at head. An agent writing from fresh bases stays on one peer, inside AKILL-04's 25-peer bound.
- `tag32(x)` = first 4 bytes of SHA-256("obmp-peer-v1" || x) read big-endian; `H31(x)` = the low 31 bits of the big-endian u64 of SHA-256(x)[0..8]. Labels `obmp-peer-v1`, `obmp-agent-v1`, `obmp-rollback-v1`, `obre1-sponsored-cap-v1` join `contracts/obre1-v1.json` in P0. Mint sites to change: `mintPeer` (`engine.ts:132`), `rejoinAsDiskPeer` (`engine.ts:209`), the initial device peer, `agentEdit` (`engine.ts:694`).
- Derived peers [S 5.14] (ingest, repair, redelete) keep their contract formulas and are cap-independent by design (two devices ingesting the same bytes produce identical ops). Verification in the scratch import: the change's commit message carries every derivation input, including the full 32-byte BLAKE3 of the disk bytes (live `disk/peer.ts` ingest messages carry only a 16-byte H128: fix), the peer re-hashes from them, and for ingest the projected bytes after that change hash to the stated BLAKE3. Rollback executor commits (3.7) tag every commit of the rollback and are accepted only from non-agent caps. Derived peers of every kind are accepted only from non-agent caps: `agent-peer`'s disk peer ingests, repairs and redeletes under the replica's bound peer (the live `stablePeer` branch of `disk/peer.ts:343`), so an agent cannot mint unbound peers by varying ingest inputs. `coalesceOutbox` (`sync/room.ts`) keeps every change and its commit message; PB judges spans per change, so one `OP_DELTA` that carries an ingest change and a stable-peer change passes or fails per span.
- Check (stateless, per span): for every span in `decodeImportBlobMeta` that advances the doc's version for peer `p`, accept iff bits 62..31 of `p` equal `tag32(entry.cap_id)` or `p` is a verified derived peer; else reject the whole entry. Whether `p` appeared before is irrelevant, so a checkpoint joiner and a live peer give the same verdict, and an agent cannot extend a person's peer.

Build gate (BUILD-1, first packet): a K-case proves that the Worker reads span peers and commit messages in the scratch import before committing. No fallback branch: if the K-case fails, PB is redesigned before P1 continues.

Collision and grinding: an ADMIN picks a human or ADMIN-issued `cap_id` at random; a sponsored `cap_id` is derived (2.1), so a rogue sponsor can only grind `subject_pub`, about 2^32 Ed25519 key generations per target tag, and a hit buys only a counter collision on one victim's peer, which the victim re-mint rule [S 4.2] repairs. Honest collision odds are 2^-32 per pair of caps; the minting device re-rolls on a collision, and the relay refuses at AUTH (`ERROR 2`) a sponsored leaf whose `tag32` equals that of a different cap in `caps`.

Attribution ledger [O 3.5, F 4.3, C AINV-10]: `(doc_id, peer, counter range) -> (cap_id, server_seq)`, written from op envelopes at import, kept in `StorePort`. Display and rollback only; never an input to import or `confirmed_vv`.

#### E-A5.2 AR2: protected paths (fixed contract list)

```
**/AGENTS.md        **/CLAUDE.md        **/GEMINI.md        **/SKILL.md
**/.cursorrules     **/.windsurfrules   **/copilot-instructions.md   **/.mcp.json
.agents/**  (except .agents/handoffs.jsonl and .agents/proposals/<own-slug>/**)
**/.obsidian/**   **/.github/**   **/.claude/**   **/.codex/**   **/.cursor/**   **/.vscode/**
```

Matching: canonical tree path from index node names, Unicode NFC then simple case fold, `/` separators, at the entry's apply point. Covered effects: body ops on a protected file doc; tree create, move onto, rename onto, rename away from, and delete of a protected path; any op on a node whose ancestor is protected. Agent exceptions (root-anchored): append-only line ops on `.agents/handoffs.jsonl` (no line delete, no tree delete or rename), any op under `.agents/proposals/<own-slug>/`, and creating (never renaming, moving, deleting or changing) the folder nodes `.agents`, `.agents/proposals`, `.agents/proposals/<own-slug>` and the file `.agents/handoffs.jsonl`. The list is part of the contract (identical on every client). Owner-added globs (`policy.protected_extra`) are enforced by `agent-peer` and by the plugin's outbound check only (honest clients), and shown as such in the UI. `agent-peer` also sets protected files `a-w` on disk in mount mode [O 2.6].

### E-A6: policy doc, registration and agent modes

Policy doc: doc id `00 x15 || 01` [O 6 D1]. A Loro map with two control layers, one per accountable person:

```
agents[cap_id_hex] = {
  cert:        bytes(223)              agent leaf cert; registration (AR4 rejects unregistered caps)
  sponsor_cap: cap_id_hex              certs[1].cap_id of the agent's chain, or the issuing ADMIN's cap_id
  name, slug, created_at, expires_at
  sponsor: { mode: "editor"|"propose"|"read", state: "live"|"paused"|"removed" }   sponsor or ADMIN
  owner:   { mode_max: "editor"|"propose"|"read", state: "live"|"paused" }         ADMIN only
}
all_agents       = "live" | "paused"                                                ADMIN only
protected_extra  = [glob]                                                           ADMIN only
settings         = { focus_guard: true, media_shield: "auto", allow_csv_formulas: false,
                     max_agent_writers_per_doc: 5 }                                 ADMIN only
```

Writers (AR1, judged on the changed keys of a scratch import): ADMIN caps write any key. A non-agent member writes only the `agents[X]` keys listed in AR1, and only for an X whose `cert` it issued (`cert.issuer_pub == author.subject_pub`, `sponsor_cap == author.cap_id`, `cert.cap_id == X`, and the chain [cert, author's cert] valid under 2.1). Creating `agents[X]` is registration; a member cannot change `cert`, `sponsor_cap` or `slug` after creation, and cannot move `sponsor.state` out of `removed`. Agents never write the policy doc.

Registration: the sponsor's plugin mints the leaf, commits `agents[X]` and waits for its `OP_ACK` before it shows the key. AR4 rejects every entry from a cap with no `agents[X]` whose `cert` is byte-equal to the entry's leaf. The registered cert carries `subject_kx_pub`, so any ADMIN device can wrap to an agent that never connected. The registry is a rotation recipient source: recipients = relay `caps` union registered agent certs union the rotating device's minted-cap records, minus every cap whose chain holds a revoked `cap_id` (B1).

Effective setting of agent X, read from the accepted policy state immediately before the entry's sequence position:

```
mode  = min(sponsor.mode, owner.mode_max)        order: read < propose < editor; absent owner layer = editor, live
state = removed  if sponsor.state == removed
        paused   if sponsor.state == paused or owner.state == paused or all_agents == paused
        live     otherwise
```

The most restrictive layer wins, so an owner pause beats a sponsor resume and a sponsor's Editor choice never exceeds the owner's cap. `slug` matches `[a-z0-9-]{1,32}`, unique per share. AR4:

| Effective mode / state | Allowed effects (`0x10` and `0x11`) | Otherwise |
|---|---|---|
| `editor`, `live` | anything AR2 allows; `kind = 2` proposals on protected files as in `propose` | |
| `propose`, `live` | (a) `kind = 2` proposal entries on any file doc, protected files included (a person must Accept each; `Accept all from <agent>` skips protected files); (b) tree and body ops that touch at least one path, every touched path under `.agents/proposals/<slug>/`, plus creating the folders `.agents` and `.agents/proposals`; (c) append-only ops on `.agents/handoffs.jsonl` | reject |
| `read`, `live` | none | reject |
| any, `paused` | none: the first agent entry sequenced after the policy entry that made the effective state `paused` is rejected (sequence order only; no relay timestamp) | reject |
| any, `removed` | none | reject |
| not registered | none | reject |

An ADMIN device that still receives entries from a paused cap 5 s after its own pause commit was acknowledged (local monotonic clock) revokes the cap; the 5 s only decides that revoke, never an import verdict. `removed` is the sponsor's revoke: hard at once through AR4, and the next ADMIN device online turns it into a real revocation (`revokeMany` in one `EPOCH_ROTATE`) without asking. Only an ADMIN can send `EPOCH_ROTATE` [S 5.10].

Cert role is the ceiling: Editor and Propose keys are minted at the sponsor's role (3 for a WRITE member) and switch freely among all three modes; a key created as Read-only is minted at role 1, so the relay itself refuses every op frame (`ERROR 1`), and moving it up re-mints a new key (one click, `Copy key`). Role 2 is never minted for agents in v0.1; G0b ships anyway.

Downgrades are hard: the first agent entry sequenced after the policy entry is judged under the new setting. `agent-peer` judges its own acknowledged entries with the same rules; on a rejection of its own entry it marks the replica `DIVERGED`, rebuilds from the last checkpoint plus accepted log, and fails the pending tool call with `AGENT_MODE` or `PAUSED`.

### E-A7: proposals (S 4.2 `proposals` map, F 1.4)

Proposal body in plaintext `kind = 2`: `pid 16 || u8(1) || canon_fr(base) || loro_update`. Durable home: `proposals[pid] = body` in the file doc, written by exactly one adopter (ADMIN device if online, else the online non-agent WRITE device with the lowest `cap_id`; agents never adopt), fixing `engine.ts:153` where every receiver writes it. Receivers hold the body in `StorePort` until adopted. A checkpoint author adopts every pending `kind = 2` entry at or below `covers_seq` before committing, so pruning never drops one; `proposals[pid]` is deleted once decided [F 1.4].

Accept (re-authoring rule, needed because of PB): the accepting person's client forks the file doc at `base` and imports `loro_update` to materialize the proposed bytes; makes a second fork at `base` under its own stable peer when `vv(base)[stable] == vv(head)[stable]`, else a fresh `tag32(own cap_id) || random31` peer (2.5.1 fork rule), and applies `diff(base, proposed)` there (section-3 kind, `ALGO = 1` for text); exports that change from `base` and imports it into head as `kind = 1`, so Loro merges it with every edit made since `base`. Commit message `{kind:"accept", pid, from: <agent cap_id>}`; the ledger shows "Alice accepted from Claude". The agent's peer never enters the doc. Reject: `proposals_state[pid] = "rejected"`. Both are ordinary ops by a person.

### E-A8: error and alert table (S 5.16)

Relay `ERROR.code` table unchanged. Client alerts added: `ERR_NEEDS_NEWER_APP`, `ERR_PROTECTED_PATH`, `ERR_PEER_UNBOUND`, `ERR_AGENT_MODE`, `ERR_AGENT_LOOP`, `ERR_MASS_WIPE_REMOTE`, `ERR_PATH_TRAVERSAL`; P0 adds them to `contracts/obre1-v1.json` client alerts. SPEC 5.8 (b) erratum: EPHEMERAL from an `is_agent` cap never raises `ERR_RELAY_EQUIVOCATION` (live `sync/room.ts` presence check accepts any role >= 3), so one bogus agent presence frame cannot detach every device.

### E-A9: defect fixes required for human v0.1 (live at `836de92`)

| Id | Defect | Live evidence | Fix |
|---|---|---|---|
| B1 | Rotation wraps only to caps that have AUTHed; a never-used link or agent key loses access | `engine.ts:614` `queryCaps([])` only | recipients = relay caps union core's minted-cap records (non-revoked, non-expired) kept in `StorePort` |
| B3 | `agentEdit` with `newText` uses a UTF-16 prefix/suffix diff | `engine.ts:696` | `ALGO = 1` on Unicode scalar values |
| B4 | presence `shape` reads byte 1 | `engine.ts:664` | `shape = color_idx = SHA-256(cap_id)[0] % 8` [S 8 E7.3] |
| B5 | Admin self cert and links mint `expires_at = 0` unconditionally | `engine.ts:596`, `:773` | agent default 24 h (2.1); human links keep 0 unless chosen |
| B6 | Proposals written by every receiver | `engine.ts:153` | single adopter (2.7) |
| B7 | Relay outbound buffer 256 MiB per socket | `relay/src/lib.rs:72` | 8 MiB per socket, 192 MiB global (AINV-06) |
| B9 | KILL-12 Obsidian half red at merge `1281c31` (p95, core stall bug 8) | bug 8 fixed in `9e80db2`; KILL-12 not re-run since | KILL-12 Obsidian half re-runs green before launch (6.5, P5) |
| B10 | Plaintext kinds other than 1 and 2 are imported as edits | `sync/room.ts:387` `if (r.kind === 1)` else-path, `engine.ts:153` | G0b (2.4): kind not in {1, 2} rejected |
| B11 | Plan 2 can adopt a checkpoint before the epoch key that decrypts it | `sync/room.ts` `onSyncCheckpoint` (`:645`) | key first, then checkpoint, policy doc pinned (2.6 Plan 2 order) |
| B12 | `ERROR 2` (key rejected) leaves the room in a reconnect spin | `sync/room.ts:495-496` detach only on codes 10 and 7 | `ERROR 2` = `DETACHED`, alert `KEY_REJECTED`, no reconnect |
| B13 | Propose-mode `agentEdit` writes the proposal into the file doc as an ordinary op | `engine.ts:701` `doc.getMap("proposals").set(...)` then commit (sent as `kind = 1`) | send a `kind = 2` ClientOp (2.7); AR4 rejects the live form |
| B14 | `confirmed_vv` advances before the import rules and before `hooks.apply`; own acknowledged entries never advance it | `sync/room.ts:392-395` ahead of `:398`; `onAck` `:457` | advance `confirmed` only after the Worker accepts the entry (G0b, AR1, AR2, AR4, PB), and for own entries on `OP_ACK` after the same rules |
| B15 | `queryCaps` filters only the leaf `cap_id`, so a revoked sponsor's agents stay rotation recipients | `sync/room.ts:589` `pick()` | filter with `chainRevokedAt` |
| B16 | Post-auth `SYNC_REQ` skips `sync_slots` and has no bucket; pre-auth cap keyed per `(room, ip)` only | `relay/src/ws.rs:116`, `:228`; `ws.rs:41` | `SYNC_REQ` takes a `sync_slots` permit and a 2/s per-socket bucket; global per-IP pre-auth cap of 64 sockets (AINV-06) |
| D-3 | Two remote siblings whose names collide after NFC and case fold project onto one disk path | `disk/project.ts` | second sibling projects as `<name> (2).<ext>`; tree keeps both |
| D-4 | A leading UTF-8 BOM is not stripped on ingest, so a BOM-only change syncs as an edit | `disk/project.ts` (no BOM handling) | strip on ingest, record `meta.bom`, restore on projection |

Already fixed on `main` and kept: plugin `DiskPort` refuses `..`, leading slash, NUL and paths outside every share root (`packages/plugin/src/ports.ts:49-54`, `25c0fde`); core tree names validated at import (`887ea15`); `rotateWith` skips every revoked chain (old B2, `0d79562`); frontmatter diff is prefix/suffix trim plus LCS bounded at 4,000,000 cells in an `Int32Array` (old B8, `fm.ts:131`, `aa032ee`); core stall bug 8 (`9e80db2`).
