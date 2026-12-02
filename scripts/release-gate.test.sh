#!/bin/sh
# Checks scripts/release-gate.sh's wiring with stub pnpm, cargo and sh-gate commands: no real suite runs.
# Run: sh scripts/release-gate.test.sh (exit 0 when every check holds).
set -u
here=$(cd "$(dirname "$0")/.." && pwd); t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
mkdir -p "$t/bin"
# Each stub records its arguments; pnpm fails when STUB_FAIL matches its arguments.
cat >"$t/bin/pnpm" <<'EOF'
#!/bin/sh
echo "pnpm $*" >>"$STUB_CALLS"
case "$*" in *"$STUB_FAIL"*) [ -n "$STUB_FAIL" ] && exit 1;; esac; exit 0
EOF
printf '#!/bin/sh\necho "cargo $*" >>"$STUB_CALLS"\n' >"$t/bin/cargo"
chmod +x "$t/bin/pnpm" "$t/bin/cargo"
bad=0
gate() { : >"$t/calls"; STUB_CALLS="$t/calls" STUB_FAIL="${FAIL:-}" OBMP_GATE_LOG="$t/log" PATH="$t/bin:$PATH" \
  sh "$here/scripts/release-gate.sh" "$@" >"$t/out" 2>&1; echo $? >"$t/code"; }
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; sed 's/^/     /' "$t/out" "$t/calls"; bad=1; fi; }

gate 3
check "row 3 leaves the Playwright e2e package to row 6" 'grep -q "^pnpm -r --filter !@obsidian-mp/kill-suite-e2e test$" "$t/calls"'

OBMP_E2E=1 FAIL="test:obsidian" gate 6
check "a red Obsidian half still runs the Web Guest half" 'grep -q "kill-suite-e2e test$" "$t/calls"'
check "a red Obsidian half fails the gate" '[ "$(cat "$t/code")" = 1 ]'

gate 7
check "argument 7 runs 7a and 7b" 'grep -q "bench:judge" "$t/calls" && grep -q "bench:scale" "$t/calls"'

gate 9
check "an unknown row exits 2 and runs nothing" '[ "$(cat "$t/code")" = 2 ] && [ ! -s "$t/calls" ]'

exit $bad
