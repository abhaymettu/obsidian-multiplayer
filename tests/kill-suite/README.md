# kill-suite

The KILL gates of SPEC section 12, as code. Owners: B1 core (`tests/kill-suite/core`, `tests/kill-suite/harness`),
B2 relay (`relay/tests`), B3 plugin and web guest (`tests/kill-suite/e2e`).

Run: `pnpm --filter @obsidian-mp/kill-suite test` (core scenarios, honest relay = in-memory `MemRelay`).
Against a real relay: `OBRE1_RELAY_URL=ws://127.0.0.1:PORT pnpm --filter @obsidian-mp/kill-suite test`.
In-memory relay as a WebSocket server (for `relay/tests/conformance.rs`): `pnpm --filter @obsidian-mp/kill-suite relay:mem --port N`.

## Gates (SPEC 12)

| KILL | FM | Test file | Owner |
|---|---|---|---|
| KILL-01 | FM-01, FM-02 | `core/kill-01-dual-writer.test.ts`, `packages/core/test/diff-algo1.test.ts` | B1 |
| KILL-02 | FM-06 (incl. 02c) | `core/kill-02-offline-compaction.test.ts`; `relay/tests/checkpoint_cas.rs` | B1; B2 |
| KILL-03 | FM-07 | `core/kill-03-byzantine-relay.test.ts` (ByzRelay); `relay/tests/chain_rollback.rs` | B1; B2 |
| KILL-04 | FM-04 | `core/kill-04-structured.test.ts` | B1 |
| KILL-05 | FM-10 | `core/kill-05-memory.test.ts` | B1 |
| KILL-06 | FM-08 | `core/kill-06-revocation.test.ts`; `relay/tests/revocation.rs`; `e2e/kill-06-guest-readonly.spec.ts` | B1; B2; B3 |
| KILL-07 | FM-09 | `core/kill-07-nonce.test.ts`; `e2e/kill-07-data-json.spec.ts` | B1; B3 |
| KILL-08 | FM-03 | `core/kill-08-git-zombie-rename.test.ts`; `e2e/kill-08-no-modal.spec.ts` | B1; B3 |
| KILL-09 | FM-11 | `core/kill-09-tree-case.test.ts` | B1 |
| KILL-10 | FM-05 | `core/kill-10-crash-cas.test.ts`; `relay/tests/blob_integrity.rs` | B1; B2 |
| KILL-11 | FM-12 | `core/kill-11-decode-bomb.test.ts`; `relay/tests/dos_limits.rs`; `e2e/kill-11-guest-key.spec.ts` | B1; B2; B3 |
| KILL-12 | FM-13, FM-14, FM-15 | `core/kill-12-sync-lifecycle.test.ts`, `packages/core/test/fugue.test.ts`; `e2e/kill-12-ux-torture.spec.ts` | B1; B3 |

Known answers (02 5.4): `core/ka-01.test.ts` .. `core/ka-14.test.ts` (B1). Null arms (02 5.5): `core/mutants.test.ts` (B1), scenarios shared with the spec arms in `core/arms/`.
Vectors: `packages/core/test/vectors.test.ts` (B1), `relay/tests/vectors.rs` (B2).

## Regression tests (B1, beyond the matrix)

