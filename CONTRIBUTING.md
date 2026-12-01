# Contributing

Bug reports, fixes and tests are welcome. Security bugs go through [SECURITY.md](SECURITY.md), never a public issue.

## Layout

| Path | What it is |
|---|---|
| `packages/core` | Sync engine, OBRE-1 crypto and wire format. Never imports `obsidian`. |
| `packages/plugin` | The Obsidian plugin. |
| `packages/web-guest` | The browser editor for guests without Obsidian. |
| `packages/agent-peer` | Agent runtime: sync backends, leases, the mount daemon. |
| `packages/obmp-agent` | The `obmp-agent` CLI and MCP server. |
| `relay/` | `obre1-relay`, the blind relay (Rust). |
| `contracts/` | Frozen wire contract and test vectors. A change here is a protocol version bump. |
| `tests/kill-suite` | Cross-component tests: core, agent, end-to-end browsers. |

## Build and test

Node 26 and pnpm 10.20.0 (`corepack enable`), Rust stable for the relay.

```sh
pnpm install
pnpm -r test
cargo test --manifest-path relay/Cargo.toml
```

Plugin release files: `pnpm --filter obsidian-multiplayer release` writes `main.js`, `manifest.json`, `styles.css` and a zip to `dist/plugin-release/` and fails on any manifest or bundle check.

Docs: `node packages/agent-peer/scripts/build.mjs && node docs/smoke-test.mjs` runs every `$ obmp-agent` transcript in the guides against the built CLI and checks that each command and flag named in the docs exists. CI runs it on every pull request.

## Pull requests

- One change per PR, with a test that failed before the change and passes after it.
- Byte layouts live only in `packages/core/src/wire/`.
- Do not commit `pnpm-lock.yaml` from a feature branch unless the PR is about dependencies.
- No em dashes (U+2014) in code, docs or UI strings.
- New dependencies: pin an exact version, say why in the PR, and add it to [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
- UI changes: check light and dark themes, and never carry meaning by colour alone.

By contributing you agree your work is released under the [MIT License](LICENSE).
