# Multiplayer for Obsidian: the plugin

Live co-editing for Obsidian notes and folders, end-to-end encrypted. This package is the Obsidian plugin; the project overview is in the [root README](../../README.md).

![One note shared live: Obsidian on the left, the same note in a browser on the right. Sam types a new checklist item and the SR cursor moves in both.](https://raw.githubusercontent.com/abhaymettu/obsidian-multiplayer/main/docs/assets/hero.gif)

## Install

1. In Obsidian, open Settings, Community plugins, **Browse**.
2. Search for **Multiplayer** and select **Install**.
3. Select **Enable**.

Or open the listing at [community.obsidian.md/plugins/multiplayer](https://community.obsidian.md/plugins/multiplayer). Version 0.2.5 runs on Obsidian 1.11.4 or newer, on desktop and mobile.

## Use

1. Right-click a note or folder and choose **Share live...**
2. Pick **Can view** or **Can edit**, then **Copy link**.
3. People with the plugin run **Join shared note** and paste the link. Anyone else opens it in a browser.

A link expires after 24 hours unless claimed; a claimed Edit link renews while the owner's device is online.

## Presence

Every collaborator has a colour from the Okabe-Ito palette, a shape (circle, square, triangle, diamond, pentagon, hexagon, star, cross) and their initials, or `[AI: name]` for agents. Colour is never the only cue.

## Network use and privacy

- **Relay.** The plugin connects only to the relay set under Settings, Relay, and only while you have a share. The default is `https://mp-relay.abhaymettu.com`, a public demo relay. Run your own with [relay/SELF-HOST.md](../../relay/SELF-HOST.md).
- **What leaves the device.** Encrypted ops, presence and capability proofs. The relay sees ciphertext, room ids and timing; note text, file names and keys stay on members' devices. Keys travel in the link's `#v1.` fragment, which browsers never send to a server.
- **Web guest.** Share links point at `mp-share.abhaymettu.com`, which loads only when someone opens a link.
- **Accounts and telemetry.** The plugin needs no account or payment and sends no telemetry.
- **Local storage.** `data.json` holds only the relay URL, your display name, your initials, `{room_id_b64u, root_path}` for each share and, once the Sync notice has shown, `syncNoticeShown: true`. Device keys and links live in Obsidian's secret storage; sync state lives in IndexedDB `obmp-<vault id>`.

## Build

```sh
pnpm --filter @obsidian-mp/plugin build
```

The build writes `main.js` and `styles.css` to this folder. Copy them with `manifest.json` into `<vault>/.obsidian/plugins/multiplayer/` and reload Obsidian.
