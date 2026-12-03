#!/usr/bin/env bash
# Read-only live deploy check: the production relay and Web Guest answer, and (on hearth) they are the build
# of REF (default origin/main). Born 2026-12-02: the 0.2.3 plugin met a Nov 30 relay (no single-use boxes,
# no chain-head binding) and reconnected every 0.8 s; mp-share still served a pre-6292fff bundle with a regex
# lookbehind that iOS Safari before 16.4 cannot parse.
#
#   scripts/check-live-deploy.sh                 every check, one line each; exit 0 only when all pass
#   scripts/check-live-deploy.sh --line          one summary line (outcomes check obmp-live-parity)
#   scripts/check-live-deploy.sh --remote-only   HTTP checks only, from any machine (no builds, no hearth files)
#   scripts/check-live-deploy.sh --ref <rev>     parity against <rev> instead of origin/main
#
# Parity builds REF from `git archive` into $OBMP_CHECK_CACHE (default ~/.cache/obmp-live-check), keyed by the
# relay/ and packages/ tree hashes, so a run rebuilds only after those trees change on REF. Both builds are
# path-independent: a relay built in another checkout of the same tree has the same sha256.
set -uo pipefail

REF=origin/main LINE=0 REMOTE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) REF="$2"; shift 2 ;;
    --line) LINE=1; shift ;;
    --remote-only) REMOTE=1; shift ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

RELAY="${OBMP_RELAY_URL:-https://mp-relay.abhaymettu.com}"
SHARE="${OBMP_SHARE_URL:-https://mp-share.abhaymettu.com}"
LIVE_BIN="${OBRE1_LIVE_BIN:-$HOME/.local/bin/obre1-relay}"
LIVE_GUEST="${OBMP_LIVE_GUEST:-$HOME/.local/share/obmp/guest}"
CACHE="${OBMP_CHECK_CACHE:-$HOME/.cache/obmp-live-check}"
REPO="${OBMP_REPO:-$(cd "$(dirname "$0")/.." && pwd)}"  # a checkout or a bare mirror with origin/* refs
export PATH="$HOME/.cargo/bin:$PATH"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
RH="${RELAY#https://}"

FAILS=() PASSES=()
pass() { PASSES+=("$1"); [ $LINE = 1 ] || echo "ok    $1"; }
fail() { FAILS+=("$1"); [ $LINE = 1 ] || echo "FAIL  $1"; }
# curl: status code to stdout, body to $1, headers to $1.h
get() { curl -s -m 20 --retry 2 --retry-all-errors -o "$1" -D "$1.h" -w '%{http_code}' "${@:2}"; }
hdr() { tr -d '\r' < "$1.h" | grep -i "^$2:" | head -1 | cut -d' ' -f2-; }

# 1. relay health
c=$(get "$TMP/health" "$RELAY/v1/health")
if [ "$c" = 200 ] && grep -q '"ok":true' "$TMP/health"; then pass "relay /v1/health 200 $(cat "$TMP/health")"; else fail "relay /v1/health $c $(head -c 200 "$TMP/health")"; fi

# 2. protocol generation: single-use admission boxes (2a0aec9). A relay without the route answers a bare 404.
c=$(get "$TMP/box" "$RELAY/v1/box/AAAAAAAAAAAAAAAAAAAAAA")
if [ "$c" = 404 ] && grep -q LINK_SPENT "$TMP/box"; then pass "relay GET /v1/box/<unknown> 404 LINK_SPENT (boxes route present)"; else fail "relay GET /v1/box/<unknown> $c '$(head -c 80 "$TMP/box")' (want 404 LINK_SPENT: relay predates single-use boxes)"; fi
# 0.2.4 nonce claim (POST /v1/box): a relay without it answers 405 and clients fall back to the single-shot GET.
head -c 16 /dev/zero > "$TMP/nonce"
c=$(get "$TMP/boxp" -X POST -H "content-type: application/octet-stream" --data-binary @"$TMP/nonce" "$RELAY/v1/box/AAAAAAAAAAAAAAAAAAAAAA")
if [ "$c" = 404 ] && grep -q LINK_SPENT "$TMP/boxp"; then pass "relay POST /v1/box/<unknown> 404 LINK_SPENT (nonce claim present)"; else fail "relay POST /v1/box/<unknown> $c '$(head -c 80 "$TMP/boxp")' (want 404 LINK_SPENT: relay predates the 0.2.4 nonce claim)"; fi
c=$(get "$TMP/ws" "$RELAY/v1/ws")
if [ "$c" = 400 ]; then pass "relay GET /v1/ws without room 400 (route present)"; else fail "relay GET /v1/ws without room $c (want 400)"; fi

