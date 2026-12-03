# 0.2.3: community directory review clean

0 findings under Obsidian's scanner rules, the same behaviour, and a lint gate that keeps it there. Object: the 0.2.2 review on community.obsidian.md (393 source and CSS findings, three release recommendations).

## Gate

1. `pnpm lint` runs ESLint with `eslint-plugin-obsidianmd` 0.6.0 (config copied from the community scanner's, `eslint.config.mjs`) over `packages/{core,plugin,agent-peer,web-guest}/src`, then stylelint (`.stylelintrc.json`: `declaration-no-important`, `plugin/no-unsupported-browser-features` for Chrome 130+, which reproduces the scanner's CSS lines). Both run with `--max-warnings 0`. CI runs it after typecheck.
2. The scanner honours disable comments but forbids disabling `obsidianmd/*`, `no-restricted-globals` and similar. The fixes are in code; the source has no disable comments for these rules.
3. The live scanner runs an older plugin (0.4.x). Checked against 0.4.2 outside the repo. Its 3 remaining findings are in `packages/web-guest/src/obsidian-dom.ts`, the web guest's own implementation of `createEl`, `createDiv` and `createSpan`, which the rule asks to call; 0.6.0 recognises helper implementations.

## Invariants

1. Behaviour is unchanged except where listed under Changes.
2. `main.js` stays under 2,200,000 bytes and plugin source under 3,500 lines (`scripts/pkt3-gate.sh`). The build is reproducible: the 0.2.2 commit rebuilds to the released `main.js` size.
3. Node-only code (`packages/agent-peer`) uses `node:timers` and `node:http`/`node:https`, never `window`. Browser code uses `window` timers and Obsidian's DOM helpers.
4. Code shared with the web guest (`packages/plugin/src/shared`) calls Obsidian's DOM helpers and `activeDocument`; `obsidian-dom.ts` provides the subset (cls, text, type, attr) in the web guest, imported before any shared code runs.
5. Control-character checks are char-code loops (`hasC0OrDel`, `segUnsafe` in `core/src/util/bytes.ts`) or regexes exactly equivalent to the old ones over all code points.
6. `loro-crdt` reads go through `unknown` (`keysOf`, `isLoroMap`), never `any`.
7. Promise rejections are `Error` objects.

## Changes

1. Obsidian's config folder name lives once, in `core/src/doc/app-dirs.json`. Agents never see a vault's renamed `configDir`, so the protected-path contract and default ignores keep the default name.
2. A remote delete goes through `FileManager.trashFile`, so the user's "Deleted files" setting applies. It always used the vault's `.trash` folder before.
3. The link and media shield listens in every window (main window and each popout via `window-open`), not only the main one.
4. Settings declare their three text fields through `getSettingDefinitions` (Obsidian 1.13+ settings search); `display()` builds the same fields for older Obsidian. One normaliser table cleans each write from either UI.
5. The agent's HTTP client uses `node:http`/`node:https`. Doctor's health check no longer follows redirects.
6. The web guest's fetch transport lives in `web-guest/src/http.ts` (the plugin uses `requestUrl`).
7. CSS: buttons clear Obsidian's `--interactive-normal`, `--interactive-hover`, `--input-shadow` and `--input-shadow-hover` instead of using `!important`; computed styles match the old ones under Obsidian 1.15.1's `app.css`. The proposals gutter collapses to zero width when empty, since CodeMirror's `display: flex !important` cannot be overridden without `!important`. Rotate keys and proposal marks now show Obsidian's keyboard focus ring. Deleted diff text keeps its line-through in the text colour.
8. Release: `.github/workflows/release.yml` runs on a bare `x.y.z` tag, builds, checks the tag against `manifest.json`, runs `release.mjs`, attests `main.js` and `styles.css` (`actions/attest-build-provenance`), and publishes `main.js`, `manifest.json` and `styles.css` only. The zip asset is gone. The root `build` script builds the plugin and copies `main.js` and `styles.css` to the repo root for the directory's build check.
9. `loro-crdt` is listed in the plugin's and web guest's dependencies, since both import it.
