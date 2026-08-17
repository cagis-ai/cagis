#!/bin/sh
# Build the zero-dependency `aireins` binary with Bun's --compile, so the endpoint's governance runs
# with no Node installed (matches Numbat's single-static-binary experience). Shared by CI
# (.github/workflows/release-binary.yml) and local builds.
#
#   scripts/build-binary.sh [TARGET] [OUTDIR]
#     TARGET  os-arch: linux-x64 | linux-arm64 | darwin-x64 | darwin-arm64  (default: this host)
#     OUTDIR  default dist/bin
#
# Produces OUTDIR/aireins-<TARGET> and OUTDIR/aireins-<TARGET>.sha256. When TARGET is this host's
# platform it also SMOKE-tests the binary (a compiled `aireins hook approval` MUST emit a decision —
# this is the check that catches the import.meta.main / import-side-effect class of bug that only
# surfaces in the compiled binary, never under Node).
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
ENTRY="$ROOT/plugin/hooks/aireins-bin.mjs"

host_target() {
  _os=$(uname -s | tr '[:upper:]' '[:lower:]')            # linux | darwin
  _arch=$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/;s/arm64/arm64/')
  printf '%s-%s' "$_os" "$_arch"
}
TARGET="${1:-$(host_target)}"
OUT="${2:-$ROOT/dist/bin}"
BIN="$OUT/aireins-$TARGET"

command -v bun >/dev/null 2>&1 || {
  echo "Bun is required: curl -fsSL https://bun.sh/install | bash" >&2; exit 1; }
[ -f "$ENTRY" ] || { echo "Entry not found: $ENTRY" >&2; exit 2; }

mkdir -p "$OUT"
echo "Compiling $ENTRY → $BIN (--target=bun-$TARGET)…"
bun build "$ENTRY" --compile --target="bun-$TARGET" --outfile "$BIN"

# Checksum (fail-closed install.sh verifies this).
if command -v shasum >/dev/null 2>&1; then ( cd "$OUT" && shasum -a 256 "aireins-$TARGET" > "aireins-$TARGET.sha256" )
elif command -v sha256sum >/dev/null 2>&1; then ( cd "$OUT" && sha256sum "aireins-$TARGET" > "aireins-$TARGET.sha256" )
else echo "warn: no sha256 tool; skipping checksum" >&2; fi

# Smoke — only when the built target can run on this host.
if [ "$TARGET" = "$(host_target)" ]; then
  echo "Smoke: aireins hook approval must emit a decision…"
  _tmp="$(mktemp -d)"
  _out="$(printf '{"tool_name":"Bash","tool_input":{"command":"ls"}}' | HOME="$_tmp" AIREINS_POLICY_URL="http://127.0.0.1:1/x" "$BIN" hook approval || true)"
  rm -rf "$_tmp"
  case "$_out" in
    *'"permissionDecision"'*) echo "  ✓ gate emitted a decision" ;;
    *) echo "  ✗ SMOKE FAILED — binary did not emit a PreToolUse decision. Output was:" >&2; echo "$_out" >&2; exit 3 ;;
  esac
else
  echo "Cross-compiled ($TARGET != $(host_target)) — skipping runtime smoke (do it on a native runner)."
fi

echo "Done: $BIN"
