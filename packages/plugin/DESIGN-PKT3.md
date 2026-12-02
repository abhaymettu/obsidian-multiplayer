# PKT-3 design: plugin subtraction, store-legal WASM, lifecycle and IME

Phase 3 rows P0-6, P0-7, P0-9, P0-11 (obmp-phase2-debate-20261201, NEON-PHASE2-SYNTHESIS section 3).

## 1. Store-legal WASM (P0-6)

The Obsidian Community Store installs only `manifest.json`, `main.js`, `styles.css` and its review bans runtime network fetches, so Loro's WASM stays inside `main.js`.

- Build (`esbuild.config.mjs`): the worker bundle aliases `loro-crdt` to `loro-crdt/web` (glue only, no embedded WASM). The build reads `loro-crdt/web/loro_wasm_bg.wasm`, compresses it with `zlib.deflateRawSync(level 9)`, and also deflate-raw compresses the worker bundle text. `main.js` carries both as base64 strings in one virtual module (`obmp:engine-payload` exporting `{ worker, wasm }`, each `{ z: string, n: number }`, n = inflated byte length).
- Limit: `stat -c%s packages/plugin/main.js` < 2,200,000.
- Hydration: nothing inflates in `onload`. The first engine spawn (which already happens only when `shares.length > 0`, or on a share or join action) decodes base64 and inflates through `new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer()`. When `DecompressionStream` is absent the inflate falls back to `fflate`'s `inflateSync` (imported as the single function so the bundle carries only the inflater, a few KB). An inflated length that differs from `n` throws.
- Worker: started from a Blob URL of the inflated worker text. The client's first `postMessage` is `{ t: "wasm", bytes }` with `bytes.buffer` in the transfer list. The worker's first message handler calls `initSync({ module: bytes })` from `loro-crdt/web`, records the returned `memory` (section 2), then starts `serveEngine`, which registers its listener inside that handler so every later message reaches it in order. The inflated JS and WASM are dropped by the UI thread after the transfer (the Blob URL is revoked once the Worker has loaded it).
- A Worker respawn (recycle) inflates again from the base64 strings: no cache of the inflated bytes on the UI thread.

## 2. No global prototype patches (P0-11)

- `packages/core/src/worker/wasm-probe.ts` keeps `wasmMemoryBytes()` and gains `setWasmMemory(m: WebAssembly.Memory | null)`. It no longer replaces `WebAssembly.Instance`, `instantiate` or `instantiateStreaming`. The plugin worker sets it from `initSync`'s exports. Node tests that read WASM memory install a test-only probe from `packages/core/test/` (or the kill-suite harness) that calls `setWasmMemory`; tests are outside the gate.
- `shield-obsidian.ts`: no write to `Element.prototype`, `HTMLIFrameElement.prototype`, `window.open`, `app.workspace.handleExternalUrl` or `electron.shell.openExternal`. Shared content is marked by a `.obmp-shared` class on the containers Obsidian renders for files under a share root (Reading view via `registerMarkdownPostProcessor` on `ctx.sourcePath`, Live Preview and Source via the editor extension's `EditorView.editorAttributes` or `contentAttributes`). One capture-phase `click`/`auxclick` listener on `document` (registered through `registerDomEvent`, so it unloads) acts only when the event target is inside `.obmp-shared`: unsafe or external link targets get `preventDefault` + `stopPropagation` and the existing confirm path. Iframes and embeds inside shared output are neutralised by the post-processor (remove or sandbox the element, drop `src`/`srcdoc` that fail the existing allow list) at render time instead of by a setter patch. A `MutationObserver` scoped to each `.obmp-shared` container covers nodes Obsidian inserts after the post-processor ran.
- The worker realm's `BigInt.prototype.toJSON` stays: worker realm only, out of the gate regex, and removing it needs a core change outside this packet.
- Gate: `rg "WebAssembly\.Instance|Element\.prototype|HTMLIFrameElement\.prototype|Object\.defineProperty" packages/core/src packages/plugin/src` = 0.
- Item 9, `packages/core/src/doc/scratch.ts`: it wraps loro-crdt's own class prototypes (not a browser global) so scratch scopes can free handles. Replace with a scoped Proxy only if core's memory tests (`docs-persist-memory`, kill-suite `agent-edit-memory`) and core units stay green; otherwise leave it, and the gate reports this one hit with that reason.

## 3. Plugin subtraction (P0-11)

The plugin stops carrying agent management. Removed from `packages/plugin/src`: `agents.ts`, `ui/agents-ui.ts` (AgentPill, Add agent form, agent rows, RollbackModal, pause-all toast), `shared/csv-watch.ts` (CsvFormulaWatch), the `pause-all-agents` and per-agent `Accept all from` / `Reject all from` commands, agent handoff UI in `share-modal.ts`, and controller methods used only by these. Kept: generic protocol roles (Propose role, proposals gutter and inline review, presence shapes), the `@obsidian-mp/agent-peer` and `obmp-agent` packages untouched. Target: `packages/plugin/src` < 3,500 lines.

## 4. Lifecycle (P0-7)

- New `src/lifecycle.ts`, `installLifecycle(plugin, ctrl, platform)`: on `visibilitychange` hidden and on `pagehide`, desktop (`!Platform.isMobile`) does nothing; minimizing Electron never suspends sync or disk projection. Mobile flushes every binding's batched local edits into the engine, then calls `ctrl.suspend({ drainMs: 1500 })`. Visible on mobile resumes.
- Core: `Room.suspend(o?: { drainMs?: number })`: when the outbox is non-empty and the socket is open, wait for the `drained` hook or `drainMs`, whichever comes first, then close as today. The outbox is already persisted to the store (IDB) on every push, so ops still unacked at close resend on resume. Engine and the Worker RPC pass `drainMs` through. Default (no option) is today's behaviour.

## 5. IME composition (P0-9)

`RemoteBinding` (shared/binding.ts): when `view.composing` is true, remote changes whose range intersects the line(s) of the current main selection head are held; changes elsewhere apply at once (mapped through the held ones so positions stay correct, the binding's existing pending ChangeSet model). Held changes release on `compositionend` (DOM listener on `view.contentDOM`) or after 5,000 ms, whichever comes first. The final document equals the result of applying everything in order.

## 6. Menu and Web Guest

- File menu "Share live..." for `TFile` with extension `md`, `canvas` or `base`, and for `TFolder`.
- Web Guest name change (`web-guest/src/app.ts` join): clear `handle`, `files` and listeners of the old engine before it is disposed, so its late events cannot touch the new engine's state, then connect under the new name and reopen the same path once it is listed.
