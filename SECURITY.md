# Security

## Reporting a vulnerability

Use GitHub's private reporting: **Security** tab, **Report a vulnerability** on `abhaymettu/obsidian-multiplayer`. Please do not open a public issue for a security bug.

Include the version, the component (plugin, web guest, relay, `obmp-agent`), steps to reproduce, and what an attacker gains. You get an acknowledgement within 3 days and a fix or a plan within 14. Credit goes in the release notes unless you ask otherwise.

In scope: everything in this repository, and the hosted demo relay and web guest when the bug is in this code. Out of scope: volumetric denial of service against the demo relay, and social engineering.

## Threat model

**Protected:** note text, file names, folder structure, comments, presence content and keys, against the relay operator, the network, and anyone without a key.

**Trusted:** your devices, the people and agents you give a key to, and the code you run.

**Not protected:** the existence of a room, its size over time, when its members are active, and their IP addresses. A member can copy what they can read. A relay can refuse service.

## What the relay sees

The relay (`obre1-relay`) is blind by construction. It holds no key and has no code path that decrypts.

| The relay sees | The relay never sees |
|---|---|
| Room id (an HMAC of the room key) | Room key, epoch keys, link seeds |
| Capability id and role of each socket | Note text, file names, paths |
| Ciphertext sizes: op payloads in power-of-two buckets (256 B minimum), attachment final chunks at the Padme length (under 12 percent overhead, O(log log M) bits of size leakage) | Presence content (cursor positions, names) |
| Timing and IP addresses | Comments, attachments in clear |

What it does with that: checks every capability chain and signature, rejects writes from read-only or revoked keys before storing a byte, orders ops into a hash chain, and stores ciphertext in SQLite.

## Cryptography (OBRE-1)

- Ops: XChaCha20-Poly1305 with a key-committing tag, then an Ed25519 signature by the author over the header and ciphertext. Every client re-checks the author's capability chain and role before importing, so a compromised relay cannot inject or upgrade a writer.
- Keys: a room key on admin devices only; per-epoch keys derived with HKDF-SHA256. **Rotate keys** in Share live moves the room to a fresh random epoch key and drops revoked members.
- Nonces: hedged (HMAC of a per-device secret, fresh randomness, a counter and the plaintext hash), so a broken random source on one device does not repeat a nonce.
- Signatures: strict Ed25519 on both sides (canonical encodings, no small-order points, `S < L`), with negative test vectors in `contracts/`.
- Ordering: a SHA-256 hash chain over every sequenced entry. Every signed op also binds the author's chain head (`last_seq`, first 16 bytes of the chain hash) inside the signed portion, so a relay cannot strip it: an op cross-posted from a forked shadow log verifies everywhere else and still trips `ERR_RELAY_EQUIVOCATION` on the victim's device. A relay that rolls back history or shows two members different histories is detected (`ERR_RELAY_ROLLBACK`, `ERR_RELAY_EQUIVOCATION`); the share stops writing to disk until you choose **Rejoin**. If the relay simply loses its most recent entries (a restore from backup, not a fork), the client re-uploads the matching tail instead of detaching.
- Safety numbers: the 6-word comparison phrase is computed over the live chain head `(seq, chain_hash)`, not the last checkpoint. Two members on opposite sides of a fork see different words immediately; two converged members always agree.
- Libraries: `@noble/ciphers`, `@noble/curves`, `@noble/hashes` in TypeScript; `ed25519-dalek`, `curve25519-dalek`, `sha2`, `hmac` in Rust. No custom primitives.

The full contract with golden vectors is `contracts/obre1-v1.json`; the spec is `docs/SPEC.md` section 5.

## Links and the `#v1.` fragment

- In a share link, `https://mp-share.abhaymettu.com/r/<room id>#v1.<key material>`, everything after `#` is the fragment. Browsers never send it in a request, and it never appears in the relay's logs.
- The web guest reads the fragment in its first script, keeps it in memory, and removes it from the address bar with `history.replaceState` before any other script, request or render.
- The guest page sends `Referrer-Policy: no-referrer` and a Content-Security-Policy that allows scripts only from its own origin, with SRI on every script and stylesheet, and network connections only to the relay.
- The guest stores nothing: no cookies, localStorage, sessionStorage or IndexedDB.