| File | Guards |
|---|---|
| `core/engine-live.test.ts` | two engines, live edit round trip |
| `core/bind-before-sync.test.ts` | bind before first sync creates no phantom file |
| `core/bound-autosave-echo.test.ts` | an editor autosave of a bound file is an echo, never an edit (SPEC 6.3) |
| `core/burst-1000.test.ts`, `core/burst-multi-writer.test.ts`, `core/burst-ws.test.ts` | bursts of 5 writers x 100 ops/s converge (MemRelay; real sockets and Worker) |
| `core/watchdog-busy-ui.test.ts` | a busy UI thread does not trip the 300 ms decode watchdog on a finished import |
| `core/batch-hang.test.ts` | a hang inside a catch-up batch: respawn without batching, bad op quarantined alone (also at hydration), honest ops land |
| `core/ckpt-hang.test.ts` | a hang inside a checkpoint doc decoded at bind: watched under sha256(checkpoint_id \|\| doc_id), one respawn, then the share detaches (no respawn loop) |
| `core/live-checkpoint-header.test.ts` | a live peer gets SYNC_CHECKPOINT on another peer's commit: same safety fingerprint, attests, 0 disputes, 0 alerts |
| `core/cas-race.test.ts` | an external write racing the engine's flush is kept on both disks (SPEC 6.4 compare-and-swap) |
| `core/double-import.test.ts` | an insert concurrent with a repair and anchored inside a restored span raises ERR_DOUBLE_IMPORT; one outside does not (SPEC 6.6) |
| `core/offline-redundant.test.ts` | a never-sent offline ingest batch whose result a received stamp holds is dropped before push (0 ops), and a later offline disk edit is replayed onto F_s (SPEC 6.6) |
| `core/cold-start-guards.test.ts` | a share root missing at cold start trips ERR_MASS_DELETE at any share size (ADR-06); a torn first-time write before a crash is restored from the CRDT, never ingested (6.8) |
| `core/confirmed-vv.test.ts` | a device that joined from a checkpoint, and one that also restarted, attests the next honest checkpoint with 0 disputes (5.11 B22) |
| `core/ckpt-author-checks.test.ts` | a checkpoint header for another room, by a revoked author, or below the author's min_epoch detaches; a valid one is kept (5.11) |
| `core/epoch-record-gap.test.ts` | a withheld epoch record (e+2 served without e+1) detaches; a restart between rotations chains onto the persisted tip (5.10) |
| `core/revoked-delegate-wraps.test.ts` | after a delegated ADMIN is revoked, a later rotation wraps nothing to its invitee (5.10, ADR-09) |
| `core/outbox-resend.test.ts` | ops that ever left the device resend under their original ids, never coalesced into a new entry (4.4) |
| `core/agent-propose.test.ts` | agentEdit "propose" sends one kind = 2 OP_DELTA and writes no LoroDoc (4.2, 02 2.12) |
| `core/memory-budget.test.ts` | a mobile engine sets Loro's global memory budget (4.3 item 6) |
| `core/rejoin-detached.test.ts` | `ShareHandle.rejoin()` leaves DETACHED and keeps local edits (5.6 step 6, B15) |
| `core/restart-room-state.test.ts` | revoked set and active checkpoint survive an offline cold boot (ADR-08, 5.8) |
| `core/link-role.test.ts` | a link whose outer role byte differs from the leaf cert's role is refused (5.13) |
| `core/forged-stamp.test.ts` | a stamp whose hash does not match its frontier's projection is ignored by the redundancy paths (ADR-13) |
| `core/ka-13-astral.test.ts` | KA13 mapped re-delete with emoji and math-alphabet text, 0 wrong (6.6) |
| `core/malformed-docid.test.ts` | a peer's doc_id that is not 16 bytes of b64u is skipped; files() and sync keep working (7.4) |
| `core/base-tie.test.ts` | a lone writer's one-character rewrites land verbatim on every device (6.4 selectBase, 02 2.8) |
| `core/own-writes-bounded.test.ts` | disk-peer own-write marks are released when a flush lands (6.4) |
| `core/double-bind.test.ts` | one file bound in two panes: closing one keeps the other bound (6.3) |
| `core/cap-certs-reqid.test.ts` | a pushed CAP_CERTS (request_id 0) never answers a CAP_QUERY; the reply echoing its request_id does (driver ruling, plain 9) |
| `core/canary-boot.test.ts` | a foreign canary already on disk at boot raises DUAL_CHANNEL; a restart reuses the device canary (6.10) |
| `core/crash-durability.test.ts`, `core/disk-smoke.test.ts` | outbox and docs survive a crash; disk peer basics |
| `core/join-after-checkpoint.test.ts` | cold join after a checkpoint resolves the author's chain |
| `core/mem-relay-parity.test.ts`, `core/relay-ws.test.ts` | MemRelay rules; relay over WebSocket (`OBRE1_RELAY_URL`) |
| `core/perf-op.test.ts`, `core/rate-retry.test.ts` | op latency; rate-limit retry |
| `core/revoke-batch.test.ts` | one rotate revoking two caps (SPEC 5.10) |
| `core/rotate-presence.test.ts` | presence across an epoch rotate |
| `core/tree-name-traversal.test.ts` | tree names never leave the share root |
| `core/worker-engine.test.ts` | Worker engine RPC (`@obsidian-mp/core/worker`) |
| `packages/core/test/structured-limits.test.ts` | 20,000-item list and 100,000-deep values: bounded, no crash |
| `packages/core/test/oversize-split.test.ts` | 3 MiB paste splits into ordered OP_DELTAs (SPEC 5.7 B18) |
| `packages/core/test/docs-cold.test.ts` | checkpoint snapshots never hydrate cold docs (SPEC 4.3 item 3) |

## Harness (`harness/`)

`MemRelay` (relay rules of SPEC 5), `ByzRelay` modes (fork, rollback, polyglot, replay, drop), `FakeClock`, seeded and
zero RNG, virtual FS `DiskPort`, Obsidian Sync simulator, `MemTransport` / `WsTransport`, `makePeer`, `MemEditor`.
