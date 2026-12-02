#!/bin/sh
# The 0.2 release gate (docs/RELEASE-0.2-GATE.md): every row runs, a red row never hides the rows after it.
# Prints one line per row and exits 1 if any row failed. OBMP_E2E=1 adds row 6 (needs Obsidian and the relay binary).
# Arguments pick rows (CI runs `release-gate.sh 4` for the named suites; `6` and `7` mean both halves); none runs them all.
# Tested with stub commands by scripts/release-gate.test.sh.
set -u
cd "$(dirname "$0")/.."
for a in "$@"; do case $a in 1|2|3|4|5|6|6a|6b|7|7a|7b) ;; *) echo "unknown row $a (rows: 1 to 5, 6a, 6b, 7a, 7b)" >&2; exit 2;; esac; done
log=${OBMP_GATE_LOG:-/tmp/obmp-release-gate}; mkdir -p "$log"; failed=0; only="$*"
row() { n=$1; shift
  if [ -n "$only" ]; then case " $only " in *" $n "*|*" ${n%[ab]} "*) ;; *) return 0;; esac; fi
  if sh -c "$*" >"$log/row-$n.log" 2>&1; then echo "row $n pass"; else echo "row $n FAIL ($log/row-$n.log)"; failed=1; fi; }
row 1 "cargo test --manifest-path relay/Cargo.toml"
row 2 "pnpm typecheck"
row 3 "pnpm -r --filter !@obsidian-mp/kill-suite-e2e test"
row 4 "pnpm --filter @obsidian-mp/kill-suite exec vitest run core/reused-opid-guard.test.ts core/fuzz-loro-import.test.ts core/import-guard-paths.test.ts core/remote-decode-once.test.ts core/kill-11-link-single-use.test.ts core/kill-11-claimed-link.test.ts core/kill-11-guest-rename.test.ts core/kill-11-decode-bomb.test.ts core/kill-metadata-padding.test.ts core/relay-tail-recovery.test.ts core/kill-03-byzantine-relay.test.ts"
row 5 "sh scripts/pkt3-gate.sh"
if [ "${OBMP_E2E:-0}" = 1 ]; then
  row 6a "pnpm --filter @obsidian-mp/kill-suite-e2e test:obsidian"
  row 6b "pnpm --filter @obsidian-mp/kill-suite-e2e test"
fi
row 7a "pnpm bench:judge"
row 7b "pnpm bench:scale"
exit $failed
