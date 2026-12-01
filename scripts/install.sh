#!/bin/sh
# Install the Multiplayer plugin into an Obsidian vault (macOS, Linux).
#
#   curl -fsSL https://raw.githubusercontent.com/abhaymettu/obsidian-multiplayer/main/scripts/install.sh | sh -s -- ~/path/to/vault
#
# Env: OBMP_VERSION=0.1.0 pins a release (default: latest).
#      OBMP_BASE_URL overrides the download base (a mirror, or a local build for testing).
set -eu

REPO="abhaymettu/obsidian-multiplayer"
FILES="manifest.json main.js styles.css"

die() { printf 'install.sh: %s\n' "$1" >&2; exit 1; }

[ $# -ge 1 ] || die "usage: install.sh <vault folder>"
VAULT=$1
[ -d "$VAULT" ] || die "no such folder: $VAULT"
[ -d "$VAULT/.obsidian" ] || die "$VAULT is not an Obsidian vault (no .obsidian folder). Open it in Obsidian once, then rerun."

if [ -n "${OBMP_BASE_URL:-}" ]; then
  BASE=$OBMP_BASE_URL
elif [ -n "${OBMP_VERSION:-}" ]; then
  BASE="https://github.com/$REPO/releases/download/$OBMP_VERSION"
else
  BASE="https://github.com/$REPO/releases/latest/download"
fi

if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL --proto '=https,file' -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget -q -O "$2" "$1"; }
else
  die "needs curl or wget"
fi

TMP=$(mktemp -d "${TMPDIR:-/tmp}/obmp-install.XXXXXX")
trap 'rm -rf "$TMP"' EXIT INT TERM

for f in $FILES; do
  fetch "$BASE/$f" "$TMP/$f" || die "download failed: $BASE/$f"
  [ -s "$TMP/$f" ] || die "empty download: $BASE/$f"
done

# The plugin folder is named by the manifest id, so a renamed id needs no edit here.
ID=$(sed -n 's/^[[:space:]]*"id"[[:space:]]*:[[:space:]]*"\([a-z0-9-]*\)".*/\1/p' "$TMP/manifest.json" | head -n 1)
VERSION=$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([0-9.]*\)".*/\1/p' "$TMP/manifest.json" | head -n 1)
[ -n "$ID" ] || die "manifest.json has no plugin id"

DEST="$VAULT/.obsidian/plugins/$ID"
mkdir -p "$DEST"
for f in $FILES; do
  mv -f "$TMP/$f" "$DEST/$f"
done

printf 'Installed Multiplayer %s into %s\n' "${VERSION:-?}" "$DEST"
printf 'Reload Obsidian, then enable Multiplayer under Settings, Community plugins.\n'
