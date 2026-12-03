# BUILD-4 design: 0.2.4, universal mobile, agent split, presence lifetime

Scope: `packages/plugin`, `packages/core`, `packages/web-guest`, `scripts/agent-suite.sh`, CI, and the companion repository `abhaymettu/obmp-agent`. BUILD-1 to BUILD-3 stay in force; this file states what 0.2.4 changes and the invariants each change keeps. Each claim names the test that holds it.

## 1. Agent split

The agent CLI (`packages/agent-peer`, `packages/obmp-agent`) moves to `abhaymettu/obmp-agent`. This repository keeps core, plugin, Web Guest and relay.

- Boundary. `obmp-agent` carries this repository as the git submodule `upstream/`, pinned to a public commit. Agent source reaches core only through one module, `src/core.ts`; a guard test in `obmp-agent` fails on any other import of `upstream/` from `src/`. Tests may import the upstream core kill-suite harness directly. `@obsidian-mp/core` is a `file:upstream/packages/core` dev dependency, because the harness imports it by name.
- Why a submodule and not a published core package: core has no npm release and its wire, crypto and engine contract move together with the plugin. A pinned commit names one exact contract; bumping it is one reviewed commit in `obmp-agent`. Publishing core to npm is a separate decision for Abhay.
- Install: `npm install -g github:abhaymettu/obmp-agent`. The bundle `dist/obmp-agent.mjs` is committed; the agent CI fails when it is not the fresh bundle of `src/`. The script is named `bundle`, not `build`: npm runs a nested install for a git dependency whose scripts include build, prepare or prepack, and under `-g` that nested install leaks the global flag and leaves a dead bin link.
- Node floor `^24.22.0 || >=26.11.1`: Linux Node before those versions loses recursive `fs.watch` events for a file that a rename replaced, which breaks the agent's steer-file authorship.
- C-SPLIT-1: no file under `packages/` imports agent code, and the root workspace lists no agent package. Check: `pnpm -r typecheck` and `pnpm lint` (the agent paths are gone from both).
- C-SPLIT-2: the agent's full suite runs against this repository's current core on every push: `scripts/agent-suite.sh` clones `obmp-agent` at the pinned `OBMP_AGENT_REV`, replaces `upstream/` with `git archive HEAD` of this checkout, runs `npm ci`, typecheck, the agent tests (with the Rust relay binary), then `docs/smoke-test.mjs` against the checkout. CI job `agent`. No kill-suite assertion was removed or loosened in the move; the agent kill tests run in `obmp-agent`.

## 2. Universal mobile

`manifest.json` and `packages/plugin/manifest.json` say `isDesktopOnly: false`, version 0.2.4.

- C-MOB-1: plugin, core and Web Guest source import no Node built-in and no Electron module. Check: `pnpm lint` with `eslint-plugin-obsidianmd` 0.6.0 `no-nodejs-modules` active (it is active because the manifest is universal), `--max-warnings 0`, exit 0; the directory scanner's 0.4.2 rules (`scan042`) report no `prefer-create-el` and no Node module warning.
- C-MOB-2: no regex lookbehind in shipped source (iOS Safari before 16.4 rejects the whole bundle on one). Check: `rg "\(\?<[=!]"` over the three source trees finds nothing (6292fff).
- C-MOB-3: randomness and hashing use Web Crypto (`crypto.getRandomValues`, `crypto.subtle`); there is no `Buffer` or `process` use in shipped source. Check: same static audit.
- C-MOB-4: on mobile the engine keeps at most `HYDRATION_CAP.mobile = 3` hot docs and recycles its Worker above 24 MiB of Loro memory (`RECYCLE_BYTES.mobile`); `platform` comes from `Platform.isMobile`. Unchanged from 0.2.3; existing tests `wasm-hydrate` and the core hydration tests.
- Engine Worker: the plugin starts core in a Blob-URL Worker. WKWebView (iOS) and Android WebView run same-origin `blob:` Workers, so there is no in-thread fallback: one would put Loro and its WASM on the UI thread, which BUILD-3 3b rules out. Not covered: a Worker that fails to construct leaves the engine waiting with a console error, not a visible alert (follow-on).
- C-MOB-5: the Web Guest on a phone (390 x 844, touch, device scale 3, WebKit and Chromium): gate targets at least 44 px, no horizontal overflow, name input and editor at 16 px (no iOS focus zoom), join, type, converge both ways, the host caret renders, the people popover opens, and a closed tab leaves the host's list within 2 s. Test: `tests/kill-suite/e2e/mobile-guest.spec.ts` MOB-01, MOB-02 (view link, top-bar button at least 44 px).
- `crelt` builds the Web Guest's stand-in `createEl`, `createDiv`, `createSpan` (no `document.createElement`, which the 0.4.2 scanner flags); it is the element builder CodeMirror already ships in the guest bundle.

