# Security audit ledger

Audited commit: `52514b0` (main, 2026-11-30), plus the relay deploy hardening (`1141fb9`). Re-audited after the P5 fixes on `lane/obmp-p5-final-verify` (2026-11-30): rows R6 to R8, W9 to W12, A3, A6, A8, A10, C2 to C4, C7, C8, H5.
Scope: relay, plugin, web guest, agent peer, obmp-agent, CI, git history, and the two hosted demo endpoints (`wss://mp-relay.abhaymettu.com`, `https://mp-share.abhaymettu.com`).

Evidence files are kept outside the repo in the private audit folder; each row names its file. Every `fail` row has a fix proposal in the findings list at the end. `blocked` rows are not tested and must not be read as passing.

## Skills applied

| id | surface | class | verdict | evidence |
|---|---|---|---|---|
| S1 | relay WebSocket, signed HTTP, room caps | security-audit-protocol | pass | rows R1 to R12 |
| S2 | web guest, plugin shield, hosted guest headers | security-audit-web | pass | rows W1 to W16 |
| S3 | agent peer, obmp-agent, MCP tools, vault jail | security-audit-ai | pass | rows A1 to A14 |
| S4 | CI, lockfile, history, ledger, redaction | security-audit-ship | pass | rows C1 to C8, H1 to H6 |
| S5 | workflows and dependency hygiene | supply-chain-check | pass | rows C1 to C4 |

## Relay (`relay/`, Rust)

| id | surface | class | verdict | evidence |
|---|---|---|---|---|
| R1 | blind relay, zero plaintext | crypto scope | pass | runtime deps are `ed25519-dalek` and `sha2` only; `chacha20poly1305` and `aes-gcm` are dev-only; `nm` on the release binary shows 0 poly1305, aes_gcm or Aead symbols, chacha symbols are the `rand_chacha` RNG only |
| R2 | pre-auth frame size | DoS | pass | `relay/src/http.rs:62` pre-auth frame 4096 B, auth timeout 10 s, max message 2 MiB |
| R3 | signed HTTP authn | replay | pass | `relay/src/http.rs:140,167` timestamp window 300 s plus replay map |
| R4 | room create rate limit order | DoS | pass | `relay/src/http.rs:65-80` limiter runs before body parsing |
| R5 | cookies, ambient credentials | CSRF | pass | no cookies anywhere; every mutating call is signed, so the CORS list (`relay/src/http.rs:32`, includes `http://localhost`) grants nothing |
| R6 | per-IP caps on IPv6 | DoS / limit bypass | pass | F1 fixed `31069bc`: `client_ip` keys IPv6 by its /64 and an IPv4-mapped address as IPv4. `relay/tests/p5_ops.rs`: 12 addresses in one /64 were 400 x12 before, now 429 from the 11th; negative control: two different /64s keep separate budgets. Evidence `p5f-logs/cargo-full.log` |
| R7 | total relay storage | DoS / disk fill | pass | F2 fixed `31069bc`: `--storage-max` relay-wide cap (measured every 10 s off the runtime, plus bytes taken since); 507 on room create, upload and op append past it. `relay/tests/p5_ops.rs` red (no flag) to green. Live unit runs `--storage-max 8G` (`40f5f13`), the guard's soft cap |
| R8 | relay backups | availability | pass | F3 fixed `31069bc`: a backup runs at start when the newest is a day old or missing, then daily. `relay/tests/p5_ops.rs`: before, no backup after start; after, one |
| R9 | live process limits | DoS isolation | pass | `relay/deploy/obre1-relay.service`: MemoryHigh 448M, MemoryMax 512M, MemorySwapMax 0, CPUQuota 200%, TasksMax 256, LimitNOFILE 16384; Caddy and tunnel 256M, 100%, TasksMax 128. Before: no CPU cap, Caddy and tunnel unbounded, soft NOFILE 1024. Evidence `01-before-limits.txt`, `02-after-limits-and-guard.txt` |
| R10 | live disk guard | DoS isolation | pass | `relay/deploy/obre1-relay-guard.sh` every minute: past 8 GiB POST/PUT get 507, past 12 GiB or under 40 GiB free new sockets get 503 and the relay stops. Six states tested with a stub; live probes 507, 503, then 400 after clear. Evidence `guard-test/`, `02-after-limits-and-guard.txt`, `15-caddy-home-placeholder.txt` |
| R11 | idle room TTL and daily backup | disk growth | pass | `relay/deploy/obre1-room-ttl.py` daily 03:40: backup (0600, keep 7) then delete rooms idle 14 days. On a copy of the live db at +15 days: 169 of 170 deleted, the active one kept, 5.7 MB to 60 KB. Live run: backup written, 0 deleted. Evidence `ttl-test/`, `03-ttl-live-run.txt` |
| R12 | live conformance after hardening | regression | pass | 10/10 against `wss://mp-relay.abhaymettu.com` after restart. Evidence `04-live-conformance.txt` |

