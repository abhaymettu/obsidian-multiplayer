# Third-party notices

Obsidian Multiplayer is MIT licensed ([LICENSE](LICENSE)). It ships or links the open-source packages below. Each keeps its own license; the full texts are in each package's source and in `node_modules/<package>/LICENSE` after `pnpm install`.

Versions are the exact pins in this release.

## Bundled in the plugin, web guest and obmp-agent

| Package | Version | License | Copyright |
|---|---|---|---|
| `loro-crdt` | 1.19.1 | MIT | Zixuan Chen |
| `yaml` | 2.8.1 | ISC | Eemeli Aro |
| `@noble/ciphers` | 2.4.0 | MIT | Paul Miller |
| `@noble/curves` | 2.4.0 | MIT | Paul Miller |
| `@noble/hashes` | 2.4.0 | MIT | Paul Miller |
| `@scure/bip39` | 2.4.0 | MIT | Paul Miller |
| `monkey-around` (plugin only) | 3.0.0 | ISC | PJ Eby |

## Bundled in the web guest

The plugin uses Obsidian's own CodeMirror and does not bundle it. The web guest bundles CodeMirror 6 and Lezer, all MIT, copyright Marijn Haverbeke and others:

| Package | Version |
|---|---|
| `@codemirror/state` | 6.7.6 |
| `@codemirror/view` | 6.44.2 |
| `@codemirror/language` | 6.13.1 |
| `@codemirror/commands` | 6.11.2 |
| `@codemirror/lang-markdown` | 6.5.3 |
| `crelt` | 1.0.7 |
| `@lezer/common` | 1.5.7 |
| `@lezer/highlight` | 1.2.5 |
| `@lezer/lr` | 1.4.13 |
| `@lezer/markdown` | 1.8.2 |
| `style-mod` | 4.1.5 |
| `w3c-keyname` | 2.2.8 |
| `crelt` | 1.0.7 |
| `@marijn/find-cluster-break` | 1.0.4 |

`@codemirror/lang-markdown` pulls in the CodeMirror language packages for code blocks inside notes (CSS, HTML, JavaScript) and their Lezer grammars, same license and author.

## Linked into the relay (`obre1-relay`)

Direct Rust dependencies:

| Crate | Version | License |
|---|---|---|
| `axum` | 0.8.9 | MIT |
| `tokio` | 1.54.1 | MIT |
| `tokio-util` | 0.7.20 | MIT |
| `tower-http` | 0.6.11 | MIT |
| `tracing` | 0.1.44 | MIT |
| `tracing-subscriber` | 0.3.23 | MIT |
| `bytes` | 1.12.2 | MIT |
| `futures-util` | 0.3.34 | MIT OR Apache-2.0 |
| `rusqlite` | 0.37.0 | MIT |
| `libsqlite3-sys` (bundles SQLite, public domain) | 0.35.0 | MIT |
| `ed25519-dalek` | 2.2.0 | BSD-3-Clause |
| `curve25519-dalek` | 4.1.3 | BSD-3-Clause |
| `sha2` | 0.10.9 | MIT OR Apache-2.0 |
| `hmac` | 0.12.1 | MIT OR Apache-2.0 |
| `base64` | 0.22.1 | MIT OR Apache-2.0 |
| `serde` | 1.0.229 | MIT OR Apache-2.0 |
| `serde_json` | 1.0.154 | MIT OR Apache-2.0 |
| `getrandom` | 0.2.17 | MIT OR Apache-2.0 |
| `hex` | 0.4.3 | MIT OR Apache-2.0 |
| `tungstenite` | 0.29.0 | MIT OR Apache-2.0 |
| `libc` | 0.2.191 | MIT OR Apache-2.0 |

`relay/Cargo.lock` pins all 237 crates in the build, direct and transitive. For a full license report run `cargo about generate` or `cargo license` in `relay/`.

## Not distributed

Build and test tools (TypeScript, esbuild, Vite, Vitest, Playwright, the `obsidian` type package) are used to build this project and are not part of any release file.