# 3. CORS preflight from the guest origin and from Obsidian
for O in "$SHARE" "app://obsidian.md"; do
  for spec in "POST /v1/rooms content-type" "PUT /v1/rooms/AAAA/box/BBBB authorization,content-type,x-obre1-chain,x-obre1-content-sha256" "GET /v1/box/AAAAAAAAAAAAAAAAAAAAAA authorization" "POST /v1/box/AAAAAAAAAAAAAAAAAAAAAA content-type" "PUT /v1/rooms/AAAA/checkpoints/x authorization,content-type,x-obre1-content-sha256"; do
    set -- $spec
    c=$(get "$TMP/pf" -X OPTIONS "$RELAY$2" -H "Origin: $O" -H "Access-Control-Request-Method: $1" -H "Access-Control-Request-Headers: $3")
    a=$(hdr "$TMP/pf" access-control-allow-origin); h=$(hdr "$TMP/pf" access-control-allow-headers | tr 'A-Z' 'a-z')
    miss=""; for x in ${3//,/ }; do case ",$h," in *",$x,"*) ;; *) miss="$miss $x" ;; esac; done
    if [ "$c" = 200 ] && [ "$a" = "$O" ] && [ -z "$miss" ]; then pass "CORS $O $1 ${2%%/AAAA*}… 200"; else fail "CORS $O $1 $2: $c allow-origin='$a' missing headers:$miss"; fi
  done
done

# 4. guest page: headers, every SRI asset
c=$(get "$TMP/index.html" "$SHARE/r/check")
csp=$(hdr "$TMP/index.html" content-security-policy); rp=$(hdr "$TMP/index.html" referrer-policy)
if [ "$c" = 200 ]; then pass "mp-share /r/* 200"; else fail "mp-share /r/* $c"; fi
case "$csp" in *"connect-src wss://$RH https://$RH"*"'wasm-unsafe-eval'"*|*"'wasm-unsafe-eval'"*"connect-src wss://$RH https://$RH"*) pass "mp-share CSP allows wss/https $RH and WASM" ;; *) fail "mp-share CSP '$csp'" ;; esac
[ "$rp" = no-referrer ] && pass "mp-share Referrer-Policy no-referrer" || fail "mp-share Referrer-Policy '$rp'"
n=0
while read -r path want; do
  n=$((n + 1))
  c=$(get "$TMP/asset" "$SHARE$path")
  got="sha384-$(openssl dgst -sha384 -binary "$TMP/asset" | base64 -w0)"
  if [ "$c" = 200 ] && [ "$got" = "$want" ]; then pass "mp-share $path 200, SRI match"; else fail "mp-share $path $c SRI want $want got $got"; fi
done < <(grep -oE '(src|href)="/[^"]+" integrity="[^"]+"' "$TMP/index.html" | sed -E 's/^(src|href)="([^"]+)" integrity="([^"]+)"/\2 \3/')
[ $n -ge 3 ] || fail "mp-share index.html lists $n SRI assets (want 3: boot.js, the module, the stylesheet)"
for js in $(grep -oE 'src="/assets/[^"]+\.js"' "$TMP/index.html" | sed -E 's/src="([^"]+)"/\1/'); do
  curl -s -m 30 -o "$TMP/mod.js" "$SHARE$js"
  # a lookbehind in a regex literal fails the whole module's parse on old WebKit; one in a RegExp() string
  # (the bundled yaml library, inside try/catch) fails at run time and has a fallback
  lit=$(python3 -c 'import re,sys; s=open(sys.argv[1],encoding="utf-8",errors="replace").read(); print(sum(1 for m in re.finditer(r"\(\?<[=!]", s) if "RegExp(" not in s[max(0, m.start()-120):m.start()]))' "$TMP/mod.js")
  if [ "$lit" = 0 ]; then pass "mp-share $js has no regex-literal lookbehind (iOS Safari before 16.4 parses it)"; else fail "mp-share $js has $lit regex-literal lookbehind(s) (iOS Safari before 16.4 cannot parse the module)"; fi
done