## Web guest and plugin

| id | surface | class | verdict | evidence |
|---|---|---|---|---|
| W1 | DOM sinks | XSS | pass | no `innerHTML`, `outerHTML`, `eval` or `new Function` in `packages/web-guest/src` |
| W2 | `#v1` fragment key | secret leak | pass | `boot.js` moves the fragment into a closure and calls `replaceState` before any module loads; `main.ts` scrubs again as a fallback |
| W3 | fragment in requests, Referer | secret leak | pass | headless Chromium and WebKit with a dummy link: fragment gone from the address bar, marker in 0 requests, 0 Referer headers, single origin, no console errors. Evidence `14-mp-share-browser-smoke.txt` |
| W4 | link opener | XSS / tabnabbing | pass | `packages/web-guest/src/app.ts:472-490` goes through `uriVerdict` (`packages/plugin/src/shared/shield.ts:61-75`, http, https and mailto only, `javascript:` refused) with `noreferrer` |
| W5 | hosted guest headers | CSP / referrer | pass | live `curl -sI`: `Referrer-Policy: no-referrer`; CSP `default-src 'none'`, `script-src 'self' 'wasm-unsafe-eval'`, `connect-src` only the relay, `frame-ancestors 'none'`; `nosniff`, COOP, `noindex`. Evidence `09-mp-share-headers-before.txt`, `13-mp-share-after-deploy.txt` |
| W6 | hosted guest build freshness | deploy | pass | was serving the 11-29 23:10 build; now serves the `52514b0` build (`index-qYOrPk-K.js`, sha384 matches the SRI in `index.html`, 6,616,057 B raw, 2,346,090 B gzip). Old build kept for rollback. Evidence `13-mp-share-after-deploy.txt` |
| W7 | `style-src 'unsafe-inline'` | CSP | n/a (info: no injection sink found in W1, so it only weakens defense in depth) |
| W8 | HSTS | transport | n/a (info: origin sends no HSTS header; Cloudflare edge redirects to https) |
| W9 | raw bidi characters in shield source | hidden Unicode | pass | F6 fixed `31069bc`: the bidi table and fixtures are `\u` escapes in 5 files; `hidden_chars.py` over 403 tracked files: 0. Shield tests green. Evidence `p5f-logs/hidden.log` |
| W10 | live join with a real minted share link | end to end | pass | `live-two-peer.spec.ts` with `OBRE1_RELAY_URL=wss://mp-relay.abhaymettu.com`: Obsidian with the plugin mints the link, the Web Guest joins through the deployed relay, both see each other's text and caret, disk equals the guest text; 1 passed (12.2 s). Relay journal 17:44:16: room created, owner role 4 and guest role 3 authed. Evidence `p5f-logs/w10-live-relay.log` |
| W11 | agent glyph outlines on light themes | non-text contrast | pass | F10 fixed `31069bc`: a `--obmp-line` shade per slot for outlines and glyphs on light themes: orange #B87F00 3.46:1, sky blue #1A88C6 3.90:1, yellow #8E850B 3.81:1 on white (Okabe-Ito fills were 2.25, 2.31, 1.32). People settle colour and shape around active agents, so an agent and a person never share both. `packages/plugin/test/presence-shapes.test.ts` red 2 to green 3/3 |
| W12 | plugin id for the community directory | store rule | pass | id `multiplayer` (was `obsidian-multiplayer`, refused by the directory). `packages/plugin/scripts/release.mjs` enforces the rule and failed on the old id; `install.sh` and `install.ps1` install to `.obsidian/plugins/multiplayer` byte-identical |
| W13 | detach on a misbehaving relay | integrity | pass | design-gate C17: `ERR_RELAY_ROLLBACK` and `ERR_RELAY_EQUIVOCATION` now halt the disk peer (pending flushes dropped) until **Rejoin**, which the Paused modal offers. `tests/kill-suite/core/c17-detach-disk.test.ts` failed before (`expected 'alpha edited' to be 'alpha'`), passes 2/2; `packages/plugin/test/c17-rejoin.test.ts` 2/2 |
| W14 | bidi controls in file names and paths | spoofing | pass | design-gate C39: share modal names and paths, rollback file list, agent row activity, Web Guest file list and title spell bidi controls. `packages/plugin/test/c39-bidi-paths.test.ts` failed before (raw U+202E in the row), passes. Obsidian's own explorer and tab titles are out of scope (SECURITY.md) |
| W15 | bidi controls in badges, notices, orphan lists and canvas | spoofing | pass | design-gate recheck C43: peer badges, notices, the orphan list and canvas text nodes (live, by MutationObserver) spell bidi controls. `packages/plugin/test/c43-c45-shield.test.ts` failed before (raw U+202E in the badge), passes |
| W16 | formula cells in CSVs an agent creates or flushes late | injection | pass | design-gate recheck C45: `CsvFormulaWatch` watches vault create and modify for 15 s after an agent write, so new CSVs and late flushes raise the formula notice. Same test file, failed before (a new CSV and a late flush were not named), passes 3/3 |

