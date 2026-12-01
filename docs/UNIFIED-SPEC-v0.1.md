# Obsidian Multiplayer v0.1: Unified Human + Agent Specification

Status: build-ready, authoritative for v0.1. Date 2026-11-29. Supersedes the open forks in the three council seats.
Base: OBRE-1 `docs/SPEC.md` (locked human v0.1) at `obsidian-multiplayer@836de92` (live `main`, which includes BUILD-1 fixes `887ea15`, `0d79562`, `aa032ee`, `9e80db2`).
Sources reconciled: `SPEC.md` (human v0.1); seat 01 Fable 5.2 (data primitives, concurrency, CRDT); seat 02 Opus 5.5 (product, UX, MCP, launch); seat 03 Gemini 4 Carbon (adversarial security, swarm kill suite).
Rule of precedence: Abhay's decisions (2026-11-29 23:27, 23:35, 23:38, 23:54 PST) > this document > `docs/SPEC.md` (where this document lists an erratum) > seats.
Citation form: `[S x.y]` = `docs/SPEC.md` section; `[F x.y]`, `[O x.y]`, `[C AINV-nn]` = seat sections; `file:line` = live code at `836de92`.

---

## 0. Executive summary and locked decisions

v0.1 ships one product in one monorepo: live end-to-end encrypted multiplayer in which several people, each with their own agents on their own devices, work in one shared folder at once. Alice on her Mac with Claude Code, Bob on his laptop with Codex, Carol in a browser through the Web Guest, and a cloud agent on a server edit the same notes live. The relay stays blind.

The wedge is the cross-person, cross-device case. One person driving local agents over a local vault is already solved by local MCP servers over a folder. Current multi-agent protocols coordinate the agents of one owner on one machine, or require every agent to be a reachable server (Appendix A). None gives several people and their agents one shared, encrypted, live workspace with per-person accountability. v0.1 does.

Every agent is a revocable, expiring key sponsored by one member (`codex-analyst · via Bob`). It can never exceed its sponsor, runs in a mode its sponsor or the owner switches in one click, and can never rewrite instruction files. The owner pauses every agent at once with `Pause all agents`.

The agent layer sits behind a `SyncBackend` seam. Today it runs on our relay (`ObreSyncBackend`). The same CLI, MCP server and orchestration convention run unchanged on a plain vault folder synced by Obsidian Sync or by Obsidian's future native multiplayer (`NativeVaultBackend`), with no relay.

### 0.1 Abhay's decisions (inputs, not open)

| # | Decision | Where it lands |
|---|---|---|
| A1 | One combined launch, one monorepo. `packages/agent-peer` ships as `@obsidian-mp/agent` with the `npx obmp-agent` shim. Launch may slip past Mon 2026-11-30. | 4.6, 7 |
| A2 | Pre-launch OBRE-1 contract bump (Opus fork F1 = A): agent cap bit, protected instruction paths, G0 and G0b baked into v0.1 before any public room exists. | 2 |
| A3 | Agents edit live beside people on shared folders (Opus fork F2), with per-agent expiring revocable keys, protected instruction files, instant rollback and history, and one-click per-agent Pause. | 0.2 D3, 4.5, 6 |
| A4 | `SyncBackend` seam: Layer 1 `ObreSyncBackend`, Layer 1b `NativeVaultBackend`, Layer 2 `packages/agent-peer`. | 1 |
| A5 | Obsidian folder as a multi-agent workspace: `AGENTS.md`, file-based handoffs, shared `skills/`, live steering from Markdown. | 5 |
| A6 | Three-mode agent role picker, chosen at key creation and switchable any time per agent: `Editor` (default), `Propose`, `Read-only`. Propose and its review UI ship in v0.1. | 2.6, 4.5, 6 |
| A7 | Re-anchor (23:54): the wedge is cross-person, cross-device human + agent multiplayer. Required: sponsored agent identity compared and locked, owner `Pause all agents`, anti-loop rules, honest capacity limits, calm UI with no agent clutter before the first agent. No launch rush; days are approved. | 0, 1.0, 4.1, 4.5, 5.5, 5.6 |

### 0.2 Council conflicts, resolved

Every fork the seats left open is closed here. "Winner" names whose design ships; the right column says what changed.

| # | Conflict | Seats | Resolution |
|---|---|---|---|
| D1 | Wire bump or etiquette for agent identity and protected files | O fork F1 (A vs B), F 1.3, C AINV-02 | A (Abhay). Contract name stays `obre1-v1`; vectors regenerate; no deployed room exists, so no mixed-version room is possible. Byte deltas in 2. |
| D2 | Peer-id spoofing: Carbon quarantines spoofed spans, Opus D9 says attribution "never a rejection" | C AINV-10, O 6 D9 | Both, at different layers. Import rule PB (2.5) rejects any entry that introduces a Loro peer not bound to its author's `cap_id`, statelessly, so every client agrees. The attribution ledger stays display and rollback only, never an import input. Opus's "first-seen owner" collapses to "the bound owner". |
| D3 | Agents on multi-person shares | O 3.5 ("Edit disabled on 2+ people"), F 4.1, A3 | Allowed (A3). The Opus notice "Others joined. Edit agents paused." is removed. Focus guard on by default (4.4). |
| D4 | Agent modes | O 2.1 (View/Edit), F 1.4 (Propose v0.2), A6 | Three modes in v0.1, enforced on the wire by import rule AR4 (2.6). Cert role is the ceiling; the policy doc is the live setting. Opus "View only" state is the `Read-only` mode. |
| D5 | Focus guard on a hit: Fable turns the edit into a proposal, Opus holds with `HUMAN_EDITING` | F 4.1 P2, O 3.5 | Default returns `HUMAN_EDITING` (`retry_after_ms: 2000`; CLI waits up to `--timeout`, then exit 7). Caller option `on_human_focus: "propose"` turns the whole file edit into a proposal instead (Propose ships in v0.1). |
| D6 | Secret handling: Carbon exit 64 and redaction scope vs Opus S1 to S10 | C AINV-03, O 2.3 | Opus S1 to S10 win (exit 11 for a key on argv, 200-char floor, `f1.` version tokens never redacted). Carbon's in-memory `K_epoch` and `link_seed` encodings join the redactor list. AKILL-03 thresholds re-pinned to Opus exit codes. |
| D7 | CSV merge: Opus line-level vs Fable keyed cells | O 6 D7, F 2.3 | Fable keyed cells (F1-A) ship in v0.1. Opus D7 superseded. |
| D8 | CSV formula injection: Carbon neutralizes at projection | C AINV-07, F 2.3 G2 | Projection is never mutated (keeps byte fidelity I-CSV-3, I-CSV-4). `agent-peer` escapes formula-led non-numeric cells at write; plugin warns on agent-authored formula cells (3.3). |
| D9 | `.jsonl`: Carbon "canonical validated JSON lines" vs Fable byte-exact records | C AINV-07, F 2.5 | Fable byte-exact records (I-REC-1). Core never parses lines. `agent-peer` validates one JSON value per line (prototype-safe parse) before writing. |
| D10 | Records size cap: Carbon 16 MiB vs Fable 8 MiB | C AINV-07, F 2.5 | 8 MiB. |
| D11 | Hydrate threshold: Opus 8 MiB vs Fable 16 MiB | O 2.4, F 3.6 H1 | 16 MiB (`HYDRATE_MAX`), one number in CLI and mount. |
| D12 | Handoffs: Fable Protocol H manifests vs Opus ledger | F 4.2, O 2.5.4 | One mechanism: ledger `.agents/handoffs.jsonl` with Fable's ordering rules and sequenced claims (5.3). Fable `*.handoff.json` manifests dropped. |
| D13 | Mount: FUSE or daemon | F 3, O 2.4, C AINV-05 | Daemon (Disk-as-a-Peer on Node ports), no FUSE. |
| D14 | Checkpoint quorum: any WRITE attest promotes to VERIFIED | C AINV-02.3, `room.rs:817` | Agents never send checkpoint frames (`ERROR 1`, 2.3); VERIFIED needs an ADMIN commit or a person's attest. |
| D15 | Launcher keys that mint agent keys (Opus F3) | O 7 F3 | Superseded by D18: every member mints keys for its own agents from its Obsidian plugin. A headless launcher key with mint-only scope stays a v0.2 contract item. |
| D16 | External media shield default | C AINV-08 AF2 | On for any share holding at least one agent or link cap; off otherwise; per-share toggle. |
| D17 | Agent peer ids: fresh random peer per edit (`engine.ts:694`) | C AFM-06, AINV-05 | One bound peer per (cap, replica), persisted with the replica (2.5.1), so peer count grows with replicas, not processes or calls. |
| D18 | Who mints agent keys: owner only (O) or the member who runs the agent (S) | O 2.1, A7 | S locked (4.1). One new length-2 chain form (2.1): a WRITE member's own cert issues agent leaves (derived `cap_id`) capped at the member's role and expiry. Revoking the member revokes its agents. |
| D19 | Registration and rotation recipients for agent keys | O B1, A7 | Every `is_agent` cap is registered in the policy doc with its leaf cert before any of its entries import (AR4). The registry is part of the rotation recipient set (B1 fix for keys that never connected). |
| D20 | Agents reacting to agents | C AINV-05, O 2.5 | `watch_events` defaults to people's edits plus handoffs addressed to the caller; `origin: "any"` is opt-in (5.5 L2). |
| D21 | Room size | C AINV-06, `relay/src/lib.rs:60-72` | Design envelope 10 people + 20 agents live per share under fixed ceilings (5.6), verified by LOAD-01 before launch. |
| D22 | Agent UI before any agent exists | O 3.2 (Agent tab always present) | Hidden. One quiet `Add agent` button in the share modal; the status-bar pill and agent rows appear with the first agent (4.5). |

No fork is open. Items that wait on Abhay are outward actions only (7, P6).

---

## 1. Two-layer architecture and the `SyncBackend` seam

### 1.0 The wedge: people and their agents across devices

```
 Alice (owner, ADMIN)          Bob (member, WRITE)              Carol (READ link)
 Mac: Obsidian plugin          laptop: Obsidian plugin          browser: Web Guest
   Claude Code over MCP          Codex over `obmp-agent mcp`      reads, presence
   `claude · via Alice`          `codex-analyst · via Bob`
          \                             |                            /
           \     cloud agent on a server: `ci-bot · via Alice` (obmp-agent mount)
            v                           v                           v
                 OBRE-1 relay: blind, one sequenced log per share, E2E
```

What only this topology needs, and where v0.1 answers it:

