#!/bin/sh
# Build the zero-dependency `aireins` binary (removes the Node prerequisite on the endpoint, so the
# one-command install.sh matches Numbat's single-static-binary experience). Uses Bun's --compile.
#
# Status: the multi-call entrypoint this compiles (plugin/hooks/aireins-bin.mjs) is the follow-up
# described in plugin/BINARY.md. Until it exists, this script explains what's needed and exits 2 —
# it never emits a half-working binary (aireins.mjs alone spawns sibling hooks by path and would
# break when compiled). Run this in CI on each target platform once the entrypoint lands.
#
#   scripts/build-binary.sh [OUTDIR]     # default OUTDIR=dist/bin
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
OUT="${1:-$ROOT/dist/bin}"
ENTRY="$ROOT/plugin/hooks/aireins-bin.mjs"

command -v bun >/dev/null 2>&1 || {
  echo "Bun is required to compile the binary. Install it:" >&2
  echo "  curl -fsSL https://bun.sh/install | bash" >&2
  exit 1
}

if [ ! -f "$ENTRY" ]; then
  echo "Multi-call entrypoint not found: $ENTRY" >&2
  echo "The zero-dep binary needs the dispatcher + guarded hooks described in plugin/BINARY.md." >&2
  echo "That conversion (it touches the approval gate) is its own reviewed PR — see BINARY.md." >&2
  exit 2
fi

mkdir -p "$OUT"
plat="$(uname -s | tr '[:upper:]' '[:lower:]')-$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')"
echo "Compiling $ENTRY → $OUT/aireins-$plat (Bun --compile)…"
bun build "$ENTRY" --compile --outfile "$OUT/aireins-$plat"
echo "Done: $OUT/aireins-$plat"
echo "Smoke: printf '{}' | '$OUT/aireins-$plat' hook approval   # should emit a PreToolUse decision"