## Agent peer and obmp-agent

| id | surface | class | verdict | evidence |
|---|---|---|---|---|
| A1 | relative path validation | path traversal | pass | `packages/agent-peer/src/ports/path.ts:6-19` refuses NUL, backslash, absolute, drive letters, `..`, `.`, segments over 255 B |
| A2 | vault jail | symlink escape | pass | `packages/agent-peer/src/ports/jail.ts` lstat on each component, `O_NOFOLLOW` open, inode compare after open |
| A3 | jail `chmod` | symlink TOCTOU | pass | F4 fixed `31069bc`: `chmod` opens with `O_NOFOLLOW`, compares the inode with the walk, then `fchmod`s. Agent unit test red (followed a swapped link) to green |
| A4 | MCP tool dispatch | tool abuse | pass | `packages/agent-peer/src/mcp/server.ts:133-140` refuses unknown tools and checks the mode before every call |
| A5 | tool reach | exfiltration | pass | no fetch, shell or network tool is exposed to the model |
| A6 | default ignores | secret exposure | pass | F7 fixed `31069bc`: default ignores add `id_rsa`, `id_ed25519` and other SSH keys, `.npmrc`, `.netrc`, `.pgpass`, `.git-credentials`, `credentials` and `credentials.json`, `*.p12`, `*.pfx`, `*.kdbx`, and `.ssh/`, `.aws/`, `.gnupg/`. `tests/kill-suite/agent/default-ignores.test.ts` red to green |
| A7 | native build steps | supply chain | pass | deps are core, `loro-crdt` (wasm) and `yaml`; lockfile `requiresBuild` count 0; no `binding.gyp` |
| A8 | `npx obmp-agent` install path | packaging | pass | F8 fixed `31069bc`: `@obsidian-mp/agent` and `obmp-agent` are MIT, not private, ship `files` and `publishConfig.exports` to a bundled `dist` (core bundled in; `loro-crdt` the only runtime dep). `pnpm pack` clean for both. Nothing published |
| A9 | untrusted markdown reaching tools | prompt injection | pass | agent edits pass the mode and protected-path checks of A4 and A6 regardless of what the note text says; no tool can reach outside the jail (A1, A2) |
| A10 | core hooks in agent-peer | integrity | pass | `b56ed93`: a handoff cut is the relay's seq and chain hash (was the room id); `claim_handoff` is `HANDOFF_BLOCKED` when a listed doc holds an entry this device could not import; after an own entry the room refused, writes stop with `DIVERGED` and the next open rebuilds a cache replica (a mounted folder is refused, never emptied). `tests/kill-suite/agent/p5-hooks.test.ts` red 3/3 to green 4/4 |
| A11 | secret files near a share | exposure | pass | design-gate C35: the plugin share port, `mount-native` and `mount` drop default-ignored paths (keys, `.env*`, credentials); a rename across the line reads as delete or create. `packages/plugin/test/c35-share-ignores.test.ts` 0/3 before, 3/3 after; `tests/kill-suite/agent/c35-mount-ignores.test.ts` 2 fail before, 3/3 after |
| A12 | instruction files in an agent's own proposals | prompt injection | pass | design-gate C32: `.agents/proposals/<slug>/AGENTS.md` (and every protected name) is refused; `propose_file` stores it as `AGENTS.md.proposed`; MCP `resources/list` skips `.agents/proposals/`. Core and agent tests failed before (core 1, agent 4), pass 2/2 and 8/8 |
| A13 | SECURITY.md claims against code | docs | pass | design-gate C25, C26, C40: rotate keeps unrevoked links (pinned by `tests/kill-suite/core/c25-rotate-keeps-links.test.ts`); the relay enforces cert role and expiry, Propose is enforced by every client; CSV escaping is scoped to `obmp-agent` write tools. SECURITY.md and `docs/integration-guide.md` now say exactly that |
| A14 | instruction files in a mounted folder's proposals | prompt injection | pass | design-gate recheck 2, C35: `propose_edit` on a mounted folder stored `.agents/proposals/<slug>/AGENTS.md` raw. It now shares `propose_file`'s rule (`<name>.proposed`, agent-config folders refused). `tests/kill-suite/agent/c32-proposal-instructions.test.ts` failed before (`expected true to be false`, raw file on disk), passes 4/4 |

