# ADR-23: relay durability and admission

Status: accepted, implemented in packet PKT-2 (2026-12). Supersedes nothing; extends SPEC 5.18 (storage) and 5.13 (fragments).

## Context

Two independent weaknesses shared one root shape: the relay's promises were cheaper than they looked.

1. **Durability.** The relay acked ops after a SQLite write with `synchronous = NORMAL`. In WAL mode a power cut can lose the last transactions even though the ack already went out, so the room's hash chain on the relay silently regressed. Clients then faced a head older than their high-water mark and detached `ERR_RELAY_ROLLBACK` on what was an accident, not an attack.
2. **Admission.** An edit link's fragment carried the raw epoch key. Holder of the fragment had bearer access until the next rotation: no expiry, no single use, no audit.

## Decision

### Durability: FULL synchronous, group commit, client tail recovery

- `PRAGMA synchronous = FULL` on every store connection. WAL stays; the fsync per commit is the price of the promise, and measuring it on the reference box puts the floor at p50 1.7 ms, p99 9.4 ms for the fsync alone.
- Ops arriving within a short collect window share one transaction and one fsync. `OP_ACK` and fan-out go out only after the commit returns. A burst of N ops costs one durable commit, not N, so the window amortizes exactly the load shape that would otherwise serialize fsyncs.
- Clients keep a local copy of every entry they wrote. When a reconnecting client finds the relay head behind its high-water mark but the chain hash at the relay head matches its own chain at that seq, the relay has lost entries rather than forked them, and the client re-uploads the matching tail. A hash mismatch at that seq is still equivocation and still detaches. Re-uploaded entries keep their original bytes and signatures; the relay verifies them against the stored author chain like any op.

Consequences: ack latency is bounded below by the disk. Measured on the reference box (WAL, FULL, group commit): 1000 concurrent sockets, ack p50 709 ms p99 1528 ms when all fire at once, because every ack queues behind the fan-out of earlier batches; a solo paced writer sees p50 11.7 ms. Pre-durability baselines (p50 under 1 ms) are unreachable on any design that fsyncs before acking, and the timing-regression bounds in the relay suite now say so explicitly.

### Admission: expiring certs, single-use sealed boxes

- Every invite link's leaf certificate carries `expires_at` 24 hours after minting. Member invites issued device-to-device are unchanged.
- An edit link's fragment carries a fresh random 32-byte admission secret in the slot the epoch key used to occupy. At mint time the creator seals `epoch || kEpoch || linkSeed` with `HKDF(secret, "obre1-link-wrap-v1")` into a 108-byte box (the fragment's link-seed slot is zeros) and uploads it to the relay under `HKDF(secret, "obre1-link-lookup-v1")[0..16]`. The joiner derives the same lookup key, claims the box, opens it, and proceeds exactly as before. The link seed travels in the box, not the fragment, because it derives the link cap's signing and X25519 wrap keys: every later `EPOCH_ROTATE` wraps the new epoch key to that cap, so a fragment that still carried it would hand every later epoch to anyone who kept a spent link (kill-11 test 4).
- The relay stores boxes first-write-wins and burns a box in the same transaction that reads it. A second claim gets 404, and the joiner fails `ERR_LINK_SPENT`. Claims are unauthenticated: the 128-bit lookup key is the capability, it is one-way from the secret, and guessing it is as hard as guessing the secret itself.
- The relay never sees the secret or the epoch key: the lookup key is a one-way derivation, the box is ciphertext, and the fragment never leaves the client.

Consequences: a leaked edit link has a 24-hour ceiling and a single use, and using it consumes it, which doubles as a use-auditing signal (the legitimate joiner finds the box spent and knows). Read-only links keep the epoch key in the fragment because a read cap is itself read-only; they expire on the same 24-hour certificate. Boxes are not forwarding secrecy: rotating the epoch after minting still works because the box carries the pre-rotation key and the joiner catches up through the ordinary rotation wraps (c25 regression test).

## Alternatives considered

- **`synchronous = NORMAL` plus application-level replication.** Cheaper, but replicating to a second relay is a larger trust change than a disk primitive, and a single relay remains the deployable unit.
- **Challenge-response box claims.** Signing the claim with the link key would bind the burn to the claimant, but the link key only exists inside the box, so the claimant cannot sign before claiming. The lookup key as bearer capability is the simplest correct design.
- **OPAQUE-style password registration for links.** Solves a different problem (human passwords); link secrets are already high-entropy.

## Tests

- `relay/tests/kill_powercut.rs`: pragma reads back FULL; an acked row is present in a db+wal copy made the moment the ack lands, after unclean process loss.
- `relay/tests/bench_group_commit.rs`, `bench_3000_sockets.rs`: measured numbers in `RECEIPTS.md`.
- `tests/kill-suite/core/relay-tail-recovery.test.ts`: tail re-upload converges; a tampered relay head hash still detaches.
- `tests/kill-suite/core/kill-11-link-single-use.test.ts`: second join `ERR_LINK_SPENT`; join after 24 h fails on the expired cert; neither the secret nor the epoch key appears in any relay-bound bytes.
- `relay/tests/link_box.rs`: first-write-wins, atomic burn, role enforcement, unauthenticated claim.