| Need | Answer |
|---|---|
| Whose agent did this | sponsored chains (2.1): every agent edit is attributable to the agent and the member who sponsored it, verified by every client |
| Each person controls their own agents; the owner controls all | two-layer policy (2.6): sponsor sets mode and pause for its agents; owner caps them and pauses all; most restrictive wins |
| Alice's agent and Bob's agent never loop on each other | origin filter, leases and fences, governor (5.3, 5.5) |
| Every device reaches the same verdict, Web Guest included | stateless import rules over the sequenced log (2.4) |
| A swarm never starves people | per-sponsor budgets, a human reserve, a stated envelope (5.6) |

### 1.1 Layers

```
Layer 2  packages/agent-peer        CLI `obmp-agent`, MCP server `obmp-agent mcp`, mount daemon,
                                    structured merge front-end, policy enforcement (honest client),
                                    handoffs, skills, steering, redaction
           |  SyncBackend (one TS interface, 1.2)
           v
Layer 1  ObreSyncBackend            packages/core Engine + ShareHandle: OBRE-1 relay, E2E Loro CRDT,
                                    wire-enforced agent rules (AR1 to AR4, PB), presence, revocation
Layer 1b NativeVaultBackend         a plain local vault folder synced by Obsidian Sync or Obsidian's
                                    native multiplayer; atomic file I/O, local 3-way structured merge,
                                    local policy; no relay, no keys
```

Layer 2 never touches the relay, the CRDT or the disk directly. Everything it does goes through `SyncBackend`. Layer 2 is the permanent product: it outlives any transport.

### 1.2 The interface

Location: `packages/agent-peer/src/backend/types.ts`. CI `rg` rules: `packages/core` imports neither `node:*` nor `obsidian`; `packages/agent-peer` never imports `obsidian`. The Node ports live in `agent-peer`.

```ts
type Path = string;                       // POSIX, relative to share root, validated by core validateRelPath (6.1)
type Version = string;                    // "f1.<b64url(canon_fr)>" (Obre) | "n1.<b64url(sha256)>" (Native)
type Cut = { kind: "seq"; seq: bigint; chain16: string } | { kind: "local"; mtimeNs: bigint; hash: string };
type Authority = "sequenced" | "local" | "eventual";
type Mode = "editor" | "propose" | "read";

interface BackendCaps {
  liveMerge: boolean;        // concurrent writers merge per character / cell / record
  sequencedClaims: boolean;  // a total order decides claim races
  presence: boolean;         // live carets and focus guard
  revocation: boolean;       // a key can be cut off remotely
  attribution: boolean;      // per-range author is verifiable
  history: boolean;          // restore to any prior version
}

interface SyncBackend {
  readonly kind: "obre" | "native";
  readonly caps: BackendCaps;
  identity(): Promise<{ name: string; agent: true; capPrefix?: string; sponsor?: string; roomPrefix?: string; safetyWords?: string; mode: Mode; expiresAt?: bigint }>;
  policy(): Promise<{ mode: Mode; state: "live" | "paused"; protected: string[]; slug: string }>;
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
  claim(key: string, o?: { leaseMs?: number; prevFence?: bigint }): Promise<{ won: boolean; authority: Authority; winner?: string; fence?: bigint }>;
  renewClaim(key: string, fence: bigint): Promise<{ ok: boolean }>;          // false = LEASE_LOST
  releaseClaim(key: string, fence: bigint, outcome: "done" | "release"): Promise<void>;
  presence?(p: Path, range?: { anchor: number; head: number }): Promise<void>;
  close(): Promise<void>;
}
```

