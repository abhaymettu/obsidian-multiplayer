# Changelog

## 0.2.5 (2026-12-03)

**Fixes**
- The Obsidian Sync notice shows once per vault and closes by itself after 8 s, with a Dismiss button. Before, it stayed on screen until Sync settings opened, came back at every launch, and stacked one per share.
- While Sync also carries a share, the plugin's settings show one Obsidian Sync row that opens Sync settings.

## 0.2.4 (2026-12-03)

**Fixes**
- Renaming or moving a shared folder moves the share. Before, every device deleted each file of the share.
- Renaming a shared note keeps one note. Before, a ghost copy stayed under the old name.
- Two shares can no longer overlap (same folder, or one inside the other): the second is refused before any link is claimed. Before, files leaked between them.
- Members who joined by an Edit link stay in past 24 h: the owner's device renews their access while it is online, within 6 h of the end.
- A revoked or expired Web Guest stops typing at once and says why ("Access removed." or "This link expired."), and Rejoin shows only when it can work.
- An expired link says it expired before any claim, instead of "already used".
- Join, share and room failures read as one short line each, in Obsidian and in the Web Guest, never a raw error code.
- Joined shows after the first sync, not before.
- A dead sync Worker shows one notice instead of hanging.
- Follow mode follows a peer into other files and ends when they leave.
- Several devices on one key are listed apart, and carets on notes with frontmatter sit on the right word.
- Share full shows in Obsidian and in the Web Guest.
- Name and initials changed in settings reach the running share without a reload.

**Web Guest**
- Live Preview editor (headings, emphasis, links, task boxes, callouts and code drawn in place) and a Reading view, with a formatting toolbar (pinned above the keyboard on phones), a selection bar, Copy, Download `.md` and a light or dark switch. Undo stays with Loro: CodeMirror's history is not loaded.
- The link stays in that tab only (session storage): reload, Back and Forward, and an iOS tab the system discarded keep working; other tabs never see it.
- A single-use link is claimed with a nonce kept in the tab, so a lost reply or a closed tab can claim again within 10 min. A failed join no longer spends the link.
- A note deleted while open reads "Deleted." and stops editing.
- The bar reads Read-only for view links.

**Share modal**
- The six safety words show with their edit number.
- Add agent mints one agent key (Editor, Propose or Read-only, 24 h).
- Roles read Owner, Editor, Propose and Read-only everywhere.
- Links show when they end, and links build on the Share links origin setting.

**Relay**
- `POST /v1/box/{lookup}` claims a single-use box by nonce (`GET` still works for 0.2.3).
- A peer's last socket closing, or a revoke, sends `PEER_GONE` (0x21), so carets go at once. 0.2.3 logs each one as an unknown frame and draws nothing.
- An unknown room gets error 9 and a close; idle sockets close after 90 s.


**Platforms**
- Obsidian on desktop and mobile (`isDesktopOnly: false`). The plugin, core and Web Guest load no Node or Electron module, and the Web Guest passes a phone-sized WebKit and Chromium run (390 x 844, touch): join, type, converge, carets, no sideways scroll, 16 px inputs. No run on a physical phone is on record yet.

**Presence**
- A closed or hidden Web Guest tab leaves at once: the page sends a leave frame (ttl 0, on a doc id no share holds, so 0.2.3 also draws no caret) on `visibilitychange`, `pagehide` and `beforeunload`, and other devices drop its caret and pill. Back in front, the caret returns at once. Before, a gone peer's caret stayed until some other presence frame arrived.
- A peer whose frames stop (crash, lost network) goes when its 30 s ttl runs out, with no other traffic needed.
- An open note re-sends its caret every 10 s, so a reader who is not typing stays visible.
- Closing the last pane on a note, backgrounding the mobile app and unloading the plugin send the leave frame too.
- A caret stays on its text when someone types above it. Before, a held caret kept its first offset and slid into the wrong word.
- A viewer who never clicked into the note is listed with no caret, instead of a labelled caret on the first character (presence flag bit 2; 0.2.3 ignores it).
- Offline, backgrounded or cut off, a device lists nobody. A revoked member's caret goes at the revoke, and so do the carets of agents that member sponsored.

