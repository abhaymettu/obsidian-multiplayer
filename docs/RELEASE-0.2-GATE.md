# Release gate, 0.2

0.2 merges four lines of work on `067cba8`: PKT-1 core (section moves, shadow judge, held deletes, Sync detection, file system traps, `.base` merge, 10,000-note view), PKT-2 relay and crypto (durable relay, tail recovery, import guards, op format 2, live safety words, single-use links, padding), PKT-3 plugin (compressed WASM, no patched globals, agent screens removed) and PKT-0B (desktop-only manifest, honest README status, `docs/CORE-RFC.md`).

No tag or release is cut until every row below passes on the release commit. `sh scripts/release-gate.sh` runs them all and prints one line per row; a red row never stops the rows after it (`OBMP_E2E=1` adds row 6). `scripts/release-gate.test.sh` checks that wiring with stub commands. CI (`.github/workflows/ci.yml`) runs rows 1 to 5, 7 and the Web Guest half of row 6 on each push. The real Obsidian half needs the desktop app and runs on a machine that has it.

## Rows

| # | Command | Bar |
|---:|---|---|
| 1 | `cargo test --manifest-path relay/Cargo.toml` | 0 failed |
| 2 | `pnpm typecheck` | 0 errors in every workspace |
| 3 | `pnpm -r --filter '!@obsidian-mp/kill-suite-e2e' test` | core, plugin, agent-peer, kill suite, agent kill suite: 0 failed (the Playwright package runs in row 6) |
| 4 | `sh scripts/release-gate.sh 4`, the named CI step "v0.2 merge gate suites" | reused-opid-guard, fuzz-loro-import, import-guard-paths, remote-decode-once, kill-11 (four files), kill-metadata-padding, relay-tail-recovery, kill-03: 0 failed |
| 5 | `sh scripts/pkt3-gate.sh` | `main.js` under 2,200,000 bytes, 0 browser or Electron global patches, plugin source under 3,600 lines (3,500 through 0.2.3; 0.2.4 adds the copy table and role map the Web Guest shares, the five P0 fixes and the Add agent flow); exits 1 when `rg` is missing |
| 6 | 6a `pnpm --filter @obsidian-mp/kill-suite-e2e test:obsidian`, 6b `... test` | real Obsidian and Web Guest suites, each run whatever the other gives: 0 failed |
| 7 | `pnpm bench:judge`, `pnpm bench:scale` | judge: shadow p99 under 0.5 ms at 500, 5,000 and 50,000 ops, 1 build per doc. scale: creates and metadata changes stay off the full rebuild at 5,000 notes and up |

Live typing latency is measured, not gated: `OBMP_LATENCY_N=200` on the real Obsidian run makes the live two-peer test time 200 edits each way after its demo and write median, p90, p99 and max to `tests/kill-suite/e2e/artifacts/live/latency.json`.

## Measured on the merge branch

Commit `fa05a47`. Box: hearth, 8 vCPU Linux VPS shared with other jobs, Obsidian 1.15.1 under a virtual display, relay `obre1-relay` release build from this tree on 127.0.0.1. One full `OBMP_E2E=1 sh scripts/release-gate.sh` ran at load average 3 to 5; the red rows were then run again at load average 9 to 14. Logs are in the lane's audit folder.

| # | Result |
|---:|---|
| 1 | Full run: one failure, `load_01_envelope` (people p50 29.0 ms, p99 253.6 ms against 25 and 250 ms). Run again alone, twice: pass. Every other test binary passed. |
| 2 | 0 errors |
| 3 | core 133/133, plugin 46/46, agent-peer 7/7. Kill suite 299 of 300: kill-07 test 1 took 929 s against its 900 s limit; alone it passes 3/3. `pnpm -r` stops at that miss, so the agent kill suite and the perf-op and burst-ws files ran on their own: agent kill suite 68/68 (66/68 once at load 9 to 14, where T4's "10 paused writes under 100 ms" and mcp-parity missed, 68/68 on the next run), perf-op cadence 1,212, 1,141 and 1,215 us against 1,250 us in three runs at load 4 (1,295 us once at load 9 and up), burst-ws 1/1. |
| 4 | 0 failed |
| 5 | `main.js` 2,196,806 bytes, 0 hits, 3,443 lines |
| 6 | Web Guest 8/8 (Chromium and WebKit). Real Obsidian 14 passed, 2 failed, 1 not run: KILL-12 (Live Preview widgets not drawn within 10 s under a 20-agent swarm) and LOAD-01 smoke (p95 frame against 25 ms) fail the same way on the PKT-3 branch `953c906` on this box and were already red at P3 on 2026-11-30; the LOAD-01 mutant runs after the smoke test and is skipped. In the first full run live-two-peer also missed once (a caret badge not seen in 10 s); alone, and in the next full run, it passes. |
| 7 | judge fails its bar on this box: shadow p50 0.24 to 0.28 ms, p99 2.43, 0.91 and 1.25 ms at 500, 5,000 and 50,000 ops (1 build per doc), while the box-noise control (fixed CPU work timed between entries) has p99 1.39 ms, itself above the 0.5 ms bar. Fork per entry: p50 2.3, 5.7 and 42.3 ms. scale passes: at 10,000 notes a local create shows in 3.74 ms p50 (full rebuild 305 ms), a metadata change in 0.22 ms. |

Live typing latency, 200 edits each way, at load 9 to 14: Web Guest to Obsidian median 59 ms, p90 129 ms, p99 184 ms; Obsidian to Web Guest median 74 ms, p90 143 ms, p99 248 ms. An earlier run on this branch (`fc9aa84`, quieter box): median 41 and 53 ms, p99 118 and 125 ms.

## Found by the merge

- A Web Guest on an edit link lost its editor after typing its name: PKT-3's rename mounted the same link again on a new engine, and PKT-2's single-use link refuses a second claim. `Engine.setName` now renames in place (`tests/kill-suite/core/kill-11-guest-rename.test.ts`).
- An agent's Editor key is a link, so it too works once; AKILL-01 now gives its second Editor its own key.
- `obmp-agent` keeps separate engine state for mount, one-shot commands and mcp, so the second of them on one key failed `ERR_LINK_SPENT` (agent kill suite `e2e-relay.test.ts`, 2 red). `claimLink` opens the key once, and the CLI stores the opened key under its alias and adds it to the redaction list (agent kill suite 68/68).
- kill-07 test 1 is slower since B5 because the laptops' Loro peer ids changed, and Loro 1.19.1 orders concurrent inserts at one spot by peer id at a cost that depends on the order (RECEIPTS.md, kill-07 cause).
- The kill-suite Node runs had no WASM memory reading after PKT-3; a test-only probe (`tests/kill-suite/harness/wasm-probe-node.ts`) restores it, production patches nothing.
- PKT-2's remote decode ran twice per entry; it now runs once and the guard reads its result.
- A Share modal copied the first link per room and role again and again, though an Edit link works once and every link expires after 24 h. An Edit link is now minted per copy and a View link is reused only while it has more than an hour left (`packages/plugin/test/link-book.test.ts`).
- An entry replayed at or below the stored high-water mark skipped the reused-OpId guard. Only the peer-id check is skipped now; the guard runs on every path (`tests/kill-suite/core/reused-opid-guard.test.ts`, U2).
- A `.canvas` or `.base` single-file share joined into a folder landed as `Shared note.md`. The join path keeps the name and extension (`tests/kill-suite/core/c5-join-note-folder.test.ts`).
- CI never ran `pnpm typecheck`; it does now.
