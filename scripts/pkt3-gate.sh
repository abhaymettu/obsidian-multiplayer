#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
command -v rg >/dev/null || { echo "pkt3-gate: rg not found, the globals check cannot run" >&2; exit 1; }
(cd packages/plugin && node esbuild.config.mjs production >/dev/null)
bytes=$(stat -c%s packages/plugin/main.js)
# Browser and Electron globals only. packages/core/src/doc/scratch.ts is listed by name: it wraps loro-crdt's own
# classes (LoroTreeNode.data getter) so scratch forks free their WASM handles (LOAD-01), no browser global; counted apart.
pat='WebAssembly\.Instance|Element\.prototype|HTMLIFrameElement\.prototype|Object\.defineProperty'
hits=$(rg -n "$pat" packages/core/src packages/plugin/src -g '!packages/core/src/doc/scratch.ts' 2>/dev/null | wc -l)
loro=$(rg -n "$pat" packages/core/src/doc/scratch.ts 2>/dev/null | wc -l)
loc=$(find packages/plugin/src -name '*.ts' -print0 | xargs -0 cat | wc -l)
printf 'main.js bytes: %s\n' "$bytes"
printf 'gate hits: %s (loro-crdt class wrap in scratch.ts: %s)\n' "$hits" "$loro"
printf 'plugin src LOC: %s\n' "$loc"
[ "$bytes" -lt 2200000 ]
[ "$hits" -eq 0 ]
[ "$loc" -gt 0 ] && [ "$loc" -lt 3500 ]