# 5. parity with REF (hearth only)
if [ $REMOTE = 0 ]; then
  [[ "$REF" == origin/* ]] && git -C "$REPO" fetch -q origin 2>/dev/null
  if ! commit=$(git -C "$REPO" rev-parse -q --verify "$REF^{commit}"); then fail "parity: unknown ref $REF"; else
    short=${commit:0:7}
    gkey=$(git -C "$REPO" rev-parse "$REF:packages" "$REF:pnpm-lock.yaml" | sha1sum | cut -c1-16)
    rkey=$(git -C "$REPO" rev-parse "$REF:relay" | cut -c1-16)
    mkdir -p "$CACHE"
    unpack() { [ -d "$CACHE/src-$short" ] || { mkdir -p "$CACHE/src-$short" && git -C "$REPO" archive "$commit" | tar -x -C "$CACHE/src-$short"; }; }
    slot() { if command -v heavy-slot >/dev/null; then heavy-slot run -- "$@"; else "$@"; fi; }
    if [ ! -f "$CACHE/guest-$gkey/index.html" ]; then
      unpack
      if (cd "$CACHE/src-$short" && slot pnpm install --frozen-lockfile --prefer-offline >"$CACHE/guest-$gkey.log" 2>&1 && slot pnpm --filter @obsidian-mp/web-guest build >>"$CACHE/guest-$gkey.log" 2>&1); then
        rm -rf "$CACHE/guest-$gkey.tmp" && cp -a "$CACHE/src-$short/packages/web-guest/dist" "$CACHE/guest-$gkey.tmp" && mv "$CACHE/guest-$gkey.tmp" "$CACHE/guest-$gkey"
      fi
    fi
    if [ -f "$CACHE/guest-$gkey/index.html" ]; then
      if cmp -s "$TMP/index.html" "$CACHE/guest-$gkey/index.html"; then pass "parity: live mp-share index.html is the guest build of $short"; else fail "parity: live mp-share index.html differs from the guest build of $short (deploy packages/web-guest/dist to $LIVE_GUEST)"; fi
    else fail "parity: guest build of $short failed (log $CACHE/guest-$gkey.log)"; fi
    if [ ! -x "$CACHE/relay-$rkey/obre1-relay" ]; then
      unpack
      if (cd "$CACHE/src-$short/relay" && CARGO_TARGET_DIR="$CACHE/cargo-target" slot cargo build --release --locked >"$CACHE/relay-$rkey.log" 2>&1); then
        mkdir -p "$CACHE/relay-$rkey" && cp "$CACHE/cargo-target/release/obre1-relay" "$CACHE/relay-$rkey/obre1-relay"
      fi
    fi
    rm -rf "$CACHE/src-$short"
    if [ -x "$CACHE/relay-$rkey/obre1-relay" ]; then
      want=$(sha256sum < "$CACHE/relay-$rkey/obre1-relay" | cut -c1-64)
      have=$(sha256sum < "$LIVE_BIN" 2>/dev/null | cut -c1-64)
      if [ "$have" = "$want" ]; then pass "parity: $LIVE_BIN is the relay build of $short (${want:0:12})"; else fail "parity: $LIVE_BIN ${have:0:12} is not the relay build of $short ${want:0:12}"; fi
      pid=$(systemctl --user show -p MainPID --value obre1-relay.service 2>/dev/null)
      if [ -n "$pid" ] && [ "$pid" != 0 ]; then
        run=$(sha256sum < "/proc/$pid/exe" 2>/dev/null | cut -c1-64)
        if [ "$run" = "$want" ]; then pass "parity: running obre1-relay (pid $pid) is that build"; else fail "parity: running obre1-relay (pid $pid) ${run:0:12} is not the relay build of $short (restart obre1-relay.service)"; fi
      else fail "parity: obre1-relay.service is not running"; fi
    else fail "parity: relay build of $short failed (log $CACHE/relay-$rkey.log)"; fi
  fi
fi

if [ $LINE = 1 ]; then
  if [ ${#FAILS[@]} = 0 ]; then echo "live deploy ok: ${#PASSES[@]} checks${commit:+, parity with ${commit:0:7}}"; else echo "live deploy: ${#FAILS[@]} failing: ${FAILS[0]}${FAILS[1]:+; ${FAILS[1]}}"; fi
else
  echo "${#PASSES[@]} passed, ${#FAILS[@]} failed"
fi
[ ${#FAILS[@]} = 0 ]