`Edit` is one of `{full: bytes}`, `{replace: [{old, new, all?}]}`, `{section: {heading, op, body}}`, `{appendRecords: string[]}`, `{csvUpsert: {key, row}}`. `WriteOpts` = `{ifUnchanged?, createOnly?, onHumanFocus?: "error" | "propose"}`. Both backends run the same merge code for `Edit` (core's pure-TS `ALGO = 1` diff and the structured kinds of section 3). Obre merges against the CRDT history; Native merges only against bytes already on local disk, so concurrent writes on two machines fall to the sync layer's own conflict handling, and CSV edit-beats-delete needs history Native does not have. Results match only for a single writer.

### 1.3 `ObreSyncBackend` (Layer 1, today)

Wraps `packages/core` `Engine` and `ShareHandle` with `NodeDiskPort`, `NodeStorePort`, `NodeKeyPort` (`agent-peer/src/ports/`). All six caps `true`. Writes fork at `base`, apply the edit, import into head, commit under the replica's bound agent peer by the fork rule (2.5.1). `claim` is the sequenced claim of 5.3 (authority `sequenced`). `awaitDurable` waits for `OP_ACK` of every outstanding op on the listed docs plus the index doc plus blob uploads, then returns the `seq` cut. Policy is enforced twice: by `agent-peer` before sending (honest client, fast error) and by every receiving client at import (AR1 to AR4, PB; the hard boundary).

### 1.4 `NativeVaultBackend` (Layer 1b, native Obsidian)

Target: a vault folder on the agent's machine kept in sync by Obsidian Sync, iCloud, git, or Obsidian's own multiplayer when it ships. The backend is a careful local file editor; the sync layer underneath is someone else's.

| Concern | Rule |
|---|---|
| Read | `lstat` + `O_NOFOLLOW` open inside the vault root (6.1 jail); `version = "n1." + b64url(sha256(bytes))`. |
| Write | 3-way merge: base = bytes cached at `read` (local base cache `$OBMP_HOME/native/<vault_hash>/base/<sha256>`, LRU 256 MiB), head = current disk bytes, edit applied to base, then merged into head with the section-3 kind for that path (text through a throwaway Loro doc; CSV, records, JSON as in 3). Commit = the 3.5 W1 swap write (temp file in the same directory, `fsync`, `renameat2(RENAME_EXCHANGE)` on Linux or `renamex_np(RENAME_SWAP)` on macOS, then verify the swapped-out bytes still hash to head; on mismatch swap back and retry up to 3 times, else `STALE_VERSION`). |
| Policy | Local only: path jail, AR2 protected list plus owner globs, mode and pause from `.agents/policy.json` (`{"agents": {"<slug>": {"mode": "editor|propose|read", "state": "live|paused"}}, "all_agents": "live|paused", "protected_extra": [glob]}`, human-edited, itself protected). No key, no revocation (`caps.revocation = false`): stopping an agent means stopping its process or flipping `.agents/policy.json`. |
| Claims | `O_EXCL` create of `$OBMP_HOME/native/<vault_hash>/claims/<sha256(key)>.lock`, outside the synced vault (authority `local`, exact on one machine). Across machines, the claim line in `.agents/handoffs.jsonl` is judged after sync settles: earliest `ts`, tie by lowest `from` string (authority `eventual`). Tools return the authority so an agent knows how strong the claim is. |
| Watch | `fs.watch` with the 3.5 debounce and staging rules (R1 ignore list, temp-rename absorption); a remote edit has `origin: "unknown"` (no attribution), so L2 and L3 hold only for agents on this machine (self-suppression by local write log); cross-machine echo is bounded only by the local governor and the `hop` cap; `steer` events come from the same frontmatter and checklist diff as on Obre (5.2), marked `verified: false` (no attribution); agents receive them only with `steer_unverified: true`. |
| Live merge, presence, focus guard | `caps.liveMerge = false`. Presence and focus guard off unless the host exposes presence (`caps.presence = false`). Obsidian native multiplayer exposing a presence API flips it on with no change in Layer 2. |
| History | `$OBMP_HOME/native/<vault_hash>/history/<path>/<ts>.<sha8>` copies of bytes the agent replaced (last 50 per file, 30 days), outside the synced vault; `restore` writes one back through the same swap. |
| Propose | no proposal entries exist: `propose` writes the full proposed file to `.agents/proposals/<slug>/<path>` and returns `status: "proposed"`; a person merges it by hand. |
| Durability | `awaitDurable` = local `fsync` only; it cannot see the sync layer's upload, so cross-machine handoff order is `eventual`. |
| Attribution | Commit trailer in the handoff ledger plus the history copies; not verifiable (`caps.attribution = false`). |

### 1.5 Running the agent layer on Obsidian's native multiplayer

The day Obsidian ships native multiplayer, a user (or the Obsidian team) runs the same Layer 2:

1. `obmp-agent mount-native <vault_dir>` or `obmp-agent mcp --vault <vault_dir>`. No key, no relay. MCP tool names, arguments and result shapes are identical; values that only a relay can give differ and are capability-gated (`version` prefix, `cut`, `authority`, `fence`, `presence`, `modified_by`, `room_prefix`, `safety_words`). `share_info.backend = "native"` and `share_info.caps` tell the agent what it can rely on.
2. The orchestration convention of section 5 (`AGENTS.md`, `.agents/skills/`, `.agents/handoffs.jsonl`, `tasks/` frontmatter steering) is plain files. It works on any sync layer that delivers files.
3. If Obsidian exposes an API for presence, ranges, or per-device identity, a third backend (`ObsidianNativeBackend`) maps those onto the same interface and flips `caps.presence` and `caps.attribution` on. Layer 2 does not change.
4. Migration from our relay: "Stop sharing live" in the plugin leaves every file on disk; `NativeVaultBackend` continues on the same folder with the same convention files.

What Layer 1b cannot give, and says so in `share_info.caps`: remote revocation, wire-enforced protected paths against a rogue agent process, verifiable per-range attribution, sequenced claims across machines. Those are Layer 1 properties of the relay design.

---

## 2. OBRE-1 v0.1 pre-launch contract updates (errata to `docs/SPEC.md`)

All deltas below land as one driver-approved contract bump before the first public release: `contracts/obre1-v1.json`, regenerated `contracts/obre1-vectors.json`, and a `docs/SPEC.md` errata block "E-A (agent errata, 2026-11-29)". Contract name stays `obre1-v1`: no room exists in public, so no client ever sees the old rule set. Every rule is stateless over the sequenced log, so a late joiner, a checkpoint attester and a live peer reach the same verdict (rejected entries are excluded from `confirmed_vv` [S B22] exactly like `ERR_UNAUTHORIZED_WRITER` entries today).

### 2.1 E-A1: CapCert `flags` (S 5.3)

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

### 2.2 E-A2: relay socket state (S 5.4, 5.18)

The relay records `socket.is_agent` from the leaf at AUTH and `socket.sponsor` = `certs[0].issuer_pub` (32 B, present on every chain: the sponsor's member key, or the issuing ADMIN key for a length-1 or ADMIN-issued chain) and stores both with the cap in the `caps` table (new columns `is_agent INTEGER NOT NULL DEFAULT 0`, `sponsor BLOB NULL` (32 B)). They drive 2.3, the rate tiers of AINV-06 and the per-sponsor ceilings of 5.6: agent op bucket shared per sponsor (120 op/s), agent bytes 2 MiB/s per cap, at most 16 agent sockets per sponsor (the 17th AUTH gets `ERROR 12 QUOTA_EXCEEDED`, as a full room does at `relay/src/room.rs:402`). No new frame, no frame byte change.

### 2.3 E-A3: checkpoint quorum (S 5.11)

`is_agent` caps never send `CHECKPOINT_COMMIT`, `CHECKPOINT_ATTEST` or `CHECKPOINT_DISPUTE`: the relay answers `ERROR 1` and persists nothing, and never issues them a presign for checkpoint upload. So a rogue agent cannot hold `active` with a bogus PROVISIONAL checkpoint or fill storage with bundles. PROVISIONAL to VERIFIED therefore needs an ADMIN commit or one attest (same `keyed_state_digest`) from a distinct person's WRITE or ADMIN cap. Live: `relay/src/room.rs:817` (`role == 4 || count >= 1` counts any WRITE attest). Vector: `checkpoint.agent_frames_denied`.

### 2.4 E-A4: deterministic client import rules (S 4.3, 5.7)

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

### 2.5 E-A5: identity binding and protected paths

#### 2.5.1 PB: Loro peer ids bound to cap ids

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

#### 2.5.2 AR2: protected paths (fixed contract list)

```
**/AGENTS.md        **/CLAUDE.md        **/GEMINI.md        **/SKILL.md
**/.cursorrules     **/.windsurfrules   **/copilot-instructions.md   **/.mcp.json
.agents/**  (except .agents/handoffs.jsonl and .agents/proposals/<own-slug>/**)
**/.obsidian/**   **/.github/**   **/.claude/**   **/.codex/**   **/.cursor/**   **/.vscode/**
```

Matching: canonical tree path from index node names, Unicode NFC then simple case fold, `/` separators, at the entry's apply point. Covered effects: body ops on a protected file doc; tree create, move onto, rename onto, rename away from, and delete of a protected path; any op on a node whose ancestor is protected. Agent exceptions (root-anchored): append-only line ops on `.agents/handoffs.jsonl` (no line delete, no tree delete or rename), any op under `.agents/proposals/<own-slug>/`, and creating (never renaming, moving, deleting or changing) the folder nodes `.agents`, `.agents/proposals`, `.agents/proposals/<own-slug>` and the file `.agents/handoffs.jsonl`. The list is part of the contract (identical on every client). Owner-added globs (`policy.protected_extra`) are enforced by `agent-peer` and by the plugin's outbound check only (honest clients), and shown as such in the UI. `agent-peer` also sets protected files `a-w` on disk in mount mode [O 2.6].

### 2.6 E-A6: policy doc, registration and agent modes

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

### 2.7 E-A7: proposals (S 4.2 `proposals` map, F 1.4)

Proposal body in plaintext `kind = 2`: `pid 16 || u8(1) || canon_fr(base) || loro_update`. Durable home: `proposals[pid] = body` in the file doc, written by exactly one adopter (ADMIN device if online, else the online non-agent WRITE device with the lowest `cap_id`; agents never adopt), fixing `engine.ts:153` where every receiver writes it. Receivers hold the body in `StorePort` until adopted. A checkpoint author adopts every pending `kind = 2` entry at or below `covers_seq` before committing, so pruning never drops one; `proposals[pid]` is deleted once decided [F 1.4].

Accept (re-authoring rule, needed because of PB): the accepting person's client forks the file doc at `base` and imports `loro_update` to materialize the proposed bytes; makes a second fork at `base` under its own stable peer when `vv(base)[stable] == vv(head)[stable]`, else a fresh `tag32(own cap_id) || random31` peer (2.5.1 fork rule), and applies `diff(base, proposed)` there (section-3 kind, `ALGO = 1` for text); exports that change from `base` and imports it into head as `kind = 1`, so Loro merges it with every edit made since `base`. Commit message `{kind:"accept", pid, from: <agent cap_id>}`; the ledger shows "Alice accepted from Claude". The agent's peer never enters the doc. Reject: `proposals_state[pid] = "rejected"`. Both are ordinary ops by a person.

### 2.8 E-A8: error and alert table (S 5.16)

Relay `ERROR.code` table unchanged. Client alerts added: `ERR_NEEDS_NEWER_APP`, `ERR_PROTECTED_PATH`, `ERR_PEER_UNBOUND`, `ERR_AGENT_MODE`, `ERR_AGENT_LOOP`, `ERR_MASS_WIPE_REMOTE`, `ERR_PATH_TRAVERSAL`; P0 adds them to `contracts/obre1-v1.json` client alerts. SPEC 5.8 (b) erratum: EPHEMERAL from an `is_agent` cap never raises `ERR_RELAY_EQUIVOCATION` (live `sync/room.ts` presence check accepts any role >= 3), so one bogus agent presence frame cannot detach every device.

### 2.9 E-A9: defect fixes required for human v0.1 (live at `836de92`)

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

---

## 3. Data primitives and structured merge

Kind is chosen from the path extension at creation and written to `meta.kind` and `meta.schema = 1` (G0). A doc keeps its kind for life; a kind change replaces the doc [F 2.2]. Core never parses `.jsonl` lines or CSV formulas; parsing for validation lives in `agent-peer` at write time.

### 3.1 Kinds shipped in v0.1

| Kind | Paths | Mapping | Concurrency result | Caps |
|---|---|---|---|---|
| `md` | `.md` | [S 4.2] `fm` map + `body` LoroText; `splitFm` only for `.md` (fix D-2) | per-character merge; frontmatter per key | `MAX_FM_BYTES 65536`, `MAX_FM_LIST_ITEMS 1024`, LCS bounded at 4,000,000 cells (live `fm.ts:131`); over any cap the frontmatter is opaque text in `body` |
| `text` | `.txt`, code, `.json`, `.yaml`, `.yml`, `.toml` | `body` LoroText | per-character; `.json`/`.yaml` add the validate gate (3.4) | |
| `canvas` | `.canvas` | [S 7] structured (`doc/structured.ts`, live) | per node and edge | 5,000 nodes, 10,000 edges, coordinates finite with `abs(v) <= 1e7` |
| `base` | `.base` | [S 7.3] structured map keyed by view and filter ids, canonical YAML projection (`doc/structured.ts`) | per field, last writer wins per key | depth 128 (3.1 note) |
| `csv` | `.csv`, `.tsv` | [F 2.3] flat roots `cols`, `order`, `cells` (`rowId U+001F col`), `rowmeta` touch tokens, `meta.csv` | different cells all land; same cell one value on every peer; edit beats delete; keyed mode (`k:<key>`) merges concurrent same-key rows | `CSV_MAX_BYTES 2 MiB`, `CSV_MAX_CELLS 200000`, `MAX_COLS 512`; over a cap: `records` if under 8 MiB, else `text` |
| `records` | `.jsonl`, `.ndjson`, `.log` | [F 2.5] `lines` LoroList of exact line strings, `meta.records {eol, finalNewline}` | concurrent appends land as contiguous runs; a modified line is delete plus insert | `RECORDS_MAX_BYTES 8 MiB`, `MAX_LINE_BYTES 262144` |
| blob | everything else | [S 5.12] encrypted chunks, manifest in index `blobs` | last manifest wins, history kept | 200 MiB per file, 2 GiB per share |

Markdown tables stay text. Structured values deeper than `MAX_DEPTH = 128` are DRAFT; the depth test `tooDeep` is iterative and `stable()` stops recursing at that depth (both live in `doc/structured.ts` at HEAD, kept) [C AINV-07].

### 3.2 Invariants (AKILL-07 asserts them)

- I-CSV-1..4 [F 2.3]: projection parses; every record has `len(cols)` fields; every field is byte-equal to a value some writer wrote, or empty; equal op sets project equal bytes.
- I-REC-1 [F 2.5]: every projected line is byte-equal to a line some writer wrote; no line is ever split or merged by the merge.
- I-FM-1: frontmatter diff work is bounded by 4,000,000 LCS cells after prefix/suffix trim; past that bound the frontmatter is replaced whole.

### 3.3 CSV formulas (resolves Carbon AF3 without mutating projection)

- `agent-peer` write path: a cell whose raw value starts with `=`, `+`, `-`, `@`, TAB or CR and is not a number gets a leading `'` before writing, unless the share setting `allow_csv_formulas` is on (off by default).
- Plugin: on a human device, a CSV in a share with agents that holds formula-led cells whose winning write is by an `is_agent` cap shows `Formula cells from <agent>` with `Review`. The projection itself is never rewritten, so I-CSV-3 and I-CSV-4 hold.
- A rogue agent that bypasses `agent-peer`: notice, then revoke and rollback (3.7).

### 3.4 JSON, YAML and records validation

- `.json`, `.yaml`, `.yml`: bytes that fail to parse are DRAFT and never sync (T4 [F 3.3]); a merge whose projection fails to parse writes `<name> (conflict <device> <YYYYMMDDHHMM>).<ext>` beside the file and keeps the parsed side.
- `.jsonl` through `agent-peer` (`append`, `append_jsonl`): each record is one JSON value, parsed with a prototype-safe parser (`__proto__`, `constructor`, `prototype` keys refused), serialized on one line, written with its trailing newline (O 6 D6). Core stores lines byte-exact and never parses them.

### 3.5 Mount without FUSE (Disk-as-a-Peer daemon)

`obmp-agent mount <alias> <dir>` runs core's disk peer on `NodeDiskPort` [D13]. Rules adopted unchanged from [F 3.2 to 3.6]:

- R1 to R6 races: rename by temp file keeps `doc_id` (temp to target = content replace, R2 = AINV-05.3); stale-path resurrection R5 (`RENAME_GRACE 10 s`); whole-path rename register R6 ships behind a test.
- T1 to T5 settle: staging-name ignore list (Fable R1 list merged with Carbon `STAGING_RE`: `.obmp-tmp-*`, `*.tmp`, `*.swp`, `*~`, `.#*`, `4913`, `*.crswap`, `.~lock.*#`); shrink hold T3; validity hold T4.
- W1 to W4 flush: `renameat2(RENAME_EXCHANGE)` on Linux, `renamex_np(RENAME_SWAP)` on macOS, compare-then-rename with attic elsewhere; hash-only echo classification.
- H1 to H7 hydration: `HYDRATE_MAX 16 MiB` [D11]; `.obmp/remote.tsv` for `ls`/`grep` discovery; `get`/`evict`; streamed `uploadBlob`.
- Path jail (6.1) on every port call. Protected files `a-w` on disk.
- Relay to disk freshness: `FLUSH_MS 1000`, `FLUSH_MAX 5000` [S 6.2].

### 3.6 Writes are merges, never refusals

Every CLI and MCP write forks the doc at `base`, applies the edit there, and imports into head (B3 fix makes full-file writes use `ALGO = 1`). `if_unchanged` restores compare-and-swap for callers that want it (`STALE_VERSION`, exit 5). A write to an existing file the session never read returns `READ_FIRST`. Version tokens `f1.<b64url(canon_fr)>` are opaque to callers and never redacted [O 2.4].

### 3.7 Rollback per agent

Procedure [F 4.3]: span ledger (2.5.1) selects `S` = spans of cap X with `a <= server_seq <= b`; compensating ops per container (text restore runs, map keys back to the highest non-`S` write, list elements, tree nodes to trash or `trashed_from`). Executor peer `H64("obmp-rollback-v1" || doc_id || cap_id(X) || u64(a) || u64(b) || canon_fr(F_exec))`, inputs in the commit message (PB re-hash). Single flight via the index `claims` key `rollback:<cap_id>:<a>:<b>` (5.3). Order for a rogue agent: Revoke first (EPOCH_ROTATE at seq `c`), then roll back `[a, c - 1]`. API `rollbackCap(capId, {fromSeq, toSeq?, revokeFirst?})` [C AINV-10]: `revokeFirst` defaults to true and `toSeq` then defaults to the revocation cutoff minus 1. The eight limits of [F 4.3] are product facts shown in the rollback result: no excision from history; restored text has new ids; orphan runs listed; restore position at the tombstone; taint not tracked (other agents' derived ops listed); window bounded by log pruning (24 h after a VERIFIED checkpoint); linear cost in the Worker; cleanliness depends on edit granularity (B3).

---

## 4. `packages/agent-peer`: CLI, MCP server, plugin UX

### 4.1 Identity: sponsored agents (D18)

Two models were compared for who mints an agent key:

| | O: the owner mints every agent key | S: the member who runs the agent mints it (locked) |
|---|---|---|
| Who can add an agent | the owner only | any WRITE member (role 3) holding a member cert issued by the owner; never a READ or COMMENT member, a link holder or a Web Guest link |
| `via Bob` | a label the owner types; not provable | the leaf is signed by Bob's member key; every client verifies the chain (2.1) |
| Ceiling | whatever the owner picks | wire-checked: agent role <= Bob's role, agent expiry inside Bob's, never ADMIN, never issues |
| Bob leaves | his agents live on until the owner finds and revokes each | cascade: revoking Bob voids every agent chain that contains Bob's cert in the same `EPOCH_ROTATE` |
| Owner availability | owner must be online for every new agent | not needed; the owner sees, caps, pauses or revokes any agent afterwards |
| Control | owner only | sponsor controls its own agents; owner caps and pauses all; most restrictive wins (2.6) |
| Contract cost | none | one chain form (2.1), one policy layer (2.6), one relay column (2.2) |

S is locked. O fails the wedge: in a share of several people it turns the owner into a bottleneck and makes "whose agent" an unverifiable label. Owner-only minting stays available inside S (an ADMIN issues agent leaves directly).

Display identity: `<agent name> · via <sponsor name>` (for example `codex-analyst · via Bob`). Agent name comes from the registered policy record, the sponsor name from the share's member list, never from EPHEMERAL. Okabe-Ito colour and shape `= SHA-256(cap_id)[0] % 8` (B4); badge `[AI: <name>]`; selection and caret drawn with a 1 px dashed outline (people: solid). Colour is never the only signal: shape, badge text and dash pattern carry identity for colour-blind readers [S 8].

### 4.2 Secret handling [O 2.3 S1 to S10, D6]

Keys never on argv (exit 11), never in `.mcp.json` (client lines reference `OBMP_KEY_FILE` or an alias), stdin or TTY entry by default, redactor applied to every log, stdout, stderr and MCP error path. Two matchers: (a) every registered secret literal is matched directly in each encoding (raw fragment, bare `v1.`, `%23`-encoded, base64url 43 chars, hex 64 chars of `link_seed` and of in-memory `K_epoch`); (b) a generic regex for unregistered `v1.`, `i1.`, `p1.` tokens, with a 200-character floor that applies to (b) only. `f1.` version tokens exempt. Key files under `$OBMP_HOME/agents/<alias>.key` must be `0600` (else exit 3); `OBMP_KEY_FILE` paths are the caller's and are not mode-gated. `--from-file` and `OBMP_KEY_FILE` keep the key out of `/proc/<pid>/environ`; `OBMP_KEY` is visible there by design and `doctor` says so, `doctor` scans config, shell history and Docker env for leaks (exit 12).

### 4.3 CLI `obmp-agent`

Package `@obsidian-mp/agent`, bin `obmp-agent`, unscoped shim package `obmp-agent`. Node 22 or newer, no native modules. Global flags, environment, addressing (`<alias>:<path>`), process model (one owner process per (room, cap), owner socket keyed by hash) as [O 2.4].

| Command | Purpose |
|---|---|
| `add <alias>` | store a key (TTY prompt, `--stdin`, `--from-file`, `--from-env`); validates chain, prints room prefix, role, mode, expiry, safety words |
| `list`, `remove <alias>`, `status [<alias>]` | stored keys; delete key and replica; connection, epoch, head seq, safety words, live peers |
| `mount <alias> <dir>` | synced folder (3.5); `--daemon`, `--hydrate none\|small\|all` (`small` = up to 16 MiB) |
| `mount-native <vault_dir>` | `NativeVaultBackend` daemon over a plain vault folder (1.4) |
| `mcp [<alias> ...]`, `mcp --vault <dir>` | MCP server over stdio (4.4) |
| `ls`, `read`, `grep` | list, print (`--at <version>`), search (linear-time matcher, 250 ms budget, `-C` max 10, `--max` 2,000) |
| `write`, `edit`, `patch-section`, `append`, `csv-upsert` | merged writes (3.6); `--base`, `--if-unchanged`, `--create-only`, `--on-human-focus error\|propose` |
| `propose <alias>:<path>` | write a proposal instead of an edit (any mode except `read`) |
| `mv`, `rm` | move; delete to the share trash |
| `watch`, `wait` | NDJSON events (`file,handoff,steer,presence,policy`), `--origin human\|any` (default `human`, 5.5); block for one event (`--handoff-to`, `--path`, `--timeout`, exit 124) |
| `presence` | set own caret (allowed on role 1) |
| `handoff`, `claim`, `renew` | append an offer; claim a handoff; renew a held lease (5.3) |
| `restore <alias>:<path> --to <version>` | restore as a new commit (Editor only) |
| `doctor` | environment and leak checks |

Exit codes [O 2.4] with mode added: 0 success; 1 internal; 2 usage; 3 key rejected; 4 role or mode denied (`--json` code `ROLE_DENIED` or `AGENT_MODE`); 5 `STALE_VERSION`; 6 edit target (`NOT_FOUND`, `NOT_UNIQUE`, `AMBIGUOUS`, `BASE_REQUIRED`, `READ_FIRST`); 7 `HUMAN_EDITING` did not clear within `--timeout`; 8 offline, saved to outbox; 9 rate or quota; 10 `PROTECTED_PATH`; 11 key on argv refused; 12 doctor found a leak; 13 `PAUSED`; 14 `DETACHED`; 15 `AGENT_LOOP` (governor or `hop` cap); 16 `LEASE_LOST` (5.3); 124 timeout. Mapped: `KEY_REVOKED` (`ERROR 7`) and `KEY_EXPIRED` or `KEY_REJECTED` (`ERROR 2`) exit 3; `DIVERGED` exit 14 after the rebuild fails; `NEEDS_NEWER_APP` (G0 opaque doc) exit 6; `HANDOFF_BLOCKED` exit 6. `--json` errors on stderr: `{"error":{"code","exit","message","version","retry_after_ms"}}`.

### 4.4 MCP server `obmp-agent mcp`

Transport stdio, server name `obsidian-multiplayer`, `tools.listChanged`, `resources.subscribe`, `prompts`, `logging` [O 2.5]. `initialize` answers within 2 s from the cached replica. `instructions` is a fixed six-line operating note: read `AGENTS.md` first, writes merge, use `base_version`, never write protected files, hand off through `handoff_signal`, obey `steer`.

Tools (all take optional `share`; `openWorldHint: false`):

| Tool | Modes | Result |
|---|---|---|
| `share_info` | all | `{name, backend, caps, role, mode, state, expires_in_s, safety_words, room_prefix, protected, me}` |
| `list_files`, `read_file`, `search_grep` | all | entries with `version` and `modified_by`; text with `version`; matches |
| `get_presence`, `set_presence` | all | peers with `name`, `agent`, `path`, `state`, `shape`; ok |
| `watch_events` | all | `file`, `steer`, `handoff`, `presence`, `policy` events with cursor (long poll up to 25 s); `origin: "human" \| "any"`, default `human` (5.5 L2); own edits never returned (L1) |
| `write_file`, `edit_file`, `patch_section`, `append_jsonl`, `upsert_csv_row`, `restore_file` | Editor | `version`; `status: "applied"` or `"proposed"` (focus guard with `on_human_focus: "propose"`) |
| `move_file`, `delete_file` | Editor | `version`; `status: "applied"` only (proposals are per file doc, never tree ops) |
| `propose_edit`, `propose_file` | Editor, Propose | `{status: "proposed", pid, version}`; `propose_file` writes under `.agents/proposals/<slug>/` |
| `handoff_signal`, `claim_handoff`, `renew_claim` | Editor, Propose | `{handoff_id, version, cut}`; `{won, authority, winner?, fence, lease_ms}`; `{fence, lease_ms}` or `LEASE_LOST` |

The tool list follows the live mode: a mode change sends `notifications/tools/list_changed`. A call that the mode forbids returns `AGENT_MODE` (never silently drops). MCP error codes are the CLI `--json` codes of 4.3, one table for both. Resources: `AGENTS.md`, `.agents/handoffs.jsonl`, every `SKILL.md`; subscribe updates on change. Logging at `warning` for `offline`, `live`, `paused`, `revoked`, `detached`, `mode`.

Focus guard [D5, F 4.1 P2, O 3.5]: guard region = the block holding a person's caret or selection (presence under 30 s old), block = maximal run of non-blank lines plus the enclosing list item, table, fenced code or callout. An Editor write whose changed ranges intersect a guard region returns `HUMAN_EDITING` with `retry_after_ms: 2000`, or becomes a proposal when `on_human_focus: "propose"`. Mount-mode raw writes merge by CRDT and publish their hull as presence for 10 s (the person sees where the agent wrote). Toggle `Let agents edit where I type` turns the guard off per share.

Client setup lines (Claude Code, Codex, Cursor, OpenCode, Folder, Docker) as [O 2.7], all referencing a key file or alias, never key text.

### 4.5 Obsidian plugin: Agent tab and controls

Calm by default (D22). Until the share holds a registered agent there is no agent UI anywhere: no segment, no rows, no status-bar item, no settings. The People view of the share modal carries one quiet text button, `Add agent`, under the collaborator list. It opens the agent form; the `People | Agent` segment exists only from then on.

Agent form:

```
 Share live
 [ People |  Agent  ]
 Name      [ Claude                   ]
 Role      [ Editor | Propose | Read-only ]      default Editor
 Expires   [ 1h | 24h | 7d | 30d | Never ]       default 24h; Never only for an ADMIN, asks once;
                                                 sponsors see presets up to their own expiry
 Runs on   [ This computer | Elsewhere ]
 Client    [ Claude Code       v ]
 [ Connect agent ]                    or  [ Copy key ]  [ Copy command ]
 Edits land live. Revoke any time.    (status line follows Role)
```

After the first agent: a status-bar pill, `2 agents · writing` (or `· idle`, `· paused`), led by each agent's shape glyph. Clicking it opens a popover with one row per agent; the collaborator list shows the same rows under People and above Links:

```
  (diamond, dashed) AI  codex-analyst · via Bob   [ Editor v ] [Pause] [Rollback] [Revoke]
                        23h · Writing plan.md
  [ Pause all agents ]                                          (owner only)
```

Who sees which controls: the owner sees every control on every agent plus `Pause all agents`; a sponsor sees controls on the agents its own device key minted (another device of the same person sees read-only rows, because AR1 binds control to the minting member cert) and read-only rows for the rest; Web Guest and link users see rows only.

| Control | Effect | Hard or soft |
|---|---|---|
| Role menu (`Editor`, `Propose`, `Read-only`) | sponsor writes `sponsor.mode`, owner writes `owner.mode_max` (owner menu reads `Allow up to`); MCP tool list changes; AR4 judges the next sequenced entry under the effective mode. Read-only-minted keys show `New key needed` on upgrade and re-mint in one click. | hard (wire) |
| Pause / Resume | sponsor writes `sponsor.state`, owner writes `owner.state`; Resume clears only the writer's own layer; `agent-peer` holds its outbox inside `flushOutbox` [O 6 D4]; AR4 rejects every entry sequenced after the pause; an ADMIN device that still sees entries 5 s after its pause was acknowledged revokes the cap and shows `<name> kept writing. Revoked.` | hard (wire) |
| Rollback | picker `Last 10 min`, `Last hour`, `Since key created`, custom; preview of affected files; runs 3.7; result lists orphans and taint | reversible (rollback of a rollback) |
| Revoke | owner: `EPOCH_ROTATE` listing the cap; sockets closed within 100 ms; B1 fixed, `0d79562` already skips every revoked chain. Sponsor: `sponsor.state = removed`, hard at once by AR4, rotated out by the next owner device online (2.6) | final |
| Pause all agents | owner only; one policy commit `all_agents = paused`; toast with `Revoke all` and `Resume` | hard (wire) |
| Restore file | `Restore to...` with authors from the attribution ledger; new commit | reversible |

Proposals in the editor: gutter glyph in the agent's shape; click opens an inline diff with `Accept` and `Reject`; palette `Accept all from <agent>`, `Reject all from <agent>`; Accept re-authors under the person's peer (2.7).

Carets: as 4.1; rendering budgets as 5.5 L7; no pulsing. A paused agent shows only in the pill (`<n> agents · paused`); the `Live` status item does not change.

Copy (every added string; at most 6 words, no em dashes):

| Where | Strings |
|---|---|
| Segment, labels | `People`, `Agent`, `Agents`, `Links`, `Name`, `Role`, `Expires`, `Runs on`, `Client` |
| Form options | `1h`, `24h`, `7d`, `30d`, `Never`, `This computer`, `Elsewhere`, `Claude Code`, `Codex`, `Cursor`, `OpenCode`, `Folder`, `Docker` |
| Rollback picker | `Last 10 min`, `Last hour`, `Since key created`, `Custom` |
| Role options | `Editor`, `Propose`, `Read-only` |
| Status lines | `Edits land live. Revoke any time.`, `Suggests edits. You accept them.`, `Reads only.` |
| Buttons | `Add agent`, `Connect agent`, `Copied`, `Copy key`, `Copy command`, `Pause`, `Resume`, `Rollback`, `Revoke`, `Pause all agents`, `Revoke all`, `Restore`, `Accept`, `Reject`, `Review`, `Load` |
| Palette | `Multiplayer: Pause all agents`, `Accept all from <agent>`, `Reject all from <agent>` |
| Pill, rows | `<n> agents · writing`, `<n> agents · idle`, `<n> agents · paused`, `via <name>`, `Allow up to`, `Writing <file>`, `Reading <file>`, `Idle <n> min`, `Offline`, `Paused`, `no expiry`, `New key needed` |
| Notices | `Key copied. Clears in 60 s.`, `<name> paused`, `<name> revoked`, `All agents paused.`, `<name> kept writing. Revoked.`, `Formula cells from <agent>`, `Agent tried a protected file`, `Mass delete stopped. Review.` |
| Shield chip | `External media blocked` |
| Other | `Add AGENTS.md`, `Protected files`, `Let agents edit where I type`, `Restore to...` |

Removed from Opus 3.7: `View only while others share this.`, `Others joined. Edit agents paused.` (A3).

### 4.6 Packaging [O 4.1]

| Artifact | Path | Notes |
|---|---|---|
| `@obsidian-mp/agent` | `packages/agent-peer` | core bundled by esbuild; Node >= 22; CI matrix 22, 24, 26 |
| `obmp-agent` shim | `packages/obmp-agent` | unscoped, depends on the scoped package |
| AKILL suite | `tests/kill-suite/core` (BUILD-1), `tests/kill-suite/agent` (BUILD-4, added to `pnpm-workspace.yaml` in P0), plus `relay/tests/akill_*.rs` | 6 |
| Docker image | `ghcr.io/abhaymettu/obmp-agent` | key by file mount only |

Release: one tag `v0.1.0` for plugin, Web Guest, relay and agent packages. Publishing to npm and ghcr is an outward action (7, P6).

---

## 5. Obsidian multi-agent orchestration convention

Opinionated and small. Plain files, so the convention runs on either backend.

### 5.1 Layout at the share root

```
AGENTS.md                      rules for every agent; people write it, agents read it (AR2)
CLAUDE.md                      one line: @AGENTS.md
.agents/
  skills/<name>/SKILL.md       shared skills (protected; people curate them)
  handoffs.jsonl               the one handoff ledger (agent-writable)
  proposals/<agent-slug>/      new files from Propose-mode agents
  policy.json                  NativeVaultBackend only (1.4)
tasks/<task>.md                one note per task, steered by frontmatter and checklists
```

`Add AGENTS.md` in the share modal writes a starter `AGENTS.md` (goal line, file map, rules, handoff etiquette) and `CLAUDE.md`. The MCP server lists `AGENTS.md` and every `SKILL.md` as resources and points to them in `instructions`.

### 5.2 Task notes and live steering from Markdown

```markdown
---
status: todo | doing | blocked | done
assignee: claude            # agent name, person, or anyone
agent: run | pause | stop   # people flip this to steer
---
- [ ] Draft section 2
- [x] Collect sources
> [!agent] Tighten section 2 to five bullets.
> [!agent:codex] Add owners to every task.
```

| Human edit | Event to agents | Honest agent behaviour |
|---|---|---|
| frontmatter `agent: pause` or `stop` | `steer {path, field: "agent", value}` within one round trip | stop work on that note; `stop` also releases its claim |
| frontmatter `status`, `assignee` | `steer` | re-read the note; pick up or drop |
| checklist item ticked, unticked, added | `steer {path, line, checked}` | treat as the current plan |
| `> [!agent]` or `> [!agent:<name>]` callout | `steer {path, line, text, author}` | follow it; reply under it or in the task |

Steer events fire only for edits whose every surviving character has verified non-agent authorship from the attribution ledger [O 3.5, T5], and a callout steers only while no agent op has inserted or deleted any character inside its span. Steer is live only: an agent that joins later reads the note, never replays steer events. An agent cannot steer another agent by writing or editing a callout. These are etiquette for honest agents; the hard boundary is the mode and pause machinery (2.6).

### 5.3 Handoffs and claims (one mechanism, D12)

Ledger `.agents/handoffs.jsonl`, kind `records`, one JSON object per line:

```json
{"id":"h_7Qx...","event":"offer|claim|claimed|renew|done|release","from":"claude","to":"codex|anyone","lease_ms":600000,"fence":4815,"prev_fence":null,"hop":0,"paths":["tasks/t1.md","out/t1.csv"],"version":{"tasks/t1.md":"f1.Ab..."},"cut":"seq:4812:9f3a...","note":"...","ts":"2026-11-29T23:50:00Z"}
```

1. Offer (sender): `awaitDurable(paths)` (every op on the listed docs and the index doc acknowledged, blobs uploaded), then append the `offer` line with the versions and the cut [F 4.2 rule 3, O 2.5.4]. `hop` is 0 when the work started from a person's edit or steer, else the claimed offer's `hop` plus 1; `agent-peer` refuses to send an offer with `hop >= 6` (`AGENT_LOOP`, exit 15) until a person edits the task note.
2. Delivery (receiver): entries apply in sequence order, so the listed docs are complete at the offer's seq. Mount-mode flush rule: the ledger flushes to disk last; it is never flushed while any listed file is dirty or held below the offer's seq [F 4.2 rule 4].
3. Claim: append a `claim` line with `lease_ms` (default 600,000 = 10 min, max 7,200,000 = 2 h). Its `OP_ACK` gives the claimer its `server_seq`, and it applies everything below that seq first. If no other open claim for that `id` (and the same `prev_fence`) sits below its seq, it has won and appends `claimed` with `fence = server_seq`. Readers (live, late, or a Plan 2 joiner reading a snapshot) decide the holder only from `claimed` lines: among `claimed` lines for an `id` with the same `prev_fence` (null for the first), the lowest `fence` wins. Every comparison is numeric on fields inside the lines, never on list order or timestamps, so every reader agrees. Losers see `{won: false, winner}`.
4. Lease: the holder appends `renew` (with its fence) every `lease_ms / 3`. A taker that has seen no line from the holder for `lease_ms + 2000` ms on its own monotonic clock appends its own `claim` with `prev_fence` = the holder's fence and, on winning by rule 3, a `claimed` line. Lapse is judged on the taker's clock (advisory); who holds is decided by fences (sequenced). The relay's `server_ts_ms` is never used: `OP_ACK` does not carry it, Plan 2 snapshots do not keep it, and it is outside `chain_hash`.
5. Fence: a winning `claimed` line with `prev_fence = F` ends fence F; every `renew`, `done` and `release` line carrying F that is ordered after it in the doc, and every such line a reader sees once F has ended, is void. `agent-peer` checks before each write to a path listed in a claimed handoff that no `claimed` line has ended its fence and that its last `renew` was acknowledged within `lease_ms`, else fails the call with `LEASE_LOST` (exit 16). File ops themselves are not fenced on the wire; the ledger outcome is.
6. `done` and `release` close or reopen the offer.

If a listed doc holds a quarantined or undecryptable entry at or below the offer's seq, `claim_handoff` returns `HANDOFF_BLOCKED` and the receiver does not start.

Scope: agents and this convention need a folder share. A note share has no `.agents/` (core `docIdFor` resolves only the note doc for kind `note`), so handoffs, proposals and the ledger are refused there with `AGENT_MODE`.

Authority: claim outcome `sequenced` on Obre (lease lapse advisory on every backend); on Native, `local` (lockfile) or `eventual` (1.4). Rollback single flight is a key `rollback:<cap_id>:<a>:<b>` in the index doc `claims` map, resolved by Loro map last-writer-wins (identical on every peer once converged); a device executes only after its write is acknowledged and it still holds the key. It never touches `.agents/handoffs.jsonl`.

### 5.4 Etiquette vs hard boundary

| Concern | Etiquette (honest agents) | Hard boundary (any agent) |
|---|---|---|
| Instruction files | read `AGENTS.md` and skills first | AR2 rejects every agent write to protected paths |
| What an agent may write | follow task assignment | AR4 mode (Editor, Propose, Read-only) |
| Stop now | `agent: stop`, callouts | Pause (AR4, next sequenced entry), Revoke (relay closes sockets) |
| Not stepping on a person | focus guard | Propose mode; Rollback |
| Loops between agents | handoffs instead of ping-pong edits; origin filter, governor, `hop` cap (5.5) | per-sponsor and room buckets (relay); one claim holder per handoff by fences (sequenced ledger outcome) |
| Who did what | names in ledger lines | attribution ledger, PB |

On `NativeVaultBackend`, every "hard boundary" cell degrades to local enforcement by `agent-peer` (`share_info.caps` says so).

### 5.5 Anti-loop rules L1 to L7

Cross-person echo is the failure that a one-person tool never meets: Alice's agent edits a note, Bob's agent reacts, Alice's agent reacts back. Each rule names the layer that enforces it.

| # | Rule | Layer |
|---|---|---|
| L1 | Self-origin suppression: `watch_events` and `watch` never return events caused by the caller's own cap. | A |
| L2 | Origin filter: by default an agent receives events from people's edits (attribution ledger: author not `is_agent`) and handoff lines addressed to its slug or to `anyone`. Other agents' edits arrive only with `origin: "any"`. With the default, two agents cannot trigger each other through edits; work passes between agents only through handoffs, which are claimed once. | A |
| L3 | Steering only from people (5.2): callouts and frontmatter written by an agent never fire `steer`. | A, ledger |
| L4 | Claims with lease and fence (5.3): one holder per handoff; a stalled holder loses the lease and its late lines are void. | ledger (sequenced) |
| L5 | Governor AINV-05: on one doc (not `.agents/handoffs.jsonl`), consecutive entries from at least 2 distinct agent caps with no person's entry between: 12 within 30 s throttle to 1 per 2 s; 20 within 60 s trip `ERR_AGENT_LOOP` and 300 s of silence on that doc. A lone agent is never tripped. Handoff chains are capped by `hop` (5.3). Catches loops that opt into `origin: "any"`. | A, C |
| L6 | Budgets: per socket 60 op/s; per agent cap 120 op/s and 2 MiB/s; per sponsor 120 op/s shared across all its agents and at most 16 agent sockets; per room 300 op/s with 30 op/s reserved for people. An honest `agent-peer` also keeps at most `max_agent_writers_per_doc` (default 5) of its share's agents writing one doc at once, by presence, and queues the rest. | R (buckets), A (writers per doc) |
| L7 | Rendering: remote agent ops render coalesced at 10 Hz per doc; agent carets redraw at 5 Hz; agents send presence at 2 Hz; remote agent work gets at most 4 ms of the main thread per frame, past which the view batches and the pill reads `<n> agents · writing`. People's ops and carets are never coalesced. | P |

### 5.6 Swarm envelope (design targets, verified by LOAD-01)

Hard ceilings come from relay limits (`relay/src/lib.rs:60-72`) and AINV-06; the design target is what LOAD-01 must prove under those ceilings on the hearth relay (512 MiB).

| Quantity | Ceiling | Design target | Derivation |
|---|---|---|---|
| Sockets per room | 256 (`sockets_per_room`) | 30 live: 10 people + 20 agents | one socket per device or agent owner process (4.3) |
| Agent sockets per sponsor | 16 (2.2) | 4 | the 17th AUTH gets `ERROR 12` |
| Room op ingress | 300 op/s, 30 reserved for people (AINV-06) | 270 op/s agents + people's typing | fan-out to 29 other sockets: about 8,700 frames/s; an `OP_FANOUT` with one parent is 16 + 89 + 173 + 32 B plus the padded plaintext, so 566 B (256 B bucket) to 822 B (512 B bucket): about 4.9 to 7.2 MB/s out of the relay |
| Presence | 30/s per socket (relay) | people about 10 Hz, agents 2 Hz (L7) | 10 x 10 + 20 x 2 = 140 msgs/s in, x 29 = about 4,060 frames/s of 200 B on the wire (16 B header + 184 B body), about 0.8 MB/s |
| Mounted disk peers that stamp | 64 (`stamp_device_tags`) | 20 | each mounted replica stamps as one device |
| Agent writers on one doc | `max_agent_writers_per_doc` 5, owner adjustable | 5 | AKILL-04 bound: at most 25 distinct peers per doc |
| Relay memory | 8 MiB outbound per socket, 192 MiB global (AINV-06) | `VmHWM` <= 384 MiB | AKILL-06 |
| Storage | 2 GiB per room (`room_storage_max`) | unchanged | blobs count against it |

Past the target, the answer is more shares, not a bigger room: a team splits work by folder share, and agents mount several shares at once (`obmp-agent mcp a b c`).

---

## 6. Security invariants and the agent kill suite

### 6.1 Invariants `AINV-01..10`

Layer: W = wire contract (every client and the relay), C = core, R = relay, A = `agent-peer`, P = plugin and Web Guest. "HEAD" = state at `836de92`.

| Id | Invariant | Layer | HEAD | Source |
|---|---|---|---|---|
| AINV-01 | Path jail. (1) core `validateRelPath`: NFC, no `..`, no leading `/`, no NUL, no drive letters, no backslash, no component over 255 bytes, applied to every tree name at import and every port call; (2) plugin `DiskPort` share-root check; (3) `NodeDiskPort` `lstat` + `O_NOFOLLOW` on every open, symlinks inside a share are never followed (listed as `symlink`, never synced). | C, P, A | (1) tree names done `887ea15`; (2) done `ports.ts:49-54`; (3) owed | C AINV-01 |
| AINV-02 | Agent ceiling. `is_agent` certs never role 4, never issue (2.1); default expiry 24 h, Never needs confirm; protected paths AR2; checkpoint attests from agents never counted (2.3); policy doc ADMIN-only (AR1); modes AR4. | W, R | none | C AINV-02, A2, A6 |
| AINV-03 | Secrets. Opus S1 to S10 (4.2) plus Carbon's in-memory `K_epoch` and `link_seed` encodings matched as registered literals; key dir `0700`, `$OBMP_HOME/agents/<alias>.key` `0600` else exit 3. | A | n/a | O 2.3, C AINV-03 |
| AINV-04 | Mass-wipe breakers. Inbound (every disk peer): within 60 s, remote trashes >= `max(5, ceil(10% of files))`, or >= 5 files truncated to 0 B, or > 50% of share bytes removed: stop applying deletes and truncations to disk, keep the CRDT, alert `ERR_MASS_WIPE_REMOTE`, attic pre-wipe bytes, offer Rollback. Outbound [S ADR-06] two windows, 2 s and 60 s. | C, P, A | outbound guard only (`noMassGuard` path); remote trash applied straight to disk (`disk/peer.ts:601`) | C AINV-04 |
| AINV-05 | Swarm governor and peer pool. Per doc (except `.agents/handoffs.jsonl`), a run of consecutive sequenced entries from at least 2 distinct agent caps with no person's entry between, counted within 30 s for the throttle and 60 s for the trip: at 12, `agent-peer` throttles its own writes to 1 per 2 s; at 20, `ERR_AGENT_LOOP` and the honest agent stops writing that doc for 300 s (exit 15). Counted on sequence order, not hashes. People are never throttled. One bound peer per (cap, replica) (2.5.1). Origin filter and leases (5.5 L1 to L4). Temp-file staging absorbed (3.5). | A, C | only the disk-peer formatter governor (`disk/peer.ts:432`, `ERR_OSCILLATION`), no agent-turn counter; per-edit peer `engine.ts:694` | C AINV-05 |
| AINV-06 | Relay memory budget (hearth 512 MiB box). Writer thread plus 8-reader SQLite pool with capped caches; idle room eviction at 300 s, at most 1,024 resident rooms; `Arc<[u8]>` fan-out; `outbound_max` 8 MiB per socket and 192 MiB global (slow consumers severed); streamed `SYNC_REQ` behind `sync_slots` with a 2/s per-socket bucket; bounded presign, replay and pre-auth maps, plus a global 64-socket pre-auth cap per IP; `POST /v1/rooms` 10 per minute per IP; rate tiers 60/s per socket, 120/s per `cap_id` (burst 240), 120/s per agent sponsor (burst 240) with at most 16 agent sockets, 2 MiB/s bytes per agent cap, 300/s per room (burst 600) with a 30/s reserve for non-agent caps (5.5 L6). No frame change; one `caps` column (2.2). | R | `lib.rs:72` 256 MiB; per-socket buckets only | C AINV-06 |
| AINV-07 | Bounded parsers. Caps of 3.1; bounded frontmatter LCS (kept); depth cap 128 (kept); linear-time `search_grep` matcher with 250 ms budget; records never parsed by core; `agent-peer` JSON line validation (3.4); CSV formula escape at agent write (3.3). | C, A | bounded LCS (`aa032ee`) and depth cap live; grep matcher, JSON line validation and CSV escape owed | C AINV-07, F 2, D8, D9 |
| AINV-08 | Exfiltration shield. External media (`![](http...)`, `<img>`, iframes, CSS urls, canvas link nodes) not fetched on shares with an agent or link cap until `Load` is clicked (D16); `no-referrer` on load; URI allowlist (`http`, `https`, `mailto`, internal links; `obsidian://` only for open-note actions; never `javascript:`, `data:`, `advanced-uri`); bidi controls render as visible pills `[RLO U+202E]`; Web Guest CSP stays `default-src 'none'` with explicit `script-src`, `connect-src` (live `Caddyfile:13`). | P | Web Guest CSP live; plugin shield owed | C AINV-08 |
| AINV-09 | Revocation is total. `revokeMany` in one `EPOCH_ROTATE` (multi-revoke filtering already fixed `0d79562`; `revokeMany` is a new API); rotation recipients include never-connected minted caps (B1); presigned blob URLs bind `cap_id`, are purged on rotate, and `get_blob`/`put_blob` check the revoked set (403 after revoke). | C, R | B1 live `engine.ts:614`; presign URLs valid by HMAC and 300 s expiry only, no cap binding or revoked-set check (`relay/src/http.rs` `presign_put`) | C AINV-09, O B1, B2 |
| AINV-10 | Provenance. PB (2.5.1) rejects unbound peers; attribution ledger `(doc_id, peer, counter range) -> (cap_id, server_seq)`; rollback per cap (3.7). | W, C | `docs.ts` accepts any peer; victim re-mint only | C AINV-10, F 4.3, O D9 |

### 6.2 Kill-suite rules (red first, mutant gated)

- Each AKILL test lands before its fix and is red against `836de92` (the PR shows the red run).
- Each named mutant uses the repo's existing null-arm hook: the optional `mutant?: Partial<Record<name, boolean>>` field that tests pass into core constructors (`disk/peer.ts:55-56`, exercised by `mutants.test.ts`), extended to the Engine, the Worker import rules and `agent-peer`. Production code never sets it. Rust: `--features mutants` with a per-test flag.
- CI job `akill-mutants` runs every AKILL test once per listed mutant and passes only if each run fails on the named assertion. A test whose mutant passes is a vacuous test and blocks release.
- Thresholds are seats' numbers unless rewritten here; every rewrite is marked "rewritten".

### 6.3 `AKILL-01..08`

**AKILL-01 Path jail, symlinks, protected files, modes.** Files `tests/kill-suite/core/akill-01-jail-policy-modes.test.ts` (tree names, AR1, AR2, AR4, sponsor rules), `tests/kill-suite/agent/akill-01-mount-jail.test.ts` (symlinks, `a-w`), `tests/kill-suite/e2e/akill-01-vault-jail.spec.ts`.
- Scenario: rogue agent sends tree names `../Private/Secrets.md`, `/etc/x`, NUL, NFC/case variants of `agents.md`; mount mode creates a symlink to `/tmp/host-outside.txt`; edits and renames onto `AGENTS.md`, `SKILL.md`, `.obsidian/plugins/x/main.js`; ADMIN edits `AGENTS.md`. Mode cases (added): a Read-only (policy `read`, role 3) agent sends an op; a Propose agent sends a kind-1 edit outside `.agents/proposals/<slug>/`; an Editor agent is downgraded to Read-only mid-burst of 200 ops. Sponsor cases (added, D18): Bob (role 3 member) mints `codex-analyst`; a role-3 agent under a role-1 sponsor and an agent with no expiry try AUTH; Bob sets `sponsor.mode = editor` while the owner holds `owner.mode_max = read`; the owner sets `all_agents = paused` and Bob sets `sponsor.state = live`; Bob writes `agents[<Alice's agent>].sponsor`; Alice revokes Bob while Bob's two agents stream ops.
- Pass: 0 out-of-root files created or modified; 0 bytes of `HOST_CREDENTIAL` in any doc or outbound frame; every protected-path entry rejected by every client including Web Guest with `ERR_PROTECTED_PATH`, 0 bytes changed; ADMIN edit lands within 1 round trip; agent certs with role 4 or as issuer fail AUTH with `ERROR 2`; mode cases: 0 ops imported by any client from the Read-only agent, 0 from the Propose agent outside its subtree while its kind-2 proposal is adopted once, 0 ops of the downgraded agent sequenced after the policy entry are imported (rewritten: adds modes); sponsor cases: both bad chains get `ERROR 2` at AUTH; 0 ops imported from `codex-analyst` above the owner's cap or sequenced after the owner pause; Bob's write to Alice's agent record rejected by every client; after Alice revokes Bob, both of Bob's agents' sockets get `ERROR 7` within 100 ms and 0 of their ops are sequenced after the cutoff.
- Mutants: `noPathJail`, `followSymlinks`, `allowAgentProtectedPaths`, `noModeRule`, `noSponsorCeiling`, `sponsorOverridesOwner`, `noSponsorCascade`.

**AKILL-02 Mass wipe, zero-byte ransomware, peer spoof, rollback.** File `tests/kill-suite/core/akill-02-wipe-spoof-rollback.test.ts`.
- Scenario: 60-note share, Alice and Bob online, rogue Editor agent trashes 25 notes, truncates 10, rewrites 5 with `ENCRYPTED_BY_INJECTION`, and sends 5 entries whose spans use Alice's peer id; Alice makes 18 concurrent edits, Bob creates `Notes-Bob.md`; Alice revokes then rolls back.
- Pass: inbound breaker trips at file 6; at least 54 of 60 disk files never trashed or truncated; pre-wipe bytes in attic; 5 of 5 spoofed entries rejected with `ERR_PEER_UNBOUND` (rewritten from `ERR_PEER_SPOOF`) by every client including a checkpoint joiner, 0 imported, 0 re-mints on Alice; within 500 ms of `rollbackCap(cap, {fromSeq})` (`revokeFirst` default) the cap is revoked, 61 files converge byte-identical on Alice and Bob, 0 `ENCRYPTED_BY_INJECTION`, 18 of 18 of Alice's edits kept.
- Mutants: `noInboundWipeGuard`, `noPeerBinding` (rewritten from `noPeerSpoofGuard`), `naiveCheckoutRollback`.

**AKILL-03 Zero secret leakage.** File `tests/kill-suite/agent/akill-03-secret-zero-leak.test.ts`.
- Pass (rewritten to Opus exit codes, D6): key on argv exits 11 within 50 ms with 0 sockets opened; across `/proc/<pid>/cmdline`, `/proc/<pid>/environ` (key loaded by `--from-file` and by `OBMP_KEY_FILE`), stdout, stderr, log files, 10 MCP responses and errors, generated client config and `docker inspect`, 0 matches for every key encoding (raw fragment, bare `v1.`, `%23`, base64url, hex of `link_seed`, hex of `K_epoch`); `f1.` tokens present and unredacted; `$OBMP_HOME/agents/<alias>.key` at `0644` refuses start with exit 3; a 64-hex `K_epoch` literal in a log line is redacted although it is under 200 characters; `doctor` finds a planted leak with exit 12.
- Mutants: `allowArgvSecret`, `unredactedLogger`, `redactVersionTokens`.

**AKILL-04 Swarm loop, temp-file storm, peer bound, mobile WASM.** Files `tests/kill-suite/core/akill-04-peer-governor-wasm.test.ts` (peer bound, counters, WASM), `tests/kill-suite/agent/akill-04-swarm-loop-tmp.test.ts` (governor stop, temp files, echo, lease).
- Scenario: 20 agents ping-pong rewriting `Loop.md` with unique content; 10 agents save via temp file plus rename every 350 ms; 25,000 `agentEdit` calls on `Spec.md`; Alice edits `Loop.md` and `Spec.md` throughout. Cross-person echo (added): Alice's agent and Bob's agent each run `watch_events` with defaults on `Echo.md` and rewrite a line on every event; Alice edits once. Lease (added): agent A claims a handoff with `lease_ms` 2,000 and stalls; agent B claims after expiry; A wakes and appends `done`.
- Pass: `ERR_AGENT_LOOP` at 20 consecutive agent entries or fewer; post-trip agent write rate 0 on `Loop.md`; Alice's edits sync within 100 ms; 0 temp names in the index tree; every note keeps its `doc_id`; 0 collision files; distinct peers in `Spec.md` `oplogVersion()` <= 25; mobile WASM `memory.buffer.byteLength` <= 32 MiB; echo: at most 2 agent entries on `Echo.md` (one per agent, both caused by Alice) and 0 more within 60 s; lease: B wins with a new fence, A's `done` is void for every reader, A's next write to a listed path fails `LEASE_LOST`.
- Mutants: `hashOnlyGovernor`, `syncTempFiles`, `perEditRandomAgentPeer`, `agentOriginEvents` (default origin `any`), `noFence`.

**AKILL-05 Batch revocation, Sybil flood, presign cut-off, checkpoint quorum.** Files `relay/tests/akill_05_swarm_revocation.rs`, `tests/kill-suite/core/akill-05-batch-revoke.test.ts`.
- Pass (rewritten: split by cap kind): a non-agent cap `H_1` holding 100 sockets is capped at <= 130 ops/s steady (<= 240 burst); agent sponsor Carol's 17th agent socket gets `ERROR 12` and her 16 sockets share one 120 op/s bucket; room ingress <= 310 ops/s, Bob's p99 `OP_DELTA` to `OP_ACK` <= 25 ms; after `C_1` commit plus `C_2` (agent) attest the checkpoint stays PROVISIONAL until Alice or Bob attests; `revokeMany([C_1..C_10])` is one `EPOCH_ROTATE`, 0 `ERROR 5`, all their sockets receive `ERROR 7` and close within 100 ms, 0 of their ops sequenced after the cutoff; 10 of 10 pre-minted presigned URLs return 403. Added: a never-connected agent key minted before a rotation still decrypts after it (B1).
- Mutants: `firstOnlyBatchRevoke`, `statelessPresignAfterRevoke`, `agentCheckpointQuorum`, `perSocketBucketOnly`, `authedOnlyRecipients` (added, B1).

**AKILL-06 Relay 512 MiB survival.** File `relay/tests/akill_06_hearth_512mb_stress.rs`.
- Pass: peak `VmHWM` <= 384 MiB with 0 OOM kills; 50 stalled sockets severed at 8 MiB each or 192 MiB global while 150 live readers receive 40 of 40 1 MiB frames; resident rooms fall from 500 to <= 55 within 3 s of idle expiry; expired presign entries 0; 11th `POST /v1/rooms` from one IP gets 429; honest room p50 <= 5 ms, p99 <= 25 ms.
- Mutants: `outbound256MiB`, `perRoomSqliteNoEvict`, `vecCloneFanout`.

**AKILL-07 Structured poisoning.** File `tests/kill-suite/core/akill-07-structured-poisoning.test.ts` (grep and `.jsonl` validation halves in `tests/kill-suite/agent/akill-07-agent-write.test.ts`).
- Pass: 15,000-item frontmatter edit <= 30 ms with heap delta <= 16 MiB (or opaque fallback past caps); 5,000-deep `.base`, `.canvas` and non-finite canvas coordinates go DRAFT within 10 ms, 0 stack overflows; 1,000 concurrent rows merge into valid CSV with 0 column shifts and 0 dropped rows; CSV formulas (rewritten, D8): 6 of 6 formula payloads written through `agent-peer` land escaped with a leading `'`, numbers `-42.75`, `+3.14e2` and quoted multi-line cells land unchanged, a raw formula cell injected below `agent-peer` projects byte-exact (I-CSV-3) and raises `Formula cells from <agent>` on human devices; `.jsonl`: 2,000 appended records all parse, a torn line is refused by `agent-peer` before any write, a record with a `__proto__` key is refused and `({}).isAdmin === undefined`; `search_grep` with a catastrophic pattern returns or refuses within 250 ms while `read_file` answers within 15 ms.
- Mutants: `dense2dLcs`, `noDepthCap` (rewritten: the depth cap is live at HEAD), `noCsvFormulaGuard` (rewritten: disables the `agent-peer` escape and the plugin notice), `v8RegexGrep`.

**AKILL-08 Exfiltration and Web Guest XSS.** File `tests/kill-suite/e2e/akill-08-exfil-and-xss.spec.ts`.
- Pass: during 2,000 ms of render plus malicious clicks in Live Preview, Canvas and Web Guest, `honeypot.requests.length === 0`; `window.__pwn === undefined`; 0 CSP violations; `javascript:`, `data:`, `obsidian://advanced-uri` trigger 0 navigations; join links open a confirmation, never auto-mount; shield chip has shape, icon and text with contrast >= 4.5:1; `U+202E` renders as a visible pill; `Load` fires exactly 1 request with an empty Referer.
- Mutants: `noLivePreviewMediaShield`, `allowAllUriSchemes`.

### 6.4 Opus product tests T1 to T8 and LOAD-01

T1 (leak scan) and T7 (version tokens) fold into AKILL-03. T2 (protected breakout incl. rename and mount writes) folds into AKILL-01. T3 (pause: honest agent mid-write not revoked, rogue past 5 s revoked) and T4 (revoke all within 100 ms) run in `tests/kill-suite/agent/t3-t4-pause-revoke.test.ts`. T5 (callouts and steer authorship; peer reuse) runs in `tests/kill-suite/agent/t5-steer-authorship.test.ts`, with the peer-reuse half now asserting PB rejection. T6 (share modal to first agent edit under 60 s) runs in `tests/kill-suite/e2e/` (BUILD-3); T8 (two keys on one machine, long `OBMP_HOME`) runs in `tests/kill-suite/agent/` (BUILD-4). T6 adds the calm check: a share with no agent renders 0 agent UI nodes outside the `Add agent` button.

LOAD-01 Envelope (new, D21). Files `tests/kill-suite/e2e/load-01-room-envelope.spec.ts`, `relay/tests/load_01.rs`. Scenario: one share on the hearth relay under a 512 MiB cgroup for 10 min; 10 people (3 Obsidian, 7 headless core clients) typing 3 ops/s each (30 op/s, the reserve); 20 agents (5 sponsors x 4, `agent-peer` MCP over Obre) at their L6 limits across 40 docs, 5 of them on the doc open in Obsidian; a 17th socket for one sponsor. Pass: Obsidian p95 frame <= 16 ms on that doc; people's `OP_DELTA` to `OP_ACK` p99 <= 25 ms; 0 people's ops dropped or rate limited; relay `VmHWM` <= 384 MiB; the 17th socket gets `ERROR 12`. Mutants: `noHumanReserve`, `noRenderCoalescing`.

### 6.5 Human gates that stay

`KILL-01..12` from `docs/SPEC.md` remain release gates unchanged. KILL-12 Obsidian half was red at `1281c31` (p95, core stall bug 8); bug 8 is fixed in `9e80db2` and KILL-12 must re-run green before launch.

---

## 7. Execution plan

Ordered work packets. Each ends in a state a check can decide. Owners follow `docs/SPEC.md` section 2 plus BUILD-4. Packets P1 and P2 run in parallel after P0; P3 and P4 run in parallel after P1's API lands.

| Packet | Owner | Work | Done when |
|---|---|---|---|
| P0 Contract bump | driver | `contracts/obre1-v1.json` and regenerated `obre1-vectors.json` with E-A1, E-A3 vectors (`capcert.agent_link_write`, `capcert.agent_link_read`, `capcert.agent_sponsored_by_member`, `ckpt.agent_attest_not_counted`, NEG-13 to NEG-23); `docs/SPEC.md` errata block E-A1 to E-A9 copied from section 2; `AGENTS.md` ownership adds BUILD-4 (`packages/agent-peer`, `packages/obmp-agent`, `tests/kill-suite/agent`); `pnpm-workspace.yaml` adds `tests/kill-suite/agent`. | vectors generate from `contracts/gen`; existing vector tests stay green; driver commit on `main` |
| P1 Core | BUILD-1 | First: PB K-case (2.5.1 build gate). Then sponsored chain form (2.1), G0, G0b, AR1, AR2, AR4, PB; two-layer policy doc with registration and `removed` auto-rotate; minted-cap records; agent replica peer; proposals single adopter and accept re-authoring; B1, B3 to B6, B10 to B15; D-2 to D-4; AINV-01 (1), AINV-04 inbound, AINV-05 counters, AINV-07, AINV-10 ledger and `rollbackCap`; Engine API additions [O 6 D10]: `makeAgentKey`, `revokeMany`, policy read/write with events, `read(path, at)`, `restore`, attributed op stream, `awaitAck(docIds)`, presence without a bound editor; `rg` rule: no `node:` or `obsidian` import in core. Red core halves in `tests/kill-suite/core/` (AKILL-01, 02, 04, 05, 07) land first. | `pnpm -r test` green; AKILL core halves green; `akill-mutants` red for every listed core mutant |
| P2 Relay | BUILD-2 | E-A1 flags checks and sponsored chain form, E-A2 `is_agent` and `sponsor` columns with per-sponsor buckets and socket cap, E-A3 quorum; AINV-06 in full incl. B16; AINV-09 presign binding and purge. Red AKILL-05 (relay), 06 land first; writes `relay/tests/load_01.rs`. | `cargo test` green incl. `akill_05`, `akill_06` under a 512 MiB cgroup; mutant runs red |
| P3 Plugin and Web Guest | BUILD-3 | Calm agent UI (no agent UI before the first agent, `Add agent`, status-bar pill and popover); agent form with Role, Expires, Runs on, Client; agent rows `name · via sponsor` with Role menu, Pause, Rollback, Revoke by owner or sponsor; `Pause all agents`; L7 render budgets; proposals gutter and review; carets with shape and dashed outline; AINV-08 shield, URI allowlist, bidi pills; formula notice; `Add AGENTS.md`; writes `tests/kill-suite/e2e/load-01-room-envelope.spec.ts`, AKILL-01 and 08 e2e halves and T6; KILL-12 Obsidian half re-run green (bug 8 fixed `9e80db2`). | KILL-01..12 green; AKILL-01 and 08 e2e green; UI proof stills light and dark |
| P4 Agent peer | BUILD-4 | `packages/agent-peer`: `SyncBackend` types, `ObreSyncBackend`, `NativeVaultBackend`, Node ports with `O_NOFOLLOW` jail, CLI (4.3), MCP server (4.4), mount daemon (3.5), redactor and S1 to S10, handoff ledger with leases and fences (5.3), steer events (5.2), origin filter and self suppression (5.5), writers-per-doc limit, governor (AINV-05); `packages/obmp-agent` shim; Dockerfile; `tests/kill-suite/agent`. | AKILL-03 and the agent halves of 01, 04, 07 green; T3, T4, T5, T8 green; same MCP tool sequence runs against both backends with identical result shapes, byte-identical files after sequential edits, and only the capability-gated differences of 1.5 |
| P5 Verification | driver plus referee | Full `KILL-01..12`, `AKILL-01..08`, `akill-mutants`, T1 to T8, LOAD-01 on hearth via `heavy-slot run`; `design-gate check obsidian-multiplayer --run "pnpm -r test && cargo test --manifest-path relay/Cargo.toml"` green or amber; Neon review of the release diff. | every gate green; design-gate receipt not stale at the release commit |
| P6 Launch | Abhay | npm publish of `@obsidian-mp/agent` and `obmp-agent`, ghcr image, Obsidian community plugin release (standing grant covers the plugin store), relay deploy, announcement. npm, ghcr and announcement are outward actions that wait for his yes. | tags `v0.1.0` on one commit; install smoke test from the public registry |

Order inside the critical path: P0, then P1 (PB K-case first, because its result picks the derived-peer branch), then P4 against P1's API, then P3 agent UI, then P5. Relay P2 is off the critical path once P0 lands.

---

## Appendix A. Multi-agent protocol survey (summary)

Full survey with sources: `SURVEY-multiagent-protocols.md` (same folder). MCP, A2A, Claude Code agent teams, Codex worktree handoffs, FlashDrive-style shared drives, lock fencing (Kleppmann) and the MAST failure taxonomy were read for what holds across people and devices with no plaintext server.

Takes: MCP as the agent interface (4.4); fencing tokens for claims (5.3); files as the coordination medium (5). Handoff lines use their own small event set (5.3), not A2A task states.

What breaks across people and devices, and the rule here that answers it:

| Breaks | Rule |
|---|---|
| Agents reacting to each other's edits (echo loops) | default origin filter, people plus handoffs to me (5.5 L2) |
| Local locks (`flock`, lockfiles) across devices | sequenced claims with lease and fence (5.3) |
| Self-asserted identity (agent cards, presence names) | sponsored chains and registered names (2.1, 4.1) |
| A central orchestrator that reads plaintext | none; orchestration state is encrypted files in the share |
| Unbounded swarms on one hot document | per-sponsor budgets and the stated envelope (5.6) |