**Web Guest**
- Open in Obsidian. A view link shows it in the top bar. A single-use edit link first offers Open in Obsidian or Continue in browser and claims nothing until you pick, so the app gets an unspent link. The button opens `obsidian://multiplayer?open=<link>`, the plugin's own handler; note text still cannot open `obsidian://` links.
- The guest's stand-in `createEl` builds elements with `crelt` (already in the bundle through CodeMirror), so Obsidian's directory scanner reports no `prefer-create-el` warning.

**Build**
- `main.js` is about 2,115,000 bytes, under the 2,200,000 ceiling the new presence code had crossed: production builds pack the sync worker and the Loro WASM with zopfli. Development builds keep zlib.

**Agent CLI**
- `obmp-agent` lives in its own repository, https://github.com/abhaymettu/obmp-agent. Install with `npm install -g github:abhaymettu/obmp-agent` on Node 24.22 or newer (or 26.11 or newer: older Linux Node loses recursive `fs.watch` events after a rename). This repository's CI runs the agent's full suite against the current core on every push (`scripts/agent-suite.sh`).

## 0.2.3 (2026-12-02)

**Fixes**
- `obmp-agent` on a key: moving or deleting a note right after the agent creates it works. The engine writes the agent's new note to the mounted folder a moment later, so the move or delete found no file on disk and failed. It now waits for the file first.
- A note deleted by another device goes where your "Deleted files" setting says. It always went to the vault's `.trash` folder before.
- The link and media shield covers popout windows as well as the main window.
- The three settings (name, initials, relay) appear in Obsidian's settings search on Obsidian 1.13 and later.
- Rotate keys and the proposal marks in the editor gutter show Obsidian's focus ring when reached with the keyboard.
- `obmp-agent doctor` no longer follows redirects in its relay health check.

**Community directory review**
- The 0.2.2 review's 393 source and CSS findings are fixed in code: no type assertions TypeScript already knows, no `any` reads, window timers and Obsidian's DOM helpers in plugin code, `node:timers` and `node:http` in the agent, no control characters in regexes, no `!important`, `Error` rejections, `FileManager.trashFile`, and the config folder name kept in one place.
- `pnpm lint` runs Obsidian's ESLint rules (`eslint-plugin-obsidianmd`) and a CSS check with zero warnings allowed, and CI runs it on every push.
- Releases carry `main.js`, `manifest.json` and `styles.css` only. A tag push builds them in CI, attests `main.js` and `styles.css` (GitHub artifact attestations), and publishes the release. The root `package.json` has a `build` script for the directory's build check.

## 0.2.2 (2026-12-02)

