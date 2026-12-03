# @obsidian-mp/kill-suite-e2e

Playwright acceptance suite owned by BUILD-3 (SPEC 2, 12): the KILL-11 guest half, the KILL-12 UI half, KILL-06/07/08 UI halves, the live two-peer demo, and the light/dark screenshots.

| Script | Runs | Needs |
|---|---|---|
| `pnpm --filter @obsidian-mp/kill-suite-e2e test` | specs tagged `@guest` (Chromium) and `@webkit` (WebKit) | built guest (`pnpm --filter @obsidian-mp/web-guest build`), relay binary |
| `pnpm --filter @obsidian-mp/kill-suite-e2e test:obsidian` | specs tagged `@obsidian` | built plugin (`pnpm --filter @obsidian-mp/plugin build`), Obsidian desktop, relay binary |
| `OBMP_LIVE=1 pnpm exec playwright test live-prod.spec` | `live-prod.spec.ts` against production (mp-relay + mp-share): View-only and single-use Editor links in Chromium and WebKit, agent proposals, Obsidian with a published plugin (`OBMP_PLUGIN_DIR=<release assets>`) | network; throwaway rooms only. `scripts/check-live-deploy.sh` checks the deploy itself |

Each run writes `artifacts/` (git-ignored): `results.json`, `screens/*.png` (light and dark, 1x and 2x), and the throwaway vaults under `artifacts/vaults/` (set `OBMP_VAULT_ROOT` to put them elsewhere).

## Obsidian

- Pinned version: **Obsidian 1.15.1** desktop, `Obsidian-1.15.1.AppImage` (x86_64) from `obsidianmd/obsidian-releases`, extracted with `--appimage-extract` to `~/.local/share/obmp/obsidian/squashfs-root/` (override with `OBMP_OBSIDIAN_BIN`).
- The 1.15.1 binary ships with Electron's node-inspector fuse off, so Playwright's `_electron.launch` cannot attach. `fixtures/obsidian.ts` starts the real binary with `--remote-debugging-port=0` and drives its renderer with `chromium.connectOverCDP` (the same Chromium page; screenshots and `page.evaluate` work as in Electron mode). Without `$DISPLAY` (hearth) it adds `--ozone-platform=headless`.
- Each test gets a fresh vault and user-data dir. The fixture copies the plugin in after the vault has opened and enables it through `app.plugins`, so Obsidian never shows its trust prompt (after that prompt, a headless window opens no further modals).

## Relay

`fixtures/relay.ts` starts the local `obre1-relay` binary (`relay/target/release`, or `OBRE1_RELAY_BIN`) on a free port with a temp data dir. Set `OBRE1_RELAY_URL=wss://mp-relay.abhaymettu.com` to run the same specs against the deployed relay. The guest page is served by `fixtures/guest-server.ts` with the SPEC 9 headers (CSP `connect-src` points at the relay in use), or set `OBMP_GUEST_URL` to use Caddy.

## WebKit on hosts without sudo

`node scripts/webkit-deps.mjs` fetches the shared libraries Playwright's WebKit needs with `apt-get download` into `~/.cache/ms-playwright/obmp-webkit-deps` (no root), and `scripts/webkit-run.sh` launches the headless WPE MiniBrowser with them. `playwright.config.ts` uses it automatically when that directory exists.