## CI and supply chain

| id | surface | class | verdict | evidence |
|---|---|---|---|---|
| C1 | workflow triggers | privileged trigger | pass | `.github/workflows/ci.yml` runs on push to main and `pull_request` (not `pull_request_target`), no secrets used |
| C2 | action pinning | supply chain | pass | F5a fixed `2c312e1`: every `uses:` in `.github/workflows/ci.yml` is a commit SHA with the tag in a comment |
| C3 | token permissions | supply chain | pass | F5b fixed `2c312e1`: top-level `permissions: contents: read` |
| C4 | lockfile matches manifests | build integrity | pass | F5c fixed: `pnpm install --frozen-lockfile` exit 0 at the final commit |
| C5 | ledger | ship gate | pass | `ledger_check.py AUDIT.md` exit 0 |
| C6 | ledger redaction | ship gate | pass | `redact_check.py AUDIT.md` |
| C7 | hidden characters in tree | hidden Unicode | pass | `hidden_chars.py` over 403 tracked files at the final commit: 0 (the shield table is escapes since F6). Evidence `p5f-logs/hidden.log` |
| C8 | secrets in tree | secret leak | pass | `redact_check.py` over 403 tracked files at the final commit: 15 hits, all false positives (13 templated systemd unit names `hearth-tunnel@obmp` read as emails, the planted canary in `tests/kill-suite/agent/akill-01-mount-jail.test.ts:10`, a kill-suite `document.cookie` read). Evidence `p5f-logs/redact.log` |

## Git history (pushed refs `origin/main`, `origin/build-1`, 243 commits)

| id | surface | class | verdict | evidence |
|---|---|---|---|---|
| H1 | keys, tokens, private keys | secret leak | pass | 0 hits in `git log -p` over both refs; `redact_check.py` 9 hits, all the same false positives as C8 plus a kill-suite `document.cookie` test. Evidence `06-redact-history.txt` |
| H2 | private IPs, emails | privacy | pass | 0 Tailscale `100.x` addresses, 0 public host IP, 0 personal emails |
| H3 | AI attribution | provenance | pass | 0 `Co-Authored-By`, 0 `Generated with`, 0 `anthropic`; every commit authored by the owner; `claude` hits are agent client names in product code |
| H4 | lane notes in history | privacy | pass | `git log origin/main origin/build-1 -- PROGRESS.md` is empty |
| H5 | home paths and host names | privacy | fail | F9. HEAD tree fixed `dc32046` (0 home paths in tracked files; the e2e Obsidian path defaults from `os.homedir()`). History still carries home paths in 15 commits and the demo host name in 73, so the fix is the squashed orphan public commit at P6; the current history is never made public |
| H6 | hidden characters in history | hidden Unicode | pass | 11 hits, the same intentional set as C7. Evidence `08-hidden-history.txt` |

## Findings and fixes

F1 to F8, F10 and F11 to F20 are fixed at the final P5 commit, each with a test that failed before the fix. F9 stays open until P6. None was High or Critical. Repro and fix notes for F1 to F9 are in `FINDINGS-FOR-P5.md` in the audit folder.

1. **F1 Medium, fixed.** IPv6 keyed by /64 (R6).
2. **F2 Low, fixed.** `--storage-max` relay-wide cap (R7).
3. **F3 Low, fixed.** Backup at start when the newest is a day old (R8).
4. **F4 Low, fixed.** `O_NOFOLLOW`, inode compare, `fchmod` (A3).
5. **F5 Low, fixed.** Actions pinned by SHA, `permissions: contents: read`, lockfile current (C2 to C4).
6. **F6 Low, fixed.** Bidi table as `\u` escapes (W9).
7. **F7 Low, fixed.** Credential files in the default ignores (A6).
8. **F8 Info, fixed.** Agent packages MIT and packable (A8).
9. **F9 Low, open.** The public repo starts from a squashed orphan commit of a cleaned tree at P6; the current history is never flipped public (H5).
10. **F10 UI, fixed.** Light-theme glyph contrast and agent/person colour and shape collisions (W11).
11. **F11 to F17, fixed.** The cross-family design-gate check of `2ea5963` named 7 serious lines: C17 (W13), C39 (W14), C35 (A11), C32 (A12), and C25, C26, C40 (A13). Each code line has a test that failed before the fix.
12. **F18 and F19, fixed.** The design-gate recheck of `81c02f5` (47 claims, 40 match) named C43 (W15) and C45 (W16) as serious, plus U1: its run declaration left out the e2e suites, which ran separately (guest 8/8, Obsidian in the final run).
13. **F20, fixed.** The design-gate recheck of `f1a9d80` (43 claims, run declaration now including both e2e suites) named one serious line, C35 (A14).
