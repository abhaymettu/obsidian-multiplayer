# Changelog

## 0.2.1 (2026-12-01)

**Fixes**
- A device no longer quarantines a peer's live edits as a reused OpId. The guard compared Loro's change export, which groups the same ops differently by how they arrived (live updates or one full update). Equal change exports still pass at once; unequal ones are now compared per counter.
- CI runs on every push again. The workflow file had been rejected since 0.1.0.

## 0.2.0 (2026-12-01)

**Breaking**
- The op format is version 2: each op binds the relay's last seq and chain hash it saw (24 bytes more per op). 0.2 and 0.1.x devices cannot share; update every device together.

**Security and relay**
- The relay writes every edit to disk (SQLite `synchronous = FULL`, commits grouped every 3 ms or 64 ops) before it confirms or forwards it, so a power cut no longer rolls back confirmed edits.
- When a relay loses its last edits across a restart, the devices that hold them upload them again under the same seq and chain hash; a member's re-upload is checked against its whole certificate chain.
- Every incoming Loro update is bounded by its header before import (change count, op span per byte, peer count), and an update that reuses op ids this device already holds with other content is refused, the device's own id included.
- The six safety words cover the relay's live history head, so two devices on a forked relay see different words. The Paused screen shows the edit number the words were read at.
- Share links expire after 24 hours. An Editor link works once: its key waits in a sealed relay box that the first join opens and deletes. An agent's Editor key is such a link too: its first use opens it, and `obmp-agent` keeps the opened key under its alias for mount, one-shot commands and mcp.
- Op bodies are padded to power-of-two sizes (256 B minimum) and the last chunk of an attachment to its Padme length, so a note's size leaks less through the relay.

**Plugin**
- `main.js` is 2.2 MB (was 6.2 MB): the WASM engine is compressed inside it, with no extra file or download.
- No browser or Electron globals are patched. The media shield acts on shared notes, their reading view and shared canvases only.
- On desktop a minimized window keeps syncing.
- A remote edit that touches text being composed with an IME waits until composition ends.
- Agent screens (the agent list, Rollback and the CSV formula prompt) left the plugin; agents work through `obmp-agent`. Suggestion marks and their review in Live Preview stay, and so does **Revoke** for people and links in the Share window.

**Fixes**
- A line moved in a file on disk while someone edits it elsewhere no longer carries their edit onto the line next to it: the disk diff keeps whole lines together (diff ALGO 2), and a rejoin merge either places the edit on its own line or writes a conflict file. Two devices adding list items at the same spot both keep their items.
- Checking an incoming edit no longer copies the whole note: each note keeps one checked copy that takes edits as they arrive (judge time flat at about 0.3 ms from 500 to 50,000 edits of history, was 3 to 63 ms), and an open editor keeps only the changes it may still need, not a full copy of the note per remote change.
- Deleting a folder of more than 5 files (or 10% of the share) no longer detaches the share. The deletes stay on this device, unsent, behind a Share delete | Undo notice; Undo writes every file back byte for byte. Only a missing share root still detaches.
- Obsidian Sync on a shared folder is now detected from Sync's own settings, so the stale-echo protections turn on for Sync users. The old hidden canary file never reached the other device (Sync skips dot-files); it is no longer written and leftover ones are removed.
- File system traps: two offline devices creating the same daily note get one note with both sets of lines, not a copy; a Mac (NFD) and Linux (NFC) spelling of an accented or Korean name are one note; the plugin tests the vault's drive for case folding at startup (Android was missed) and case-only renames reach case-insensitive drives; vim and JetBrains saves stay the same note and their backup files are never shared; iCloud evicting notes sends no deletes or empty files; Excalidraw drawings sync as whole files; editing a .base keeps its comments and key order on every device.
- Large shares: the file tree view no longer re-reads the whole tree from the CRDT on every change. A new note shows up in about 4 ms on a 10,000-note share (was about 300 ms), and a change that does not rename or move anything costs under 1 ms (`pnpm bench:scale`).

## 0.1.2 (2026-12-01)

Bug fix. No interface changes.

**Fixes**
- A suggestion's gutter mark shows in Live Preview on a line inside a callout, a table or the properties, and its review opens beside that block.
- The review of a suggestion in a long note shows the lines it changes, not the whole note removed and added again.
- A shared note joined into a folder is saved as that folder's note under its own name, not as a file named after the folder.
- Rollback's time windows count an agent's edits from when they happened, including edits that arrived while you were offline.
- `obmp-agent mount-native` no longer streams checkbox, callout or property events from notes inside `.git`, `.obsidian` or other hidden folders.
- A shared folder never writes files under `.git`, `.obsidian` or other hidden folders, or key and `.env` files, to your disk, even if another member's app put them in the share.

## 0.1.1 (2026-12-01)

Performance and bug fixes. No interface changes.

**Sync and performance**
- A peer keeps up with a burst of live edits: remote ops that queue up import as one batch per note, not one at a time. 20 writers at 25 ops/s no longer leave a reader behind for good.
- Lighter keystrokes: a local edit reuses its own version metadata, the attribution ledger saves incrementally, and SHA-256, HMAC, HKDF and XChaCha20-Poly1305 run on the runtime's native crypto where it has them, checked against the JS code at load.
- A remote op's header is read once, not three or four times.
- Many new keys at once no longer stall the engine: signature tables are built only on the JS path.
- Under a flood of remote edits, saving note snapshots slows to keep its share of CPU small; your own edits are saved at once as before.

**Fixes**
- Media opened with **Load** stays loaded in Reading view, Canvas and hover previews.
- Canvas cards in a live share show bidi markers in names with the media shield off too; the share dialog's revoke notice and labels show them as well.
- A delegated admin whose own key expires cannot mint an agent key that outlives it, "Never" included.
- `NativeVaultBackend`: the durability check refuses a file swapped for a hard link to a file outside the vault.
- **Pause** and **Resume** in the Agents popover update the row at once, and focus stays on the button.
- An agent that just edited without a live session (a one-shot CLI edit) shows **Writing** the file, not Offline.
- Rollback results read "1 file" and "1 orphan".
- **Pause all agents** in the command palette pauses agents in every share you own, not only one.
- **Copy command** with Runs on set to This computer writes the agent's key file first, as **Connect agent** does.
- In a folder share, the inline review of an agent's proposal shows its diff again.
- Suffixed SSH keys (`id_ed25519_work`, `id_rsa_github`) are hidden from agents, as the default ignore list says.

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
