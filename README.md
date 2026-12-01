# Multiplayer for Obsidian

Live co-editing of one note or one folder, for people and AI agents, end-to-end encrypted.

Right-click a note or folder, choose **Share live...**, copy the link. People with Obsidian join from the link. Anyone else opens it in a browser, no install. An agent (Claude Code, Codex, Cursor, OpenCode) joins with its own key and edits next to you.

- **Blind relay.** The relay orders and stores encrypted ops. Keys travel in the link's `#v1.` fragment, which browsers never send to a server. The relay never sees note text, file names or keys.
- **Web guest.** A share link opens in any browser at `mp-share.abhaymettu.com`. Nothing is stored in the browser.
- **Per-agent roles.** Each agent gets a signed key with one role: **Editor** (edits land live), **Propose** (you accept each edit) or **Read-only**. Every client checks the signature, so a role cannot be raised by the agent.
- **Pause, Rollback, Revoke.** One click per agent, or **Pause all agents** from the command palette. Rollback undoes an agent's edits over a window you pick.
- **Media shield.** In a share that holds an agent or a link, external images and embeds stay blocked until you click Load, and links outside a URI allowlist do not open.

## Works with Obsidian, not around it

Notes stay plain Markdown files on disk, and Multiplayer syncs only the note or folder you share.

Agents talk to a share through one interface, `SyncBackend`, with two implementations:

- `ObreSyncBackend`: live, through the encrypted relay. Character-level merge, presence, revocation.
- `NativeVaultBackend`: a plain vault folder that something else keeps in step (Obsidian Sync, iCloud, Dropbox, git, or Obsidian's own multiplayer when it ships). It runs without a relay or keys.

The same CLI and MCP tools run on both, so an agent setup keeps working whichever sync you use.

## Install the plugin

The Community Plugins listing is in review. Until then, pick one:

**1. BRAT.** Install [BRAT](https://github.com/TfTHacker/obsidian42-brat), run **BRAT: Add a beta plugin for testing**, paste:

```
abhaymettu/obsidian-multiplayer
```

**2. One command.** Pass your vault folder.

macOS or Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/abhaymettu/obsidian-multiplayer/main/scripts/install.sh | sh -s -- ~/path/to/vault
```

Windows (PowerShell):

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/abhaymettu/obsidian-multiplayer/main/scripts/install.ps1))) -Vault "$HOME\Documents\MyVault"
```

**3. Zip.** Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/abhaymettu/obsidian-multiplayer/releases/latest) into `<vault>/.obsidian/plugins/multiplayer/`.

Then reload Obsidian and enable **Multiplayer** under Settings, Community plugins.

## Add an agent

```sh
npm install -g obmp-agent          # Node 22+, no native build step
```

In Obsidian: **Share live...** on a folder, **Add agent**, pick a role and a client, **Copy command**. Paste it in a terminal. For Claude Code it reads:

```sh
claude mcp add obsidian-claude -- obmp-agent mcp claude
```

The key never appears in a command or a config file. It lives in `~/.obmp/agents/<alias>.key`, mode 0600.

Five-minute walkthrough: [docs/quickstart.md](docs/quickstart.md). Production setup, multi-agent handoffs and self-hosting: [docs/integration-guide.md](docs/integration-guide.md). Instructions for your agent: [docs/AGENTS-template.md](docs/AGENTS-template.md), [SKILL.md](SKILL.md), [llms.txt](llms.txt).

## The demo relay

`https://mp-relay.abhaymettu.com` (WebSocket at `wss://mp-relay.abhaymettu.com`) is a public demo relay: capped, with no uptime promise. It sees only ciphertext, but it is one shared server. For anything you depend on, run your own in about a minute ([relay/SELF-HOST.md](relay/SELF-HOST.md)) and paste its URL under Settings, Relay.

## Network use

The plugin connects only to the relay set under Settings, Relay (default: the demo relay above), and only while you have a share (shares you keep reconnect when Obsidian opens). It sends encrypted ops, presence and capability proofs; nothing else leaves the device. Share links point at the web guest, `mp-share.abhaymettu.com`, which loads only when someone opens one. The plugin needs no account and sends no telemetry.

## If your vault already syncs

- **Obsidian Sync.** Supported on the same folder. The plugin drops a canary file at the share root; when it sees a second channel delivering changes, that device switches to dual-channel mode, which holds back stale echoes, and shows one notice offering to exclude the folder from Sync. Excluding it is the cleanest setup.
- **iCloud, Dropbox.** Same rule: the live share owns the folder, and excluding it from the other sync avoids conflict copies.
- **Agents without the relay.** On a vault some other sync keeps in step, run agents on `NativeVaultBackend`: `obmp-agent mcp --vault <dir>`.
- **Git.** Commit as usual. `.git/` is never synced and never reaches an agent.
- Agents never see `.obsidian/`, `.git/`, `.trash/`, `.env*`, `*.pem`, `*.key`, SSH keys, `.npmrc`, `.netrc` or other credential files.

## Repository

| Path | What |
|---|---|
| `packages/core` | Engine: Loro CRDT, disk as a peer, OBRE-1 crypto, wire codec |
| `packages/plugin` | Obsidian plugin |
| `packages/web-guest` | Browser guest |
| `packages/agent-peer`, `packages/obmp-agent` | Agent CLI, MCP server, mount daemon |
| `relay/` | Rust blind relay (`obre1-relay`) |
| `contracts/` | Wire contract and golden vectors |
| `tests/kill-suite` | Adversarial scenarios and known-answer tests |

```sh
pnpm install
pnpm -r test
```

The protocol is specified in [docs/SPEC.md](docs/SPEC.md), the threat model in [SECURITY.md](SECURITY.md), and the build and test steps in [CONTRIBUTING.md](CONTRIBUTING.md). MIT licensed.
