# Changelog

## 0.1.0 (2026-11-30)

First public release.

**Plugin** (id `multiplayer`, folder `.obsidian/plugins/multiplayer`)
- **Share live** on a note or folder: live co-editing with cursors, end-to-end encrypted.
- Roles per member and per agent: Editor, Propose, Read-only. Propose turns every edit into a suggestion the owner accepts or rejects.
- **Pause** all agents, **Rollback** an agent's changes, **Revoke** a key, **Rotate keys**.
- **Add agent** mints a key (Propose by default; expiry never past your own key's) for Claude Code, Cursor, Codex, OpenCode, a folder agent or Docker, and **Add AGENTS.md** drops agent instructions into the share.
- Protected files (owner globs agents cannot write) and a focus guard that keeps agents out of the part of a note you are typing in.
- Media shield: in a share with an agent or a link, external images, iframes and embeds stay a placeholder until you click Load; links outside a URI scheme allowlist do not open; bidi control characters in names and paths show as markers.
- A relay caught rolling back or equivocating pauses the share and its disk writes until you choose **Rejoin**.

**Web guest**
- Join a share from a link in any browser, no install. The key stays in the `#v1` fragment and never reaches a server.

**Relay**
- `obre1-relay`: blind, stores ciphertext only, verifies every capability chain, hash-chained ordering with rollback and equivocation detection.
- Per-IP limits count an IPv6 /64 as one address; `--storage-max` caps the whole data directory; a backup runs at start when the newest is over 24 h old.
- Dockerfile, `fly.toml` and `railway.json` for self-hosting; Tailscale Funnel in one line.

**obmp-agent**
- CLI: `ls`, `read`, `edit`, `write`, `patch-section`, `grep`, `propose`, `claim`, `renew`, `handoff`, `doctor`, `setup`.
- MCP server (`obmp-agent mcp`) with the same verbs as tools.
- Mount daemon: an agent edits files in a plain folder and the daemon syncs them.
- `NativeVaultBackend`: run agents against a vault folder with no relay, alongside Obsidian Sync, iCloud, Dropbox or git.
- Default ignores keep secrets out of a share and out of `mount` events: `.env*`, SSH and TLS keys, `.npmrc`, `.netrc`, cloud and git credentials.
- `propose` stores an instruction file as `<name>.proposed`, so no agent harness loads a proposal as instructions.
- Leases, fences and handoffs so two agents do not overwrite each other or a human.
