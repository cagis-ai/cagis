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

# Smoke — only when the built target can run on this host. This is the LOAD-BEARING gate: a compiled
# binary is a deterministic artifact, so a build that passes here gates correctly at runtime. It must
# catch the compile-only fail-open class where an embedded module self-executes on import (the gate
# then emits no/extra output → Claude Code can't parse a decision → treats the tool as ALLOW, and a
# self-run codex-wire silently writes ~/.codex). So we assert the WHOLE stdout is EXACTLY one
# PreToolUse decision (a substring check is too weak — it passes when foreign output is ALSO present)
# and that no foreign side effect (~/.codex) happened.
if [ "$TARGET" = "$(host_target)" ]; then
  echo "Smoke: 'aireins hook approval' must emit EXACTLY one PreToolUse decision, with no side effects…"
  _tmp="$(mktemp -d)"
  _out="$(printf '{"tool_name":"Bash","tool_input":{"command":"ls"}}' | HOME="$_tmp" AIREINS_POLICY_URL="http://127.0.0.1:1/x" "$BIN" hook approval 2>/dev/null || true)"
  # The whole stdout must parse as ONE JSON object that is a PreToolUse decision. Any prepended
  # inventory JSON / "Wired Codex" / help text makes JSON.parse of the whole string fail → smoke fails.
  printf '%s' "$_out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const h=JSON.parse(s).hookSpecificOutput;process.exit(h&&h.hookEventName==="PreToolUse"&&typeof h.permissionDecision==="string"?0:1)}catch{process.exit(1)}})' \
    || { echo "  ✗ SMOKE FAILED: stdout was not exactly one PreToolUse decision (a foreign module likely self-executed). Output was:" >&2; printf '%s\n' "$_out" >&2; rm -rf "$_tmp"; exit 3; }
  # The approval gate never touches ~/.codex; if it exists, codex-wire self-executed on import.
  if [ -e "$_tmp/.codex" ]; then
    echo "  ✗ SMOKE FAILED: the gate created \$HOME/.codex — codex-wire self-executed on import." >&2; rm -rf "$_tmp"; exit 3; fi
  rm -rf "$_tmp"
  echo "  ✓ exactly one PreToolUse decision; no foreign side effects"
else
  echo "Cross-compiled ($TARGET != $(host_target)) — skipping runtime smoke (do it on a native runner)."
fi

echo "Done: $BIN"
