# Multiplayer for Obsidian

Live co-editing of one note or one folder, end-to-end encrypted. Right-click a note or folder, choose **Share live...**, copy the link. People with Obsidian join from the link; anyone else opens it in a browser.

## Disclosures

- **Network use.** The plugin connects to a relay server, by default `https://mp-relay.abhaymettu.com` (change it under Settings). The relay sees only encrypted frames, room ids and timing; note text, file names and keys never leave your devices unencrypted. Keys travel in the link's `#fragment`, which browsers never send to a server.
- **No account required.** No payment, no telemetry.
- `data.json` holds only the relay URL, your display name, your initials and `{room_id_b64u, root_path}` for each share. Device keys and links live in Obsidian's secret storage; sync state lives in IndexedDB `obmp-<vault id>`.

## Presence

Every collaborator has a colour from the Okabe-Ito palette, a shape (circle, square, triangle, diamond, pentagon, hexagon, star, cross) and their initials, or `[AI: name]` for agents. Colour is never the only cue.

## Build

```sh
pnpm --filter obsidian-multiplayer build   # main.js + styles.css
```

Install by copying `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/multiplayer/`.
