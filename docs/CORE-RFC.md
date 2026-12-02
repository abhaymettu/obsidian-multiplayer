# RFC: eight core surfaces for collaborative plugins

To: Shida Li (Licat) and the Obsidian core team
From: Abhay Mettu, author of Multiplayer (`abhaymettu/obsidian-multiplayer`)
Date: 2026-12-01. Draft, not sent.

Multiplayer co-edits a note or folder through a CRDT and treats the disk as one more peer. Each ask below names a private surface the plugin reads or patches today, the test that pins the behaviour, and the plugin code that goes away once the surface is public.

Read against: desktop `obsidian.asar` 1.15.1 (sha256 `42bf7f34782752f1`), `obsidian.d.ts` 1.14.4, `obsidian-headless` 0.0.14. Offsets are bytes into `app.js` inside the asar. Plugin lines are at the 0.2 tree. A citation checker asserts every offset and line cited here.

## The asks

| # | Proposed surface | What exists today | Test | Plugin code deleted |
|---|---|---|---|---|
| A1 | `DataWriteOptions.origin?: string`, echoed as a second argument on `vault.on('modify')` | `DataWriteOptions` (d.ts:3368) carries `ctime` and `mtime` only. `on('modify')` (d.ts:10439) passes the file and nothing else. | `bound-autosave-echo`, `own-writes-bounded`, `kill-01-dual-writer` | 70 lines in `core/src/disk/peer.ts`: stamps 202-226, known-version match 373-389, base selection 429-456 |
| A2 | `workspace.on('editor-will-save', (file, view) => void)` fired before every write a view makes of its buffer: autosave, pane close, reload | `TextFileView.setViewData` (d.ts:9910) is inbound only. `on('quit')` (d.ts:11124) covers app exit, not pane close or reload. | `bound-autosave-echo`, `bind-frontmatter` | flush-on-destroy at `plugin/src/shared/binding.ts:451`; the `editorOwns` filter at `plugin/src/ports.ts:151` |
| A3 | `Editor.setHistoryProvider({ undo(), redo() } \| null)` | `Editor.undo` and `redo` (d.ts:3846, 3852) are abstract with no hook. | `kill-12-ux-torture` | 13 lines, `plugin/src/main.ts:71-83`, the plugin's only use of `monkey-around` |
| A4 | `app.sync.covers(path, isFolder): boolean`, `on('status-change')`, and `requestExclude(folder)` behind a user prompt | Private: `filter.allowSyncFile` at 3,181,764, `setIgnoreFolders` at 3,205,525, `getStatus` at 3,208,478. Nothing in the d.ts. | `kill-sync-dual-detect`, `base-tie-dual` | 42 lines: the private probe in `plugin/src/sync-detect.ts` (15) and `controller.ts:226-240`, polled every 30 s, and the notice at `controller.ts:213-224`, replaced by one `requestExclude` call. |
| A5 | `workspace.on('suspend' \| 'resume', (tasks: Tasks) => void)` | `Platform.isMobile` (d.ts:7051) is the only mobile signal. `quit` already passes `Tasks`. | `kill-12-sync-lifecycle`, `kill-lifecycle-suspend` | the `visibilitychange` and `pagehide` handlers, `plugin/src/lifecycle.ts:14-29` |
| A6 | `canvas.on('change', ops)` and `canvas.applyOps(ops, { origin })`; the same pair for a base's config | `BasesView.onDataUpdated()` (d.ts:2098) says that data changed, not what. No `CanvasView` in the d.ts. | `kill-04-structured` (file layer only) | none; it makes the whole-file `.canvas` and `.base` shares (`plugin/src/share-menu.ts:6`) live |
| A7 | `manifest.assets: string[]`, fetched with the release and read through `plugin.loadAsset(name)` | Install fetches three fixed names (1,280,371). Sync's `isPluginFile` (3,183,051) allows the same three and `data.json`. | `stat main.js`: 6,228,907 bytes at release 0.1.2, 2,196,806 at 0.2 | 66 lines: `plugin/esbuild.config.mjs:18-40`, `scripts-payload.mjs` (16) and `payload-codec.ts` (27) |
| A8 | Sync's `_sync()` merges `.md`, `.canvas` and `.base` by structure | `sw(T,I,L)` at 3,216,821 for `.md`; `"Rejected server change"` at 3,217,595 for the rest | `kill-04-structured`, `kill-01-dual-writer` | none. Sync gains merged `.canvas` and `.base` conflicts in place of rejected ones. |

## Why each one

**A1, write origin.** A plugin that writes a file cannot tell its own write from Obsidian's autosave, from Sync, or from vim. Multiplayer answers by hashing every version it has projected, publishing those hashes to peers, and matching disk bytes against them. An origin tag on the event replaces the match with one comparison. Sync writing with `origin: "sync"` would let every plugin stop guessing.

**A2, view saves.** A bound editor may hold remote text that is not yet painted. If the view saves in that window, the file loses the text and the save reads as a local delete. The plugin flushes in `destroy()` and hopes that runs first. An event before the write removes the race.

**A3, undo.** Undo in a shared note must revert only the local user's edits. The plugin patches `Editor.prototype` once and routes bound editors to the CRDT's undo manager. A provider slot per editor does the same with no prototype patch.