## 3. Open in Obsidian (Web Guest)

- The button opens `obsidian://multiplayer?open=<encodeURIComponent(link)>`, the plugin's own protocol handler. It is page chrome, never note text: the body link shield still refuses `obsidian://` inside a note.
- C-OPEN-1: a single-use edit link (role 3, zero link seed) claims nothing at load. The page shows "This link opens once.", Open in Obsidian and Continue in browser; the relay box is claimed only after Continue. So the app receives an unspent link. Test: `open-in-obsidian.spec.ts` OPEN-01 (the gate shows before any claim, the href is the exact handler URL, the box stays unspent), OPEN-02 (Continue in browser claims once and opens the editor; no app button after the claim), OPEN-03 (a view link opens at once with the button in the top bar). Chromium and WebKit.

## 4. Presence lifetime (SPEC 5.9)

A presence entry is advisory and short-lived; 0.2.4 gives it a lifetime and a leave. Constants: ttl 30 s sent, received ttl capped at 60 s, editor heartbeat 10 s, re-resolve coalesced to 100 ms.

- C-PRES-1: a frame with `ttl_ms` 0 removes the sender's entry at once. PRES-01.
- C-PRES-2: an entry whose frames stop goes at its ttl with no other presence traffic: one timer fires at the earliest expiry (no polling, no timer when nobody is listed). PRES-02, PRES-02b (socket gone, no leave frame).
- C-PRES-3: a bound editor re-sends its last caret every 10 s while its room is live, so an idle reader outlives the ttl in rooms of any size. PRES-03, PRES-09 (three peers, one idle for 2 min while another moves every second).
- C-PRES-4: leave is one frame with ttl 0 on the all-0xff doc id, sent at once past the rate bucket. A 0.2.3 receiver finds no doc under that id, so no path and no offset, and draws no caret (the zero id would not do: a share holds a doc under it, and 0.2.3 resolves the zero position there to the top of the note). It is sent when the last pane on the presence doc unbinds, on engine suspend, on dispose, and from the Web Guest on `visibilitychange` hidden, `pagehide` and `beforeunload` (`Engine.leave()`, synchronous, socket kept so a hidden tab keeps syncing). Leave stops the heartbeat; `resume()` sends the caret again at once. PRES-04, PRES-05, presence-leave; guest tab close in MOB-01.
- C-PRES-5: dispose leaves no presence timer. PRES-06.
- C-PRES-6: a device whose own room is offline, suspended or detached lists nobody (a suspend reports offline itself: the socket's later close no longer owns the room); a revoked cap's entry goes at the revoke, at the revoker and at every other member, and so do the entries of caps whose chain holds the revoked cert (a sponsor's agents, ADR-08); frames from such caps are ignored. PRES-07, PRES-08, PRES-13, PRES-14.
- C-PRES-7: a held caret is stored as its op ids and re-resolved when its doc changes (local or remote), so it follows edits around it. PRES-10.
- C-PRES-8: flags bit 2 (`no_caret`) marks a view that never had focus; the receiver lists the peer with no caret offsets, and the binding draws nothing for it. The binding sends it until the editor first has focus, never after. 0.2.3 decoders mask the bit off (`flags & 3`) and keep the old behaviour. PRES-11, plugin `presence-nocaret.test.ts`.
- Agents are not heartbeated. An agent's caret marks where it last acted, not an open note; a long-lived agent process (mount, MCP) would otherwise hold a stale caret for hours. It goes 30 s after the agent's last presence.
- A room send of presence clears any held (rate-limited) older frame, so a held caret can never follow a newer frame or a leave; the held frame and its timer go with the room timers when the socket closes.
- Not in 0.2.4: a relay `PEER_GONE` frame for faster crash cleanup (needs a Rust relay change).

## 5. Size and review ceilings

Unchanged: `scripts/pkt3-gate.sh` (`main.js` under 2,200,000 B, zero global patches, plugin LOC under 3,500), `scripts/check-readme.mjs` exit 0.

- 0.2.3 left 60 B of headroom; the 0.2.4 presence code put `main.js` 984 B over. The ceiling stays. The production build now packs the Worker bundle and the Loro WASM with zopfli (`@gfx/zopfli` 1.0.15, build-time only, exact pin) instead of zlib level 9: the same raw-deflate stream, so the runtime inflater (native `DecompressionStream`, fflate fallback) is unchanged, and `main.js` drops to about 2,103,000 B. A packed part is used only if it inflates back to exactly its input, so neither the compressor nor its cache (keyed by the input's SHA-256 under `node_modules/.cache`) can change content. Development builds keep zlib.
- C-SIZE-1: the production pack inflates byte-identically through the native and the fallback inflater and is smaller than the zlib pack. Test: `packages/plugin/test/wasm-hydrate.test.ts` (zopfli payload case).
