# Community directory submission

Obsidian no longer takes plugin submissions as pull requests to `obsidianmd/obsidian-releases`. Plugins are submitted through the Community directory at [community.obsidian.md](https://community.obsidian.md), which reads `manifest.json` at the head of the default branch and reviews it automatically ([Submit your plugin](https://docs.obsidian.md/Plugins/Releasing/Submit+your+plugin), checked 2026-11-30).

## Plugin id

The directory rejects any `id` that contains `obsidian` ([Manifest reference](https://docs.obsidian.md/Reference/Manifest): lowercase letters and hyphens only, no `obsidian`, cannot end in `plugin`). The id is `multiplayer`, unused among the 11,017 published plugins (checked 2026-11-30), and `release.mjs` fails on an id that breaks the rule.

The id is also the folder name under `.obsidian/plugins/`. The installers read it from the downloaded `manifest.json`. A pre-release BRAT install under the old id `obsidian-multiplayer` sits in a second folder; remove `.obsidian/plugins/obsidian-multiplayer/`.

## Release

1. `pnpm install && pnpm --filter obsidian-multiplayer release`. Every line prints `ok`; the files land in `dist/plugin-release/`.
2. Create a GitHub release whose tag is the bare manifest version, `0.1.0` (no `v`).
3. Attach `main.js`, `manifest.json` and `styles.css` as separate assets, and nothing else: Obsidian downloads only these three. `.github/workflows/release.yml` does this on a tag push and attests `main.js` and `styles.css`.
4. Check that `versions.json` at the repo root maps `0.1.0` to `1.11.4`.

## Submit

1. Sign in at [community.obsidian.md](https://community.obsidian.md) with an Obsidian account and link the GitHub account that owns the repo.
2. **Plugins**, **New plugin**.
3. **GitHub repository URL**: `https://github.com/abhaymettu/obsidian-multiplayer`. **Owner**: yourself.
4. Agree to the developer policies and the support commitment, then **Submit**.
5. Fix anything the automated review flags with a new release at a higher version.

## Self-check against the published rules

| Rule | State |
|---|---|
| `README.md`, `LICENSE`, `manifest.json` at the repo root | Present (MIT) |
| Name has no "Obsidian" | `Multiplayer` |
| Id has no `obsidian` | `multiplayer`; `release.mjs` checks the rule |
| Description under 250 characters, ends with a period, no emoji | 121 characters |
| `minAppVersion` set | `1.11.4` |
| Node or Electron APIs need `isDesktopOnly: true` | **Review risk.** `fs` and `os` (agent key file) and `electron` (open an external link) load through `window.require` only on desktop, so mobile works. The rule text is strict; expect a reviewer question, and answer with the guard in `packages/plugin/src/ui/agents-ui.ts` |
| Command ids do not repeat the plugin id | `share-live`, `join`, `pause-all-agents` |
| No `fundingUrl` unless donations are taken | Absent |
| No client-side telemetry | None |
| Network use disclosed in the README | **Network use** section |
| No sample plugin code left | None |

## Directory listing text

Short description (the manifest's):

> Live co-editing of a note or folder, end-to-end encrypted. Uses the network to reach a relay server. No account required.

## Legacy entry

For reference only, the shape the old `community-plugins.json` PR used:

```json
{
  "id": "multiplayer",
  "name": "Multiplayer",
  "author": "Abhay Mettu",
  "description": "Live co-editing of a note or folder, end-to-end encrypted. Uses the network to reach a relay server. No account required.",
  "repo": "abhaymettu/obsidian-multiplayer"
}
```