**A4, Sync coverage.** Two sync channels on one folder produce stale writes. Release 0.1.2 detected a second channel by dropping a canary file per device, which Sync never carried: `allowSyncFile` never syncs dot-files. 0.2 reads Sync's settings instead (`enabled`, `instance.vaultId`, `ignoreFolders`) through a cast, and polls them every 30 s because no event says they changed. Desktop names the conflict setting `conflictAction` (3,191,667) and headless names it `conflictStrategy` (`cli.js` 173,860), so a private read breaks across builds.

**A5, lifecycle.** `visibilitychange` fires when a phone backgrounds the app and also when a desktop window is minimized. The plugin tells them apart only by `Platform.isMobile`: on a phone it flushes and drains for at most 1,500 ms, a guess at how long the OS allows. A `suspend` event with `Tasks` says how long the plugin has and means what it says.

**A6, structure ops.** Canvas and Bases can be merged per card and per key at the file layer, and the plugin does that. Live editing needs the view's own change stream and a way to apply remote ops without a full reload. Nothing public exposes either, and the plugin does not patch private views.

**A7, binary assets.** The CRDT engine is WASM. With three fixed file names it has to ship inside `main.js`: 0.2 deflates it and stores the result as base64, then inflates it when the first engine Worker starts. A named asset would load as plain bytes.

## A8: structured merge inside Sync

**Today.** `_sync()` (3,211,092) reaches a conflict with three texts in memory: `T`, the last synced server version; `I`, the local file; `L`, the incoming server version.

- For `.md` (gate at 3,215,335) it runs `sw(T,I,L)` (2,323,716): a `diff-match-patch` diff of `T` to `I`, applied as a fuzzy patch to `L`. It returns `patch_apply(...)[0]` and drops the per-hunk success flags, so a hunk that fails to place is lost without a log line, and a hunk can land on a near match instead of its own text.
- Every other extension falls to `"Rejected server change"` (3,217,595). For `.canvas` and `.base` one side's edit is replaced whole.
- Headless carries the same branch (`cli.js` 181,647 and 182,870) and skips the File Recovery backup that desktop takes at 3,216,796.

**Proposed.** Keep the branch and swap the merge function.

```ts
const kind = mergeKind(k);                 // "md" | "canvas" | "base" | null
if (kind && y.hash !== x.synchash) {
  // read I, pull T and L: unchanged
  if (this.conflictAction === "conflict") return conflictCopy(k, I, L);   // unchanged, 3,215,961
  if (!T) return noBaseRule(k, I, L);      // unchanged, 3,216,382
  storeBackup(k, I);                       // desktop has it at 3,216,796; headless needs one
  const A = merge(kind, T, I, L);          // replaces sw(T,I,L); null when edits overlap
  if (A === null) return conflictCopy(k, I, L);   // also on malformed JSON or YAML
  await vault.modify(M, A);
}
```

`merge` is deterministic and exact. It either places every edit or returns `null`.

| Piece | Source in `@obsidian-mp/core` | New lines in Sync |
|---|---|---|
| Markdown body: two diffs against `T`, combined when ranges do not touch | `merge3`, `disk/merge3.ts:35`, over `diffAlgo1`, `disk/algo1.ts:96`; both files imported whole | 40 |
| Frontmatter: merged per key, not per character | `parseFm`, `doc/fm.ts:53`, copied; the per-key merge is new | 60 |
| Canvas: three-way by node id and edge id, per field | rules from `doc/structured.ts`, rewritten over plain JSON | 70 |
| Base: three-way per key; views matched by name and type | same file | 50 |
| Dispatch, backup, conflict-copy fallback | existing Sync code, moved | 50 |
| **Total** | | **270** |

The 270 lines are new code in Sync, an estimate and not a measured port. They sit on 191 lines imported unchanged, `merge3.ts` (40) and `algo1.ts` (151), which have no runtime imports outside each other. `parseFm` is copied out of `fm.ts`, since that file also imports the CRDT; it needs the `yaml` package. The canvas and base rows assume plain three-way merges over parsed JSON, with no WASM in Sync; `structured.ts` (306 lines) is written against the CRDT and is the rule source, not the import. The CRDT route (load `T`, fork, ingest `I` and `L`, merge, project, using `ingestStructured` and `projectStructured` at `structured.ts:294, 292`) is about 60 lines of glue and brings the Loro binary with it.

**Two defects, fixed in 0.2.** At 0.1.2, `merge3` could place an edit on the wrong line when the other side swapped two lines, and the `.base` writer dropped YAML comments. 0.2 keeps whole lines together in the disk diff (`kill-section-move`) and writes a `.base` back in its last on-disk layout, comments and key order kept (`kill-structured-base-canvas`).

**Unchanged.** The conflict-copy setting and the no-base case (`if(!T)`, the 3-minute rule) keep their current behaviour and now apply to `.canvas` and `.base` too. The conflict-copy path already builds its file name from the original extension.

## Order

A1 removes the most code. A4 removes the private read of Sync. A8 is the largest change and the only one inside Sync. A6 is the only ask that adds a feature instead of removing a workaround.
