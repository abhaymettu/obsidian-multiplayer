#!/bin/sh
# The agent's whole suite against this tree. obmp-agent (github.com/abhaymettu/obmp-agent) reaches core through its
# upstream/ submodule; here upstream/ is replaced by this commit (git archive HEAD), so a core change that breaks the
# agent fails in this repo's CI. Bump OBMP_AGENT_REV when obmp-agent moves.
#
#   sh scripts/agent-suite.sh [dir]      # dir defaults to ${RUNNER_TEMP:-/tmp}/obmp-agent
#
# Needs git, node, npm and the relay binary (relay/target/release/obre1-relay, or OBRE1_RELAY_BIN) for the e2e test.
# Then runs docs/smoke-test.mjs with OBMP_AGENT_DIR set.
set -eu
OBMP_AGENT_REV=404572a86943b2879f4d863eafe4f9ed1d690422
cd "$(dirname "$0")/.."
root=$(pwd)
dir=${1:-${RUNNER_TEMP:-/tmp}/obmp-agent}
relay=${OBRE1_RELAY_BIN:-$root/relay/target/release/obre1-relay}
[ -x "$relay" ] || { echo "agent-suite: no relay binary at $relay (cargo build --release --manifest-path relay/Cargo.toml)" >&2; exit 2; }
rm -rf "$dir"
git clone -q https://github.com/abhaymettu/obmp-agent.git "$dir"
git -C "$dir" -c advice.detachedHead=false checkout -q "$OBMP_AGENT_REV"
rm -rf "$dir/upstream" && mkdir "$dir/upstream"
git archive HEAD | tar -x -C "$dir/upstream"
(cd "$dir" && npm ci --no-audit --no-fund && npm run typecheck && OBRE1_RELAY_BIN="$relay" npm test)
OBMP_AGENT_DIR="$dir" node docs/smoke-test.mjs
