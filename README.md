# Multiplayer for Obsidian

Live co-editing for Obsidian notes and folders, end-to-end encrypted. Notes stay plain Markdown files on disk, and anyone without Obsidian joins from a browser with no account.

[Community Plugins](https://community.obsidian.md/plugins/multiplayer) · [Latest release](https://github.com/abhaymettu/obsidian-multiplayer/releases/latest) · [Protocol spec](docs/SPEC.md) · [Security](SECURITY.md)

![One note shared live: Obsidian on the left, the same note in a browser on the right. Sam types a new checklist item and the SR cursor moves in both.](https://raw.githubusercontent.com/abhaymettu/obsidian-multiplayer/main/docs/assets/hero.gif)

## What it does

- **The disk is a peer.** Anything that writes a shared file (git, vim, a script, another editor) is merged like a collaborator's typing: diffed against the last version both sides held, then applied as edits. The file on disk and the live document converge.
- **Guests need only a browser.** A share link opens at `mp-share.abhaymettu.com` in any browser. Nothing to install, no account. The link is kept only in that tab, until it closes.
- **End-to-end encrypted.** The key rides in the link's `#v1.` fragment, which browsers never send to a server. The relay orders and stores ciphertext and never sees note text, file names or keys. You can run your own.
- **Signed roles.** Each member holds a key signed with one role: Editor, Propose or Read-only. An Editor link works once. Six safety words let two members confirm the relay showed them the same history.
- **Agents join as members.** The [`obmp-agent`](https://github.com/abhaymettu/obmp-agent) CLI and MCP server join a share with their own key and role. Their cursors read `[AI: name]`, and a Propose agent's edits wait for review in the editor gutter.
- **Folders, Canvas, Bases and attachments.** A folder share carries the whole tree. Canvas cards and Bases keys merge one by one; attachments travel as encrypted blobs.

## Install the plugin

**Community Plugins**

1. In Obsidian, open Settings, Community plugins, **Browse**.
2. Search for **Multiplayer** and select **Install**.
3. Select **Enable**.

The listing is also at [community.obsidian.md/plugins/multiplayer](https://community.obsidian.md/plugins/multiplayer).

**BRAT.** Install [BRAT](https://github.com/TfTHacker/obsidian42-brat), run **BRAT: Add a beta plugin for testing** and paste `abhaymettu/obsidian-multiplayer`.

**Manual.** Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/abhaymettu/obsidian-multiplayer/releases/latest) into `<vault>/.obsidian/plugins/multiplayer/`, reload Obsidian and enable **Multiplayer** under Settings, Community plugins.

Version 0.2.5 runs on Obsidian 1.11.4 or newer, on desktop and mobile.

## Share a note or folder

![Three steps: right-click a folder and choose Share live, pick Can edit and copy the link, then join from a browser by typing a name.](https://raw.githubusercontent.com/abhaymettu/obsidian-multiplayer/main/docs/assets/share-steps.png)

1. Right-click a note or folder in the file explorer and choose **Share live...**
2. Pick **Can view** or **Can edit**, then **Copy link**.
3. Send the link. People with the plugin run **Join shared note** and paste it. Anyone else opens it in a browser.

A link expires after 24 hours unless claimed. A claimed Edit link stays valid while the owner's device is online: it renews the member's access within 6 hours of the end. Copy link reuses a View link for 12 hours, then mints a fresh one. **Add agent** in the same window mints a key for an AI agent; the [quickstart](docs/quickstart.md) walks through one agent from first edit to rollback.

## How it works

![Architecture: on your device, Obsidian and the Markdown files on disk both bind to one Loro CRDT. Encrypted ops go to a blind relay, which forwards them to other Obsidian vaults, web guests and AI agents.](https://raw.githubusercontent.com/abhaymettu/obsidian-multiplayer/main/docs/assets/architecture.png)

- **One engine.** A Loro CRDT per note and one per folder tree. The editor binds to it through CodeMirror 6; the disk binds to it through a three-way diff.
- **Blind relay.** `obre1-relay` orders and stores encrypted ops, checks signatures and roles, and writes every edit to disk before it confirms it. It sees ciphertext, room ids and timing.
- **Keys.** Editor links, and agent keys that can edit or propose, keep their key in a relay box that the first join opens and deletes. Read-only links carry the key in the link.
- **Safety words.** Six words over the relay's history, shown with the edit number they were read at. They change with every edit, so two members compare them at the same edit.

The protocol is specified in [docs/SPEC.md](docs/SPEC.md) and the threat model in [SECURITY.md](SECURITY.md). Agents: [docs/integration-guide.md](docs/integration-guide.md).

## Alongside other sync

- **Obsidian Sync.** The plugin reads Sync's own settings. When Sync also covers a shared folder, the plugin turns on its stale-write guards for that folder and shows one notice per vault (Open Sync settings or Dismiss; it closes by itself after 8 s). The plugin's settings keep an Obsidian Sync row while the overlap lasts. Excluding the folder under Settings, Sync, Excluded folders is still the cleanest setup.
- **iCloud, Dropbox.** Let the live share own the folder.
- **Git.** Commit as usual. `.git/` is never synced.
- **Bulk deletes.** Deleting more than 5 files and more than 10% of a share at once is held on that device, unsent, behind a **Share delete** or **Undo** notice. Undo writes every file back byte for byte.

## Technical notes for 0.2.5

| Area | State |
|---|---|
| Platform | Desktop and mobile (`isDesktopOnly: false`). No Node or Electron API in the plugin. The web guest is checked in mobile WebKit at phone width; the plugin has not yet run on a real phone. |
| Version mix | 0.2 changed the op format. A 0.2 device and a 0.1.x device cannot share; update every device together. |
| Canvas and Bases | Synced as whole files inside a folder share and merged per card and per key, not live. A `.base` keeps its comments and key order; a comment-only edit reaches other devices with the next value change. |
| CJK and other IME input | A remote edit that touches text being composed waits until composition ends, at most 5 s. Covered by unit tests, not yet by a real CJK keyboard. |
| Relay restarts | A device that restarts after the relay lost its last edits detaches from the share. |
| Bundle | `main.js` is 2.2 MB, with the CRDT engine's WASM compressed inside it. |
| Global patches | None on browser or Electron globals. Obsidian's sanitizer gets one hook through its own hook API, to hold remote media in shared notes. Two hooks on Obsidian objects remain: undo and redo in shared notes, and link frames on shared canvases. |

## Network use and privacy

- **Relay.** The plugin connects only to the relay set under Settings, Relay, and only while you have a share. Shares you keep reconnect when Obsidian opens. The default, `https://mp-relay.abhaymettu.com`, is a public demo relay: capped, with no uptime promise.
- **What leaves the device.** Encrypted ops, presence and capability proofs. The relay sees ciphertext, room ids and timing; note text, file names and keys stay on members' devices.
- **Web guest.** Share links point at `mp-share.abhaymettu.com`, or the origin set under Settings, Share links. It loads only when someone opens a link.
- **Your own relay.** Run one with [relay/SELF-HOST.md](relay/SELF-HOST.md) and paste its URL under Settings, Relay.
- **Accounts and telemetry.** The plugin needs no account or payment and sends no telemetry.
- **Local storage.** `data.json` holds only the relay URL, the Share links origin when changed, your display name, your initials, `{room_id_b64u, root_path}` for each share and, once the Sync notice has shown, `syncNoticeShown: true`. Device keys and links live in Obsidian's secret storage (its local storage on versions without one); sync state lives in IndexedDB `obmp-<vault id>`. Obsidian's local storage also keeps two per-share flags, `obmp-haslink-<room>` and `obmp-shield-<room>`. The Web Guest keeps only its light or dark choice in `localStorage` (`obmp-theme`).
- **Never shared.** `.obsidian/`, `.git/`, `.trash/`, `.env*`, `*.pem`, `*.key`, SSH keys, `.npmrc`, `.netrc` and other credential files never leave the device.

## Repository

| Path | What |
|---|---|
| `packages/core` | Engine: Loro CRDT, disk as a peer, OBRE-1 crypto, wire codec |
| `packages/plugin` | Obsidian plugin |
| `packages/web-guest` | Browser guest |
| `relay/` | Rust blind relay (`obre1-relay`) |
| `contracts/` | Wire contract and golden vectors |
| `tests/kill-suite` | Adversarial scenarios and known-answer tests |

```sh
pnpm install
pnpm -r test
pnpm lint
```

The agent CLI and MCP server live in their own repo, [obmp-agent](https://github.com/abhaymettu/obmp-agent). Build and test steps are in [CONTRIBUTING.md](CONTRIBUTING.md). MIT licensed.
