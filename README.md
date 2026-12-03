# Multiplayer for Obsidian

Live co-editing of one note or one folder, end-to-end encrypted. Notes stay plain Markdown files on disk.

**The disk is a peer.** Anything that writes a shared file (another editor, git, a script) is merged like a collaborator's typing: diffed against the last version both sides held, then applied as edits. The file on disk and the live document converge.

Right-click a note or folder, choose **Share live...**, copy the link. People with Obsidian join from the link. Anyone else opens it in a browser, no install.

## Status

Version 0.2.3. Early, and these are its current limits.

| Area | State today |
|---|---|
| Platform | Desktop only. No phone run is on record, so the manifest says `isDesktopOnly: true`. |
| Community Plugins | Listed at [community.obsidian.md/plugins/multiplayer](https://community.obsidian.md/plugins/multiplayer). BRAT and the release files also work. |
| Version mix | 0.2 changes the op format. A 0.2 device and a 0.1.x device cannot share; update every device together. |
| Obsidian Sync on a shared folder | Detected from Sync's own settings; the plugin turns on its stale-write guards for that folder and shows a notice. Excluding the folder from Sync is still the cleanest setup. |
| Canvas and Bases | Synced as whole files inside a folder share, merged per card and per key. Not live. A `.base` keeps its comments and key order; a comment-only edit reaches other devices with the next value change. |
| Deleting many files | Deleting more than 5 files, or 10% of a share, at once is held on that device, unsent, behind a **Share delete** or **Undo** notice. Undo writes every file back byte for byte. |
| CJK and other IME input | A remote edit that touches text being composed waits until composition ends (at most 5 s). Covered by unit tests, not yet by a real CJK keyboard. |
| Bundle size | `main.js` is 2.2 MB, with the CRDT engine's WASM compressed inside it. |
| Global patches | No browser or Electron global is patched. Obsidian's sanitizer gets one hook through its own hook API, to hold remote media in shared notes. Two hooks on Obsidian objects remain: undo and redo in shared notes, and link frames on shared canvases. |
| Share links | Every link expires after 24 hours. An Editor link, and an agent key that can edit or propose, works once: its key sits in a relay box that the first join opens and deletes. Read-only links and keys carry the key in the link. |
| Safety words | Six words over the relay's history, shown with the edit number they were read at. They change with every edit, so compare them at the same edit. |
| Relay restarts | The relay writes every edit to disk before it confirms it. A device that restarts after a relay lost its last edits still detaches. |

## How it works

- **Blind relay.** The relay orders and stores encrypted ops. Keys travel in the link's `#v1.` fragment, which browsers never send to a server. The relay never sees note text, file names or keys.
- **One engine.** A Loro CRDT per note and per folder tree. The editor binds to it through CodeMirror 6; the disk binds to it through a three-way diff.
- **Roles.** Each member holds a signed key with one role: Editor, Propose or Read-only. Every client checks the signature.
- **Web guest.** A share link opens in any browser at `mp-share.abhaymettu.com`. Nothing is stored in the browser.

The protocol is specified in [docs/SPEC.md](docs/SPEC.md) and the threat model in [SECURITY.md](SECURITY.md).

## Install

**BRAT.** Install [BRAT](https://github.com/TfTHacker/obsidian42-brat), run **BRAT: Add a beta plugin for testing**, paste:

```
abhaymettu/obsidian-multiplayer
```

**Manual.** Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/abhaymettu/obsidian-multiplayer/releases/latest) into `<vault>/.obsidian/plugins/multiplayer/`.

Then reload Obsidian and enable **Multiplayer** under Settings, Community plugins.

## If your vault already syncs

- **Obsidian Sync.** Exclude the shared folder under Settings, Sync, Excluded folders. Two channels on one folder can produce stale writes and conflict copies.
- **iCloud, Dropbox.** Same rule: the live share owns the folder.
- **Git.** Commit as usual. `.git/` is never synced.
- `.obsidian/`, `.git/`, `.trash/`, `.env*`, `*.pem`, `*.key`, SSH keys, `.npmrc`, `.netrc` and other credential files never leave the device.

## The demo relay

`wss://mp-relay.abhaymettu.com` is a public demo relay: capped, with no uptime promise. It sees only ciphertext, but it is one shared server. For anything you depend on, run your own ([relay/SELF-HOST.md](relay/SELF-HOST.md)) and paste its URL under Settings, Relay.

## Network use

The plugin connects only to the relay set under Settings, Relay (default: the demo relay above), and only while you have a share. Shares you keep reconnect when Obsidian opens. It sends encrypted ops, presence and capability proofs; nothing else leaves the device. Share links point at the web guest, `mp-share.abhaymettu.com`, which loads only when someone opens one. The plugin needs no account and sends no telemetry.

## Agents

An agent is one more writer, and files are the interface. A separate CLI, `obmp-agent`, joins a share with its own key and role: [docs/integration-guide.md](docs/integration-guide.md).

## Repository

| Path | What |
|---|---|
| `packages/core` | Engine: Loro CRDT, disk as a peer, OBRE-1 crypto, wire codec |
| `packages/plugin` | Obsidian plugin |
| `packages/web-guest` | Browser guest |
| `packages/agent-peer`, `packages/obmp-agent` | Agent CLI and MCP server |
| `relay/` | Rust blind relay (`obre1-relay`) |
| `contracts/` | Wire contract and golden vectors |
| `tests/kill-suite` | Adversarial scenarios and known-answer tests |

```sh
pnpm install
pnpm -r test
```

Build and test steps: [CONTRIBUTING.md](CONTRIBUTING.md). MIT licensed.