**A link is a key.** Anyone holding it can join with its role until you revoke it, but two limits now narrow that window. Every invite link's certificate expires 24 hours after it is minted. An edit link is also single-use: its fragment carries a random admission secret in place of the epoch key and the link's own key, and both real keys sit on the relay in a box sealed under `HKDF(secret)` that the relay destroys atomically on the first claim. A second join on the same edit link fails `ERR_LINK_SPENT`; the relay never sees the secret or the epoch key, only an opaque ciphertext under a one-way lookup key. **Rotate keys** re-keys the room for every member and link not revoked, so revoke a link first to cut it. Send links over a channel you trust. Links shared in a chat app's preview can be fetched by the app's servers, but the fragment is not sent.

## Agents

- Each agent gets its own capability certificate with a role (Editor, Propose, Read-only) and an expiry, signed by the owner or a sponsoring member. A sponsor's agent expires no later than the sponsor; only the owner can choose Never. The relay enforces the certificate (a Read-only agent cannot write; an expired or revoked one cannot connect). Propose lives in the encrypted share policy, which the relay cannot read: every client refuses a Propose agent's direct edits, and `obmp-agent` stores its changes under `.agents/proposals/`. An agent cannot raise its own role.
- **Revoke** adds the agent's capability id to the room's revoked set. The relay closes its sockets and refuses new ones, and every client rejects its later ops.
- `obmp-agent` refuses a key on the command line (exit 11), stores keys at mode 0600, and passes every output line through a redactor that knows each stored key in each encoding it can appear in. An Editor agent key is opened on its first use, and the opened key replaces the stored one: from then on that file is a reusable key until revoke or expiry. `obmp-agent doctor` scans shell history, MCP client configs and Docker files for leaked keys (exit 12).
- Agents can never write instruction files (`AGENTS.md`, `CLAUDE.md`, `SKILL.md`, `.cursorrules`, `.mcp.json` and others), `.agents/` (except their own proposals and appends to the handoff ledger), or tool folders (`.obsidian/`, `.github/`, `.claude/`, `.codex/`, `.cursor/`, `.vscode/`). This blocks one agent from planting instructions for the next.
- `.obsidian/`, `.git/`, `.trash/`, `.env*`, `*.pem` and `*.key` never reach an agent at all.
- Agent file access goes through a jail: relative POSIX paths only, no `..`, every path component `lstat`ed, symlinks never followed, final open with `O_NOFOLLOW` and an inode check.

## Media and XSS shield

Shared notes are written by other people and by agents, so their content is untrusted.

