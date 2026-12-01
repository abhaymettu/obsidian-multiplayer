# @obsidian-mp/web-guest

Zero-install guest for Obsidian Multiplayer share links (SPEC 9). A static Vite build served at `https://mp-share.abhaymettu.com/r/*`.

- `/boot.js` runs first: it takes the `#v1.` fragment into closure scope and calls `history.replaceState` before any other script, request or render. Nothing is written to localStorage, sessionStorage, cookies or IndexedDB.
- READ links mount the editor with `EditorState.readOnly` and send no ops; WRITE links ask "Your name" on the first edit. `p1.` links show "This link needs a newer app".
- Self-contained: no third-party origins, SRI on every script and stylesheet (`scripts/sri.mjs`), compatible with the SPEC 9 CSP (`script-src 'self' 'wasm-unsafe-eval'`, `style-src 'self' 'unsafe-inline'` for CM6 style-mod).
- The relay URL comes from `<meta name="obmp-relay">` (default `https://mp-relay.abhaymettu.com`); production CSP pins `connect-src` to it.

```sh
pnpm --filter @obsidian-mp/web-guest build   # dist/
```

Publish (BUILD-3): `cd ~/.local/share/obmp && rm -rf guest.new && cp -r <repo>/packages/web-guest/dist/. guest.new/ && mv guest guest.old && mv guest.new guest && rm -rf guest.old`.
