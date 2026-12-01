# BUILD-1: `@obsidian-mp/core`

The engine: Loro documents, Disk-as-a-Peer, OBRE-1 crypto and wire, room sync, the engine Worker. SPEC sections 4 to 7
are the design; this file records how the code maps to them and the choices SPEC left open.

## Module map

| Module | SPEC | Role |
|---|---|---|
| `src/ports.ts` | 4.1 | public types, verbatim; `createEngine` re-export |
| `src/wire/` | 5.1, contract | every frame and struct; the only code that knows byte layouts; caps checked at decode |
| `src/crypto/primitives.ts` | 5.0 | SHA-256, HKDF, BLAKE3, XChaCha20-Poly1305, X25519 (zero shared secret rejected), Ed25519 strict: S < L, canonical y, small order rejected, cofactorless |
| `src/crypto/obre1.ts` | 5.2 to 5.15 | key schedule, CapCert chains, pad, hedged nonce, ClientOp build/open (sig, t_commit, AEAD, unpad, in that order), chain hash, safety fingerprint, EPHEMERAL, epoch records and wraps, checkpoints, attachments (WebCrypto AES-GCM), fragment, peer ids, stamps, HTTP signature |
| `src/sync/room.ts` | 4.4, 5.6 to 5.11, 5.14, 5.19 | handshake and plans, outbox in StorePort, chain verification, equivocation, epoch rotate, compaction election and attestation, presence, cert cache |
| `src/doc/docs.ts` | 4.2, 5.7 B18 | per-share LoroDocs plus the index doc; oversize split via `updates-in-range`; UndoManager per doc |
| `src/doc/fm.ts`, `src/doc/structured.ts` | 7.1 to 7.3 | frontmatter entry map; Canvas and Bases as id-keyed maps, file always emitted from the model |
| `src/disk/` | 6.1 to 6.10 | per-file state machine, shadow, CAS flush through `DiskPort.process`, ingest with ALGO = 1, stamps, repair and mapped re-delete, three-way rejoin merge |
| `src/worker/` | 4.3 | lazy Worker, RPC with clock forwarding, hydration caps, recycle, 300 ms decode watchdog, batch import with one-by-one fallback |
| `src/engine.ts` | 4.1, 7.4 | shares, links, invites, revoke and rotate, bind, agent edits, tree projection |

## Choices SPEC left open