- In a share that holds an agent or a link, external images, iframes and embeds render as a placeholder until you click **Load**. A rendered image URL is a way to leak note text to a third-party server; the shield stops it by default. The toggle is **External media blocked** in Share live.
- Links are checked against a URI scheme allowlist in Live Preview, reading view, canvas and hover previews.
- Bidirectional-text control characters in note text, canvas text, agent and member names, and file names and paths in the plugin's own views and the Web Guest are shown as visible markers, so a file name cannot disguise its extension. Obsidian's file explorer and tab titles are Obsidian's UI and show the raw name.
- CSV cells an agent writes through `obmp-agent`'s write tools (MCP and CLI) that start with `=`, `+`, `-`, `@`, a tab or a carriage return, and are not numbers, are prefixed with `'` unless the share policy sets `allow_csv_formulas`. Files an agent changes in a mounted folder are kept byte-exact. The plugin has no agent screens in 0.2, so it shows no formula-cell prompt.

## Known limits in v0.1

- The relay authentication proof binds no relay identity. A malicious relay can forward a challenge from another relay; it learns nothing it could not already see as a relay.
- Removing a member without **Rotate keys** stops them at the relay, but they keep the epoch key for content they already had access to. Rotate after removing anyone you no longer trust.
- `NativeVaultBackend` (agents on a plain vault folder) cannot revoke an agent remotely or verify who wrote a change. Its policy file is enforced by the honest `obmp-agent` process, not cryptographically.
- The demo relay at `mp-relay.abhaymettu.com` is one shared server with caps. Self-host for anything you depend on: `relay/SELF-HOST.md`.

## OBRE-1 compared with MLS (RFC 9420)

Both are group messaging security protocols. They make different trades because the threat here is a hostile relay storing ciphertext, not a passive network.

| Property | MLS (RFC 9420) | OBRE-1 |
|---|---|---|
| Group key evolution | TreeKEM: log-n key update, forward secrecy and post-compromise security per commit | Random per-epoch key distributed in X25519 wraps on rotate; forward secrecy per epoch, no tree |
| Member removal | Remove proposal, tree blanking, immediate key erasure | Rotate to a fresh random epoch key; removed caps never receive the wrap |
| Ordering / history | Server ordering trusted; no hash chain | SHA-256 chain over every entry, verified end to end; signed ops bind the author's chain head |
| Equivocation detection | Out of scope (relies on transparent verification) | Built in: signed chain binding, presence head reports, checkpoint attestation quorum |
| Offline catch-up | Application-defined | Compact key-encrypted checkpoints with quorum-verified status, dispute rollback |
| Deniability / metadata | Server sees group size and epoch cadence | Relay sees padded sizes and timing only; see the disclosure table below |
| Implementation surface | Full MLS stack | `@noble` primitives in TypeScript, `dalek`/`sha2`/`hmac` in Rust; no custom primitives |

## Metadata disclosure

| Data | Cloudflare (TLS edge) | Relay operator | Neither |
|---|---|---|---|
| Client IP address and connection timing | sees | sees | |
| TLS plaintext sizes and cadence | sees aggregate flow | sees per-frame padded sizes | |
| Room id | | sees (it is the lookup key) | hidden from the edge inside TLS |
| Capability ids, roles, join and leave times | | sees | |
| Op count and padded op sizes per room | | sees | exact plaintext sizes hidden by bucket and Padme padding |
| Note text, file names, paths, folder structure | | | never leaves the encryption boundary |
| Presence content (cursor, display names) | | | never |
| Room key, epoch keys, link admission secrets | | | never: single-use boxes are sealed client-side |
| Attachments in clear | | | never: chunked AEAD with a per-blob key |
| Which caps belong to the same person | | sees socket timing correlation only | |

## Threat table for the 2026-12 hardening packet

| Threat | Before | Now |
|---|---|---|
| Relay loses power mid-write | op acked but lost on disk | ack only after a `synchronous = FULL` group commit (ADR-23); `kill_powercut` proves the acked row survives |
| Relay restores an old database | client detaches `ERR_RELAY_ROLLBACK` even when nothing malicious happened | matching-tail re-upload heals it; hash mismatch still detaches |
| Crafted Loro blob claiming huge op counts (`loro#1349`) or reusing OpIds (`loro#793`) | imported raw | pre-import guards bound change count (absolute, and never past the blob's op span), peer count and op span per byte; overlapping counter spans must match the accepted doc exactly. Hot, cold, checkpoint, scratch-judged and proposal imports pass the guard; seeded fuzz covers 500 mutations |
| Relay serves forked logs to two members | detected only at checkpoint cadence | signed chain binding in every op plus a live-head 6-word SAS: first cross-relayed op or a glance at the words exposes it |
| Leaked edit link reused or passed around | raw epoch key in the fragment, valid until rotation | 24 h cert expiry plus single-use HKDF admission box burned on first claim |
| Attachment sizes fingerprint content | flat 4 KiB multiple padding | Padme padding: under 12 percent overhead, O(log log M) bits of size leakage |
| Share-link origin hardcoded in the crypto layer | hidden fallback | the origin is an explicit argument the caller passes |
