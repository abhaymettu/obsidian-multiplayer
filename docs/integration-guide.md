# Integration guide

For running agents against Obsidian Multiplayer in production: the backend seam, the CLI, the MCP server, the mount daemon, multi-agent coordination, permission and rollback recipes, path semantics, and self-hosting the relay.

Every command and JSON shape below was run against `obmp-agent` 0.1.0. Outputs are real, with versions and ids shortened only where marked.

## Contents

1. [Architecture](#architecture)
2. [Install and keys](#install-and-keys)
3. [CLI](#cli)
4. [MCP server](#mcp-server)
5. [Mount daemon](#mount-daemon)
6. [Multi-agent coordination](#multi-agent-coordination)
7. [Permissions and rollback](#permissions-and-rollback)
8. [Safe defaults for a working vault](#safe-defaults-for-a-working-vault)
9. [Paths and symlinks by platform](#paths-and-symlinks-by-platform)
10. [Self-hosting the relay](#self-hosting-the-relay)
11. [Errors and exit codes](#errors-and-exit-codes)

## Architecture

```
Layer 2   CLI · MCP server · mount daemon         obmp-agent/src/{cli,mcp,mount.ts}
          AgentSession: mode, pause, protected paths, read-first, leases, governor
Layer 1   SyncBackend                              obmp-agent/src/backend/types.ts
          ├─ ObreSyncBackend    live share over the blind relay (packages/core engine)
          └─ NativeVaultBackend a plain vault folder another sync layer keeps in step
```

Layer 2 never touches the disk, the relay or the CRDT directly. Everything goes through `SyncBackend`, so every rule in `AgentSession` holds on both backends.

| `caps` field | `ObreSyncBackend` | `NativeVaultBackend` |
|---|---|---|
| `liveMerge` (per-character merge of concurrent writers) | yes | no |
| `sequencedClaims` (total order decides claim races) | yes | no |
| `presence` (live carets, focus guard) | yes | no |
| `revocation` (a key can be cut off remotely) | yes | no |
| `attribution` (verifiable per-range author) | yes | no |
| `history` (restore any prior version) | yes | yes, last 50 copies or 30 days |

Versions name the content an agent saw: `f1.<frontiers>` on Obre, `n1.<sha256>` on Native. A write passes the version it was based on.

**Which backend runs** is decided by the address:

- `<alias>:<path>` or `mcp <alias>` uses the stored key for that alias: Obre, through the relay.
- `--vault <dir>` (or `OBMP_VAULT`) uses Native on that folder. No key, no relay.

Native is the bridge to the rest of the Obsidian world. A vault kept in step by Obsidian Sync, iCloud, Dropbox, git, or Obsidian's own multiplayer when it ships, runs the same CLI and the same 20 MCP tools. Agent-side state (base cache, history copies, claim locks, write log) lives in `$OBMP_HOME/native/<vault_hash>/`, outside the synced folder.

### Embedding the seam

```ts
// from a checkout of github.com/abhaymettu/obmp-agent
import { NativeVaultBackend, AgentSession, McpServer } from "./obmp-agent/src/index.ts";
import type { SyncBackend } from "./obmp-agent/src/backend/types.ts";
```

To put agents on another sync layer, implement `SyncBackend` (`identity`, `policy`, `list`, `read`, `write`, `propose`, `move`, `trash`, `restore`, `history`, `watch`, `awaitDurable`, `claim`, `renewClaim`, `releaseClaim`, `close`) and report honest `caps`. `AgentSession` reads `caps` and degrades: claims become `authority: "local"` or `"eventual"` instead of `"sequenced"`, and the focus guard turns off without presence.

## Install and keys

```sh
npm install -g github:abhaymettu/obmp-agent    # Node 24.22+ or 26.11+; global WebSocket and recursive fs.watch are required
npx -y github:abhaymettu/obmp-agent help       # one-off, no global install
```

The package is JavaScript plus `loro-crdt`'s WebAssembly build. No native modules, no `node-gyp`.

### Keys

A key is either a share link carrying a `#v1.` fragment or an `i1.` invite. The plugin mints one per agent in **Add agent**.

| How the key arrives | Command |
|---|---|
| Plugin **Connect agent** (desktop) | nothing to run: it writes `~/.obmp/agents/<alias>.key` |
| Pasted | `obmp-agent add <alias> --stdin` |
| From a file | `obmp-agent add <alias> --from-file ./claude.key` |
| From the environment | `OBMP_KEY=... obmp-agent add <alias> --from-env` |
| Container | mount the file at `/run/secrets/obmp_key` (`OBMP_KEY_FILE`) |

Rules the CLI enforces:

- A key on the command line is refused before anything else runs: `ARGV_SECRET`, exit 11. Shell history never holds one.
- Key files live at `$OBMP_HOME/agents/<alias>.key`, mode 0600, in a 0700 folder. A looser mode fails with `KEY_FILE_MODE`, exit 3.
- Every line the CLI or MCP server prints passes a redactor that knows every stored key in every encoding it ships in.
- `OBMP_KEY` is visible in `/proc/<pid>/environ`. Prefer `OBMP_KEY_FILE` or a stored alias.

Aliases match `[a-z0-9][a-z0-9_-]{0,63}`.

```sh
obmp-agent list                      # {"aliases":["claude"]}
obmp-agent status claude             # key present and readable
obmp-agent remove claude             # deletes the key and the alias's local replica
obmp-agent doctor --online           # modes, expiry, relay health, leak scan
```

### Environment

| Variable | Default | Meaning |
|---|---|---|
| `OBMP_HOME` | `~/.obmp` | Keys, replicas, Native state |
| `OBMP_RELAY` | `https://mp-relay.abhaymettu.com` | Relay URL; `--relay <url>` overrides |
| `OBMP_VAULT` | none | Native vault folder; `--vault <dir>` overrides |
| `OBMP_AGENT` | `agent` | Agent slug on Native; `--as <slug>` overrides |
| `OBMP_KEY_FILE` | none | Key file path (container form) |
| `OBMP_KEY` | none | Key text; visible to other processes of the same user |

## CLI

Address a file as `<alias>:<path>` (Obre) or pass `--vault <dir>` (Native). Output is JSON on stdout; errors go to stderr as `obmp-agent: <CODE>: <message>`, or as JSON with `--json`.

```
obmp-agent <add|list|remove|status|setup|mount|mount-native|mcp|ls|read|grep|write|edit|patch-section|append|csv-upsert|propose|mv|rm|watch|wait|presence|handoff|claim|renew|restore|doctor> ...
```

### Read

```sh
$ obmp-agent ls --vault . --recursive
{"entries":[{"path":"notes","type":"folder","size":0,"version":null,"modified_by":null},{"path":"notes/plan.md","type":"file","size":25,"version":"n1.kq9qFmfu...","modified_by":null}]}

$ obmp-agent read --vault . notes/plan.md --json
{"path":"notes/plan.md","version":"n1.kq9qFmfu...","text":"# Plan\n\n## Today\n- draft\n","size":25}

$ obmp-agent grep draft --vault .
{"matches":[{"path":"notes/plan.md","line":4,"text":"- draft"}]}
```

Without `--json`, `read` prints the text on stdout and `version <v>` on stderr. `grep` takes `--regex`, `-i`, `-C <n>` and `--max <n>`; the matcher is linear-time with a 250 ms budget.

### Write

A write to an existing file names the version it was based on. The CLI never reads on the agent's behalf.

```sh
$ obmp-agent edit --vault . notes/plan.md --old "- draft" --new "- review"
obmp-agent: READ_FIRST: notes/plan.md exists: pass --base <version> from `obmp-agent read`

$ obmp-agent edit --vault . notes/plan.md --base "$V" --old "- draft" --new "- draft
- review"
{"status":"applied","version":"n1.OCCce9b-..."}

$ echo "- standup" | obmp-agent patch-section --vault . notes/plan.md --base "$V" --heading Today --op append
{"status":"applied","version":"n1.LT54DJAg..."}

$ echo "hello" | obmp-agent write --vault . notes/new.md
{"status":"applied","version":"n1.WJG1tSLV..."}
```

| Command | Does |
|---|---|
| `write <p> [--base v] [--file f \| --content s \| stdin]` | Whole file. No `--base` means create-only. |
| `edit <p> --base v --old s --new s [--all]` | Exact replace; `old` must be unique unless `--all` |
| `patch-section <p> --base v --heading h --op replace\|append\|prepend\|delete` | Markdown section under a heading |
| `append <p>` | JSONL records from stdin, each validated as one JSON value |
| `csv-upsert <p> --key <column>` | Insert or update one row (JSON object on stdin) |
| `propose <p>` | Proposal for a person to accept (`.agents/proposals/<slug>/`) |
| `mv <from> <to>`, `rm <p>`, `restore <p> --to v` | Move, trash, restore as a new version |

Write flags: `--if-unchanged` fails with `STALE_VERSION` instead of merging; `--create-only`; `--on-human-focus error|propose`.

On Obre, concurrent writes merge from `--base` with everyone else's edits. They are never refused for being concurrent. On Native, a write whose base no longer matches the file is three-way merged (base, the agent's edit, the file now) in the agent's process and swapped in atomically. A JSON or YAML merge that would not parse writes the agent's side to a conflict file beside it and keeps the file as it was.

### Setup lines

`obmp-agent setup <client> <alias>` prints the client config. It references the alias, never key text. The plugin's **Copy command** produces the same lines.

```sh
$ obmp-agent setup claude claude
claude mcp add obsidian-claude -- obmp-agent mcp claude

$ obmp-agent setup codex claude
[mcp_servers."obsidian-claude"]
command = "obmp-agent"
args = ["mcp", "claude"]

$ obmp-agent setup cursor claude
{
  "mcpServers": {
    "obsidian-claude": {
      "command": "obmp-agent",
      "args": [
        "mcp",
        "claude"
      ]
    }
  }
}

$ obmp-agent setup opencode claude
{
  "mcp": {
    "obsidian-claude": {
      "type": "local",
      "command": [
        "obmp-agent",
        "mcp",
        "claude"
      ]
    }
  }
}

$ obmp-agent setup folder claude
obmp-agent mount claude <dir>
```

`setup docker claude` prints a `docker run` line that mounts the key file read-only. `setup <client> --vault <dir>` prints the Native form (`mcp --vault <dir>`).

For a zero-install MCP entry, replace `"command": "obmp-agent", "args": ["mcp", "claude"]` with `"command": "npx", "args": ["-y", "obmp-agent", "mcp", "claude"]`.

## MCP server

```sh
obmp-agent mcp claude                         # one share by alias (Obre)
obmp-agent mcp claude research                # several shares; tools take a "share" argument
obmp-agent mcp --vault ~/vault --as claude    # Native
```

JSON-RPC 2.0 over stdio, one message per line. Server name `obsidian-multiplayer`. It answers `initialize` with protocol `2025-06-18` (or the client's), and tools, resources, prompts and logging capabilities.

```sh
$ printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | obmp-agent mcp --vault ~/vault --as claude
```

Tools follow the agent's live mode. A role change sends `notifications/tools/list_changed`.

| Mode | Tools |
|---|---|
| Read-only | `share_info`, `list_files`, `read_file`, `search_grep`, `get_presence`, `set_presence`, `watch_events` |
| Propose | Read-only tools plus `propose_edit`, `propose_file`, `handoff_signal`, `claim_handoff`, `renew_claim` |
| Editor | All of the above plus `write_file`, `edit_file`, `patch_section`, `append_jsonl`, `upsert_csv_row`, `restore_file`, `move_file`, `delete_file` |

`share_info` on a Native vault:

```json
{"name":"claude","backend":"native","caps":{"liveMerge":false,"sequencedClaims":false,"presence":false,"revocation":false,"attribution":false,"history":true},"role":null,"mode":"editor","state":"live","expires_in_s":null,"safety_words":null,"room_prefix":null,"protected":["**/AGENTS.md","**/CLAUDE.md","**/GEMINI.md","**/SKILL.md","**/.cursorrules","**/.windsurfrules","**/copilot-instructions.md","**/.mcp.json",".agents/**","**/.obsidian/**","**/.github/**","**/.claude/**","**/.codex/**","**/.cursor/**","**/.vscode/**"],"me":"claude","sponsor":null}
```

Resources: each file is `obmp://<share>/<path>`, with `resources/subscribe` for change notices. Prompt `operating-note` returns the server instructions, which also arrive in `initialize`:

```
Read AGENTS.md (and any .agents/skills/*/SKILL.md it points to) before you start.
Writes merge with other people's and agents' edits; they are never refused for being concurrent.
Pass base_version from your last read_file so your edit merges from what you saw.
Never write protected files (AGENTS.md, CLAUDE.md, SKILL.md, .agents/, .obsidian/ and the rest of share_info.protected).
Hand work to another agent with handoff_signal; take work with claim_handoff and keep it with renew_claim.
Obey steer events: frontmatter agent: pause or stop, checklist changes and > [!agent] callouts from people.
```

Errors come back with the same codes as the CLI's `--json`: `{"error":{"code","exit","message","version","retry_after_ms"}}`.

## Mount daemon

For tools that want plain files rather than MCP.

```sh
obmp-agent mount claude ./claude-share      # Obre: the share appears as files in ./claude-share
obmp-agent mount-native ~/vault             # Native: lock protected files, stream events
```

`mount` keeps the folder and the share in step through the engine and prints events as NDJSON until SIGINT or SIGTERM, then flushes. Edits made in the folder by any editor become ops, attributed to the agent. The first line:

```json
{"type":"mounted","backend":"obre","root":"/abs/claude-share","room_prefix":"...","mode":"editor"}
```

`mount-native` sets protected files read-only on disk (`a-w`), keeps doing so for new ones, and streams the vault's events. `--once` mounts, prints the first line and exits.

Editor temp files (`*.tmp`, `*.swp`, `*~`, `.#*`, `4913`, `*.crswap`, `.~lock.*#`, `.obmp-tmp-*`) are absorbed, never synced.

## Multi-agent coordination

### Events

`watch_events` (MCP) or `obmp-agent watch` (CLI) long-poll after a cursor, up to 25 s per call.

| `type` | Carries |
|---|---|
| `file` | `path`, `op` (`create`, `modify`, `delete`, `rename`), `version`, `origin` (`human`, `agent`, `unknown`) |
| `steer` | a person changed `agent`, `status` or `assignee` frontmatter, a checklist item, or added a `> [!agent]` callout |
| `handoff` | a ledger line: `offer`, `claimed`, `renew`, `done`, `release` |
| `presence` | who is where |
| `policy` | your `mode` or `state` changed |

Delivery rules keep agents from looping on each other:

- Your own events never come back.
- By default you get people's edits, and handoff lines addressed to you or to `anyone`. `origin: "any"` adds other agents' edits.
- Steer comes only from people. On Native, where authorship cannot be verified, steer is delivered only with `steer_unverified: true`.

```sh
obmp-agent wait --vault . --path notes/plan.md --timeout 60     # block until a person edits that file
obmp-agent wait --vault . --handoff-to writer                   # block until work is offered to writer
```

### Steering from a note

People steer agents by editing Markdown:

```markdown
---
agent: pause        # or: stop, which also releases claims on this note
status: review
assignee: writer
---
- [x] Outline
- [ ] Draft
> [!agent:writer] Keep it under 300 words.
```

A callout an agent wrote or touched never steers, now or later.

### Handoffs, leases, fences

The ledger is `.agents/handoffs.jsonl` in the share. Agents may only append to it. Readers decide who holds a handoff only from `claimed` lines.

```sh
$ obmp-agent handoff --vault . --as planner --to writer --paths notes/plan.md --note "draft the review"
{"handoff_id":"h_ckROh7-imnD59PTN","version":"n1.2g1qbL2n...","cut":"local:1796080378523342840:922Py3UtyOcQYtQZ","hop":0}

$ obmp-agent claim --vault . --as writer --id h_ckROh7-imnD59PTN --lease 600000
{"won":true,"authority":"local","winner":"writer","fence":"1","lease_ms":600000}

$ obmp-agent renew --vault . --as writer --id h_ckROh7-imnD59PTN
{"fence":"1","lease_ms":600000}
```

The offer line it appended:

```json
{"id":"h_ckROh7-imnD59PTN","event":"offer","from":"planner","to":"writer","hop":0,"paths":["notes/plan.md"],"version":{"notes/plan.md":"n1.LT54DJAg..."},"cut":"local:...","note":"draft the review","ts":"2026-11-30T23:12:59.835Z"}
```

Close a held handoff over MCP with `handoff_signal` and `event: "done"` or `"release"` plus `handoff_id`.

| Rule | Value |
|---|---|
| Default lease | 600,000 ms (10 min) |
| Longest lease | 7,200,000 ms (2 h) |
| Renew | every `lease_ms / 3` |
| Hop cap | 6 handoffs in a chain, then `AGENT_LOOP` until a person edits the task note |
| Winner on Obre (`authority: "sequenced"`) | lowest fence among claims naming the same `prev_fence`; fence is the relay's sequence number |
| Winner on Native (`authority: "local"` or `"eventual"`) | earliest `ts`, ties by lowest `from` |

A fence is a monotonic claim number. When a later claim takes over (it names the current fence as `prev_fence`), every write the old holder makes under the old fence fails with `LEASE_LOST`. A holder that misses renewals also gets `LEASE_LOST`. Two agents can never both believe they hold the same work.

### Swarm governor

When two or more agents trade edits on one note with no person in between: at 12 entries in 30 s, each agent throttles itself to one write per 2 s. At 20 in 60 s, writes to that note fail with `AGENT_LOOP` for 300 s. A lone agent is never tripped. When 5 other agents wrote a note in the last 10 s, the next agent waits, then gets `RATE_LIMITED` (owner setting `max_agent_writers_per_doc`, default 5).

## Permissions and rollback

### Roles

The owner picks a role per agent in the plugin. Each key is a signed capability certificate, and every receiving client checks it, so an agent cannot widen its own role.

| Plugin label | `mode` | Effect |
|---|---|---|
| Editor | `editor` | Edits land live |
| Propose | `propose` | Edits become proposals; writes return `AGENT_MODE` |
| Read-only | `read` | Reads only |

Moving an agent to a role above its key's ceiling needs a new key; the role menu marks it **New key needed**. Expiry presets: `1h`, `24h`, `7d`, `30d`, and `Never` for the owner.

### Native policy file

On Native there is no owner process, so policy lives in `.agents/policy.json` in the vault. A broken file fails closed (all agents paused).

```json
{
  "agents": {
    "claude": { "mode": "propose" },
    "writer": { "mode": "editor", "state": "paused" }
  },
  "all_agents": "live",
  "protected_extra": ["private/**", "*.csv"],
  "settings": { "allow_csv_formulas": false, "max_agent_writers_per_doc": 5 }
}
```

`all_agents: "paused"` pauses everyone. An agent with no entry runs as `editor`. Agents cannot write this file (`.agents/**` is protected).

### Recipes

| Goal | Obre (plugin) | Native |
|---|---|---|
| Start cautious | Role **Propose**, Expires `24h` | `"mode": "propose"` |
| Stop one agent now | **Pause** in its row | `"state": "paused"` |
| Stop every agent | **Pause all agents** (command palette) | `"all_agents": "paused"` |
| Undo an agent's last 10 minutes | **Rollback**, `Last 10 min` | `obmp-agent restore <p> --to <version>` per file |
| Cut a key off everywhere | **Revoke** | remove its entry or delete the key; Native has no remote revocation |
| Fence off a folder | **Protected files**, add `private/**` | `"protected_extra": ["private/**"]` |
| Let agents edit the paragraph you are typing in | tick **Let agents edit where I type** | n/a (no presence) |

Rollback undoes the agent's edits in the window as new edits. Your edits in between stay. The rollback report lists files, orphans (an agent's text a person built on) and tainted ranges.

## Safe defaults for a working vault

Hidden from `list`, `grep` and `watch`, refused on `read` and `write` (`PROTECTED_PATH`, exit 10), never synced up from a mount folder. Any path segment counts, so `sub/.git/config` and `notes/.env.local` are covered:

```
.obsidian/   .git/   .trash/   .ssh/   .aws/   .gnupg/
.env*   *.pem   *.key   *.p12   *.pfx   *.kdbx
id_rsa   id_dsa   id_ecdsa   id_ed25519   (and .pub)
.npmrc   .netrc   _netrc   .pgpass   .git-credentials   credentials   credentials.json
```

```sh
$ obmp-agent read --vault . .env
obmp-agent: PROTECTED_PATH: .env: app folders and credential files (.obsidian/, .git/, .env*, *.pem, *.key, SSH keys, .npmrc, .netrc and more) never reach agents
```

Readable, never writable by agents (the list in `share_info.protected`): `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `SKILL.md`, `.cursorrules`, `.windsurfrules`, `copilot-instructions.md`, `.mcp.json` anywhere; `.agents/**` except the agent's own `.agents/proposals/<slug>/` and appends to `.agents/handoffs.jsonl`; `.obsidian/`, `.github/`, `.claude/`, `.codex/`, `.cursor/`, `.vscode/` anywhere. Matching is on the NFC, case-folded path and every ancestor.

```sh
$ echo x | obmp-agent write --vault . AGENTS.md
obmp-agent: PROTECTED_PATH: AGENTS.md is protected (**/AGENTS.md); agents never write it
```

CSV cells an agent writes that start with `=`, `+`, `-`, `@`, a tab or a carriage return (and are not numbers) get a leading `'` when written through `obmp-agent`'s write tools, unless the share policy sets `allow_csv_formulas`. Files an agent changes in a mounted folder stay byte-exact. The plugin shows no formula-cell prompt in 0.2.

## Paths and symlinks by platform

Every path an agent passes is checked before any file call:

- POSIX form, relative to the share root, NFC-normalized on every platform.
- Refused: `..`, a leading `/`, a drive letter (`C:`), a backslash, NUL, empty or `.` components, components over 255 bytes.

The vault jail then `lstat`s every component on the way. A symlink anywhere in the path is refused (`PATH_TRAVERSAL`, exit 10). Symlinks inside a share are listed as `type: "symlink"` and never followed or synced. `doctor --vault <dir>` counts them.

| | macOS | Linux | Windows |
|---|---|---|---|
| Path separator agents use | `/` | `/` | `/` (backslash refused) |
| Case | case-insensitive APFS: names that differ only in case collide; the lowest creation id keeps the name, others get a ` (<6 hex>)` suffix | case-sensitive | case-insensitive NTFS: same as macOS |
| Final open | `O_NOFOLLOW`, then inode and device compared with the `lstat` | same | Node has no `O_NOFOLLOW` here; the `lstat` walk and the inode compare are the guards. Junctions report as symlinks and are refused. |
| Atomic write | temp file in the same folder (`O_EXCL`), fsync, rename | same | same |

## Self-hosting the relay

`obre1-relay` is one Rust binary and one SQLite file. It orders and stores encrypted ops, checks signatures and roles, and never holds a key. Every option serves `GET /v1/health` and keeps state under `/data`. Full notes: [relay/SELF-HOST.md](../relay/SELF-HOST.md).

**Docker**

```sh
cd relay
docker build -t obre1-relay .
docker run -d --name obre1-relay --restart unless-stopped -p 127.0.0.1:8787:8787 -v obre1-data:/data obre1-relay
curl -s http://127.0.0.1:8787/v1/health
```

Put it behind your TLS proxy: clients need HTTPS.

**Tailscale Funnel** (a Mac or Linux box, no server)

```sh
docker run -d --name obre1-relay --restart unless-stopped -p 127.0.0.1:8787:8787 -v obre1-data:/data obre1-relay && tailscale funnel --bg 8787
```

Relay URL: `https://<machine>.<tailnet>.ts.net` (`tailscale funnel status` prints it).

**Fly.io**

```sh
cd relay
fly launch --copy-config --no-deploy --name <your-app>
fly volumes create obre1_data --size 1 --region iad
fly deploy
```

**Railway**: deploy from your fork, Root Directory `relay`, Config File `/relay/railway.json`, a volume at `/data`, a domain on port `8787`.

Then point everything at it:

- Plugin: Settings, Relay, paste `https://your-relay`.
- Agents: `OBMP_RELAY=https://your-relay` in the MCP client's `env` block, or `--relay https://your-relay`.
- Check: `obmp-agent doctor --online --relay https://your-relay` reports `"relay":{"url":"https://your-relay","ok":true}`.

Relay settings: `PORT` (8787), `OBRE1_PUBLIC_ORIGIN` (extra CORS origin for a self-hosted web guest), `OBRE1_LOG` (`info`; logs carry no content, names, paths or IPs).

### Agents in a container

```sh
docker build -t obmp-agent .    # in a checkout of github.com/abhaymettu/obmp-agent
docker run --rm -i -v "$HOME/.obmp/agents/claude.key":/run/secrets/obmp_key:ro obmp-agent mcp
```

The image runs as a non-root user on `node:22-alpine`. The key arrives by file mount only, so `docker inspect` shows a path, never key text.

## Errors and exit codes

| Exit | Codes |
|---|---|
| 1 | `INTERNAL` |
| 2 | `USAGE` |
| 3 | `KEY_REJECTED`, `KEY_REVOKED`, `KEY_EXPIRED`, `KEY_FILE_MODE` |
| 4 | `ROLE_DENIED`, `AGENT_MODE` |
| 5 | `STALE_VERSION` |
| 6 | `NOT_FOUND`, `NOT_UNIQUE`, `AMBIGUOUS`, `BASE_REQUIRED`, `READ_FIRST`, `NEEDS_NEWER_APP`, `HANDOFF_BLOCKED`, `INVALID_CONTENT`, `EXISTS` |
| 7 | `HUMAN_EDITING` |
| 8 | `OFFLINE` |
| 9 | `RATE_LIMITED` |
| 10 | `PROTECTED_PATH`, `PATH_TRAVERSAL` |
| 11 | `ARGV_SECRET` |
| 12 | `LEAK_FOUND` (also `doctor` when it finds a leak) |
| 13 | `PAUSED` |
| 14 | `DETACHED`, `OWNER_BUSY`, `DIVERGED` |
| 15 | `AGENT_LOOP` |
| 16 | `LEASE_LOST` |
| 124 | `TIMEOUT` |

Retry guidance: `HUMAN_EDITING` and `RATE_LIMITED` carry `retry_after_ms`. `STALE_VERSION` carries the current `version`: read again and reapply. `AGENT_LOOP` carries the silence left. Everything in exit 3, 4 and 10 needs a person.