- Tree projection (7.4): a node name is one path segment. `/`, `\`, NUL and control characters escape as `%XX`; `.` and `..` become `%2E` runs; an empty name is not projected. `DiskPeer.abs` refuses any relative path with an empty, `.`, `..` or control segment, so no projected path leaves the share root.
- Bound files (6.3): a watcher save of a bound path is an echo of the editor. It re-baselines the shadow and is never ingested; after unbind the first flush writes engine text.
- Decode watchdog (4.3): on expiry the UI thread yields one turn before killing, so an import that already finished is read, not quarantined. The 300 ms bound is unchanged.
- Catch-up (4.4): entries for hot docs import as one `importBatch` per doc, held until a pending checkpoint lands. A failing batch retries one by one; a hanging batch respawns the Worker with batching off, so the watchdog names the right op.
- Deferred imports (4.3 item 5): a cold doc keeps remote updates as pending bytes with their op hash. Hydration and the checkpoint snapshot merge import each one under the same watchdog and skip quarantined ops, so a bad op that arrived while its doc was cold is caught when the doc opens. The docs resume point never passes catch-up entries still buffered for a batch.
- Checkpoint docs (4.3 item 5, 5.11): a checkpoint doc names no op, so its quarantine key is sha256(checkpoint_id || doc_id); it is watched at import and, when the doc is cold, at hydration. A respawned Worker served a checkpoint holding a quarantined doc detaches the share with ERR_DECODE_QUARANTINED: the state before coversSeq exists only in that doc, so skipping it would run the share on partial state (DRAFT, driver question).
- Live checkpoint header (5.11, driver ruling 2026-11-30): on CHECKPOINT_COMMIT the relay sends SYNC_CHECKPOINT to every other live socket before CHECKPOINT_STATUS. A live peer verifies the author signature (an author cap it has not cached is fetched with CAP_QUERY first; the CHECKPOINT_STATUS that arrives meanwhile waits for it), detaches with ERR_RELAY_EQUIVOCATION when covers_chain_hash differs from its own chain at covers_seq, and keeps the header. A header past its head is normal for a lagging peer (dropped fanouts, a burst still arriving): the hash check and the attest run when the chain reaches covers_seq, so confirmed_vv is taken at exactly that point. It attests with the header (ADR-15). Own acknowledged edits advance confirmed_vv (E-A9 B14, own-entry half), so the committer's keyed_state_digest and an attester's agree.
- KILL-05 ADR-03: sealed compacted note <= 256 KiB (driver ruling 2026-11-30, from 128 KiB; measured 143,432 B with Loro 1.19.1 full snapshots).
- Revocation (5.10): every revoked cap, and every chain that passes through one, gets no wrap. Every revocation so far counts (not only the rotation's own list), and CAP_QUERY (client cache, MemRelay) drops any chain holding a revoked cert.
- Epoch record chain (5.10): the record tip (epoch, hash) persists per room; a record above the tip must be tip + 1 and name the tip's hash, else ERR_RELAY_EQUIVOCATION (a withheld record); a record at or below it is a replay after restart and is not re-chained.
- Checkpoint header author (5.11): besides signature and role, room_id must match, h.epoch >= the author's min_epoch, and no cert of the author's chain is revoked at or before covers_seq; else ERR_RELAY_EQUIVOCATION. The Plan 2 fetch runs at SYNC_DONE, after the records walk (5.6 step 4).
- confirmed_vv (5.11 B22) after a Plan 2 join is seeded from the bundle's snapshot versions (header metadata only) and checked against keyed_state_digest; when they do not reproduce it, the device neither attests nor disputes. The map persists with the applied chain point. An attester rebuilds confirmed_vv at exactly the header's covers_seq from an undo log of raises above the active covers_seq, so entries applied after covers_seq never enter its digest or completeness check.
- Presence (5.9) under an epoch below the current one, or from a chain holding a revoked cert, is dropped before the 5.8 (b) check.
- importSnapshot frees the replaced LoroDoc (ADR-04).
- Structured limits: frontmatter list diff keeps the common prefix and suffix and runs LCS on the middle only up to 4,000,000 cells, else replaces the middle. Canvas and Bases values nested deeper than 128 are unparseable text (DRAFT). Loro 1.19.1 traps with an out-of-bounds memory access when it stores a value nested 10,000 deep, and the WASM instance is unusable afterwards.
- Equivocation 5.8 (a) floor: an unknown parent is counted only when the continuous verified range starts at seq 1, or at or below the highest verified parent of that author's earlier ops. An author's head only grows, but ops it sends before an ack share one parent, so the previous op's parent (not the op) bounds the next parent; a restart point or checkpoint join above it makes the parent unverifiable-pruned (B4), never an alert.
- Hedged nonces everywhere the SPEC lists (5.5): wraps and `prev_key_box` use the room Hedger with frame 0x50 (pt = K_epoch[new], K_prev), the checkpoint blob frame 0x30 over the padded bundle. Fixed nonces stay only in the vector replay.
- Presence shape = colour index = SHA256(cap_id)[0] mod 8 (SPEC 8 E7.3), recomputed on receipt.
- Attest completeness (5.11): an attester reads the bundle's per-doc version from the snapshot header (decodeImportBlobMeta, no import outside the watchdog) and disputes when a doc with confirmed ops is missing or behind its confirmed_vv. CHECKPOINT_STATUS 3 for the active checkpoint restores the previous one and alerts ERR_COMMIT_MISMATCH naming the author.
- Repair side effects (6.6): an insert concurrent with repair R whose two neighbours, in the view it was made on, are original ids of one restored span raises ERR_DOUBLE_IMPORT once per (R, change) with the file path. At SYNC_DONE, before the outbox flush, a never-sent disk batch whose result a received stamp (h, F_s) holds is dropped with every later never-sent op of that doc, provided all are disk batches at their peers' tails and no editor is bound; the doc is rebuilt at the version without them, the shadow moves to (F_s, h), and the file is re-ingested onto F_s. Outbox entries loaded from the store count as possibly sent. Repair waits for live. Two devices that ingest the same bytes from the same base make the same change (deterministic ingest peer), which is a duplicate op, not a redundant batch.
- Base selection (6.4, deviation from 02 2.8): outside dual-channel mode no candidate strictly older than F_w is considered, and cost ties go to F_w, then toward the older version. With the paper's rule a lone writer saving "v1" then "v2" got "v12" (tie toward "v0"), and "v9" then "v10" got "v90" (the ring's "v1" was cheaper). Dual-channel mode keeps the full candidate set, where a file channel can deliver bytes edited from an older version.
- CAP_CERTS matching (driver ruling 2026-11-30 05:01, design-gate plain 9): the relay echoes CAP_QUERY's request_id in its CAP_CERTS reply and pushes unasked lists with 0. The client matches by request_id only (request ids are never 0); a query with no echoed reply resolves from the cache after `CAP_REPLY_WAIT_MS = 3,000` (relays that do not echo yet). relay:mem echoes; the Rust relay and the contract text are the driver's and BUILD-2's.
- Bound views (6.3): a file may be bound in several panes; the disk peer hears unbound when the last one closes.
- Doc ids from peers (7.4): a doc_id or blob_id that is not 16 bytes of strict b64u is skipped by every index walk.
- Restart state: revoked caps and the active checkpoint persist per room in StorePort `rstate`; proposals (kind 2) persist per room outside the LoroDocs.
- Engine state persists in KeyPort (`shares`, `share:<room>`, `nonce-ctr:<room>`) and StorePort (`docs`, `docids`, `outbox`).

## Test harness

`tests/kill-suite/harness`: `MemRelay` implements the relay rules of SPEC 5 and runs as a WebSocket server (`relay:mem`) for BUILD-2's conformance tests; `ByzRelay` adds fork, rollback, polyglot, replay and drop; fake clock, seeded and zero RNG, virtual FS, Obsidian Sync simulator. Honest-relay scenarios also run against the Rust relay through `OBRE1_RELAY_URL`.
