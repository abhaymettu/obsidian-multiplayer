# PKT-1 design: core diff, judge cost, delete quarantine, Sync detection, file system traps

Scope: `packages/core` (disk peer, engine, doc layer, worker), the plugin's `controller.ts`, `ports.ts`,
`sync-detect.ts`, `volume-probe.ts`. Source of the requirements: Phase 2 synthesis rows P0-1, P0-2, P0-4, P0-5,
P0-8 and CARBON-SYSTEMS-CRITIQUE rows 4, 8, 13, 14, 15, 17. Every item has a kill test that fails on `067cba8`.

## P0-1 Line-safe disk diff (`disk/algo1.ts`, `disk/merge3.ts`)

1. `diffAlgo1(a, b)` trims the common prefix and suffix only to line boundaries (`\n`), before anchors run.
2. A whole-line edit slides only to whole-line positions; a two-sided hunk that holds a moved line is diffed in
   lines first; touching edits always join.
3. `ALGO` is 2 and is hashed into the ingest peer id, so two builds never write different ops under one derived
   peer. `engine.verifyDerived` reads the algo from the change meta.
4. `merge3`: a second pass with absorb 0; two whole-line inserts at one line start both land (theirs first).
5. Invariant: an edit made on line L never lands on another line after a concurrent swap of L with its neighbour
   (0 teleports over 3,000 random section moves). Test: `tests/kill-suite/core/kill-section-move.test.ts`.

## P0-2 Judge cost (`doc/inspect.ts`, `doc/scratch.ts`, `engine.ts`, `worker/host.ts`)

1. A persistent verified shadow `LoroDoc` per hot doc (`Shadows`, LRU 8) takes each live entry: 0 forks per entry.
   The shadow is rebuilt only when the accepted doc moves without it (snapshot import, rebuild, eviction: the
   `Docs.onDrop` hook).
2. The worker's editor proxy keeps a `TextLog` of deltas and their inverses instead of a full string per version:
   `textAt` composes O(|delta|).
3. `pnpm bench:judge`: shadow p99 < 0.5 ms at 500, 5,000 and 50,000 ops of history, 1 shadow build per doc.

## P0-4 Delete quarantine (`disk/peer.ts`, engine, ports, worker, plugin controller)

1. A live or cold-start wipe past max(5 files, 10%) of the share is held on this device (`heldDel`), never sent,
   never written back over; `MASS_DELETE_HELD` alert; `shareDeletes()` trashes every held path still missing on
   disk; `undoDeletes()` writes every held file back byte for byte from the CRDT.
2. `DETACHED` is reserved for a missing share root.
3. A held path that reappears with the same hash is a move, not a delete.
4. Test: `tests/kill-suite/core/kill-08-delete-quarantine.test.ts` (20-file folder, undo byte-identical, 0 detach).

## P0-5 Sync dual detection (`disk/peer.ts`, engine, plugin `sync-detect.ts`, `controller.ts`)

1. No canary file is written (Obsidian Sync skips dot-files); legacy `.obmp-canary-*.md` files are removed.
2. `syncCovers()` reads Sync's own settings; the engine's `setDual` applies it before the scan and live.
3. Test: `tests/kill-suite/core/kill-sync-dual-detect.test.ts`.

## P0-8 File system traps

1. Daily note race: a new file's doc id is `H128("obmp-create-v1" | room | u32 len | NFC path | u32 gen)`, gen the
   first id no index node holds. Same-name live folders project as one folder; a file node repeating an earlier
   doc id is a twin (not projected) and a writer folds it to the trash.
2. NFC identity: on a volume that treats NFC and NFD as one name (`DiskPort.normInsensitive`, default
   `caseInsensitive`) every disk path below the share root is NFC; byte-exact volumes keep their bytes.
3. Case fold: the plugin probes the vault volume at start (`volume-probe.ts`; Android counted); a case-only rename
   on a case-insensitive volume hops through `.obmp-case-<hex>-<name>`.
4. Editor safe-write: vim and JetBrains backup renames are an edit of the same doc; artifact names (`*~`, `*.swp`,
   `.#*`, `4913`, `*___jb_*___`, `*.sync-conflict-*`, `(Conflicted copy`, `.*.icloud`, `.DS_Store`) are never shared.
5. iCloud eviction: a stub (`.Name.md.icloud`, or 0 bytes over a non-empty shadow) sends no delete or truncation and
   receives no writes until its bytes return. `.excalidraw.md` syncs as a whole file.
6. `.base`: the last disk text is kept as a last-writer-wins template; projection patches the merged model into it
   with the yaml Document API, keeping comments, key order and quoting; when the patched text does not parse back
   to the model, plain `YAML.stringify`. Canvas node `(x, y)` and `(width, height)` are one LWW value each.
7. Tree view: an event-fed JS mirror of the index tree (`doc/tree-mirror.ts`) replaces `LoroTree.toJSON()` per index
   change. Invariant: after any sequence of commits and imports the mirror equals `toJSON()` (id, meta, sibling
   order), and the view built from it equals a view rebuilt from scratch. Plain creates (no live sibling name
   collision, parent projected and not merged, new doc id) patch the view in place; anything else walks the mirror.
   `pnpm bench:scale` at 10,000 notes: creates and meta changes stay below a quarter of the full rebuild's p50.
8. Tests: `kill-daily-note-create-race`, `kill-unicode-nfc-nfd`, `kill-casefold-android`, `kill-editor-safe-write`,
   `kill-icloud-eviction`, `kill-structured-base-canvas`, `kill-tree-view-incremental` (all in
   `tests/kill-suite/core/`), and `packages/core/test/tree-mirror.test.ts`.

## Relied-on runs

`pnpm -r test` (core and plugin units, the kill suite), `pnpm bench:judge`, `pnpm bench:scale`.