**Fixes**
- A slow or busy device no longer quarantines a peer's honest edit as a stuck decode. The 300 ms decode watchdog counted the engine compiling its own code on the first import of each kind. The engine Worker now compiles those paths when it starts, before any edit arrives (40 to 95 ms once per Worker), and the watchdog stays at 300 ms.
- A decode that outlives the watchdog once is retried, not quarantined: the engine Worker restarts and imports the edit again. A busy thread looks the same as a stuck decode, and a quarantined edit never comes back. A second timeout on the same edit, or a crash in the decoder, still quarantines it.
- A long delete (7,000 characters or more in one go), a note of one repeated character, and a note with more than 4,096 writers no longer fail the size checks every incoming edit passes. The delete was quarantined, and the repeated-character note was skipped when the note was opened from storage. Tiny edits that claim more than a million changes are still refused.
- The decode watchdog now also covers the checks an edit passes before it is applied: an agent's edit, a reused-id check and a checkpoint check could hang the engine Worker with no timeout, and a decoder crash inside them was read as a bad edit while the engine kept running on a broken decoder. Both now quarantine the edit and restart the Worker.
- A device that joins or reconnects while the newest checkpoint is also the newest edit keeps its place across a restart. Its saved position sat one step above its saved high-water mark, so the next start threw the position away and downloaded the whole share again. KILL-05 (mobile memory ceiling) failed on CI from that download after the engine Worker recycle: 11.4 MiB against the 8 MiB ceiling.
- A device whose checkpoint download fails pauses instead of going live with the notes from before the checkpoint missing, and saves no resume point past the checkpoint it never got, so its next start downloads the checkpoint again.
- A queued edit for a note nobody has opened that reuses an edit id with other content is dropped when the note opens, and the edit is quarantined. Before, the note failed to open from then on, and so did every checkpoint of the share.
- The decode watchdog covers every read of an incoming edit: an edit's checks and its import share one 300 ms window instead of one window each, and the first read of an edit's header is watched too. A decoder crash in that header read restarts the engine Worker instead of passing for a bad edit.
- A device whose engine Worker crashed on a checkpoint it was checking still reports it to the relay as disputed once the new Worker is back online. Before, the relay never heard from that device about that checkpoint.
- A second request for the same file inside one second is signed for the next second, and a refused request is signed once more a second later, so the relay's replay guard no longer refuses a checkpoint download that a restarted engine Worker repeats. The device never waits on its clock for this: an earlier build did, and stalled on a clock that does not move.
- Mounting a 2,500-note folder on a phone grows the engine Worker's JS heap by 1.9 MiB instead of 4.4 MiB. A note nobody has opened keeps no id object of its own, the file list keeps the id text the folder tree already holds, and a note's confirmed version is a short list instead of a map. Updates for unopened notes go to storage 16 at a time instead of one at a time, so they leave memory soon after the mount. KILL-05 now runs its Worker as one bundled script, the way the plugin ships it: Node's TypeScript loader had sat in the first heap reading in some runs and been freed during the mount, hiding up to 3.6 MiB of growth under the 4 MiB bound.
- An honest checkpoint is no longer disputed and rolled back because its author still held a batch of edits it had not applied. The author counted those edits in the checkpoint's position but left them out of its state digest, so every other writer saw a mismatch. The author now applies its batch first and takes the digest at exactly that position.
- A writer checking a checkpoint rebuilds its state at the checkpoint's position correctly when its own acknowledged edits were counted ahead of other writers' buffered ones. It also no longer disputes a checkpoint it could not download because of a relay or network error: it sends nothing, as it does when it cannot rebuild that position after a restart.
- The saved position and state survive a restart at the same point. Before, the state saved could include edits after the saved position, and the next checkpoint check disputed an honest checkpoint.
- A device joining from a checkpoint pauses when a note in the checkpoint fails to import, instead of going live without it.
- A queued edit dropped when its note opens also leaves the device's count of confirmed edits, so the device agrees with writers that had the note open.
- A queued edit whose bytes are damaged is quarantined when its note opens, as an open note quarantines it, and a damaged checkpoint snapshot pauses the share instead of opening the note empty. A queued edit dropped while a checkpoint is being written leaves the checkpoint's state digest too, and dropping the first edit a writer had on a note no longer brings its count back when a checkpoint is checked.
- A note that is not open on a device no longer counts an incoming edit as confirmed before checking it. A damaged edit is now refused by every device when it arrives, and a device checks the queued edits of its unopened notes before it checks or writes a checkpoint, so it no longer disputes an honest checkpoint over an edit the writer with the note open never counted. A checkpoint check also waits for edits still being imported, and a device that cannot rebuild its count of confirmed edits exactly leaves checkpoints to the other writers.
- Every read of incoming bytes runs under the decode watchdog: a note's queued edits when it opens, an incoming proposal's preview and acceptance, and an agent check on a note that was not loaded. A decoder crash in them restarts the engine Worker instead of being read as bad bytes. A stamp notice from the relay over 1,024 bytes is refused, as a stamp upload is.
- CI's relay tests keep their data on tmpfs. Their latency checks timed the runner's disk, where syncing one small commit took up to 2 seconds, and failed about one run in four; on tmpfs ten full runs in a row pass with every commit under 20 ms. Durability keeps its own tests.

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
