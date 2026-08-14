#!/bin/sh
# Reins — one-command endpoint installer (the script served at https://get.reins.sh).
#
#   curl -fsSL https://get.reins.sh | sh -s -- --token aia_xxxxxxxx
#   curl -fsSL https://get.reins.sh | sh -s -- --token aia_xxx --url https://acme/aireins/api
#
# What it does: puts the `aireins` CLI on this machine, wires Reins into Claude Code (CLI + desktop)
# and — unless --no-codex — OpenAI Codex, sets your agent token, verifies it against the server, and
# registers this endpoint. One command; nothing to hand-edit. Safe to re-run (idempotent).
#
# Non-technical teammates: paste the line your admin gave you. Admins/MDM: pass --token/--url (and
# --no-codex if you don't use Codex); everything is non-interactive.
#
# Runtime: prefers a published zero-dependency `aireins` binary; otherwise uses Node (>= 22.6). On a
# machine with Claude Code installed, Node is already present. To point at a bundled runtime/binary
# without a network fetch, set REINS_BIN=/path/to/aireins or REINS_NODE=/path/to/node. Pilot/local
# installs from a repo checkout: REINS_SRC=/path/to/AIReins.
#
#   Flags:  --token <t>   --url <u>   --codex (default) / --no-codex   --dry-run   -h|--help
#   Env:    REINS_BIN  REINS_NODE  REINS_SRC  REINS_RELEASE_BASE

set -eu

TOKEN=""
URL=""
WANT_CODEX=1
DRY_RUN=0
RELEASE_BASE="${REINS_RELEASE_BASE:-https://get.reins.sh}"

die() { printf 'reins-install: %s\n' "$1" >&2; exit 1; }
say() { printf '%s\n' "$1"; }

usage() {
  sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
}

# ---- args ----
while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="${2:-}"; shift 2 ;;
    --token=*) TOKEN="${1#--token=}"; shift ;;
    --url) URL="${2:-}"; shift 2 ;;
    --url=*) URL="${1#--url=}"; shift ;;
    --codex) WANT_CODEX=1; shift ;;
    --no-codex) WANT_CODEX=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
done

# ---- resolve the aireins entrypoint (compiled binary preferred, else a Node script) ----
# Sets exactly one of: BIN (a self-contained binary) OR NODE + ENTRY (node + aireins.mjs path).
BIN=""
NODE=""
ENTRY=""
RUN_DESC=""

os_arch() {
  _os=$(uname -s 2>/dev/null | tr '[:upper:]' '[:lower:]')
  _arch=$(uname -m 2>/dev/null)
  case "$_arch" in x86_64|amd64) _arch=x64 ;; arm64|aarch64) _arch=arm64 ;; esac
  printf '%s-%s' "$_os" "$_arch"
}

need_node() {
  _n="${REINS_NODE:-}"
  [ -z "$_n" ] && command -v node >/dev/null 2>&1 && _n="$(command -v node)"
  [ -n "$_n" ] || die "Node (>= 22.6) not found. Install Node, or set REINS_NODE=/path/to/node, or wait for the compiled binary. (Claude Code ships with Node — running this where Claude Code is installed usually just works.)"
  "$_n" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit((a>22||(a===22&&b>=6))?0:1)' \
    || die "Node at '$_n' is $("$_n" -v 2>/dev/null) but Reins needs >= 22.6."
  NODE="$_n"
}

resolve_runtime() {
  # 1) Explicit binary (MDM/bundled) — zero-dependency, no Node needed.
  if [ -n "${REINS_BIN:-}" ]; then
    [ -x "$REINS_BIN" ] || die "REINS_BIN='$REINS_BIN' is not an executable file."
    BIN="$REINS_BIN"; RUN_DESC="binary $BIN"; return 0
  fi
  # 2) Local checkout (pilot) — run the CLI from the repo with Node.
  if [ -n "${REINS_SRC:-}" ]; then
    ENTRY="$REINS_SRC/plugin/hooks/aireins.mjs"
    [ -f "$ENTRY" ] || die "REINS_SRC set but $ENTRY not found — point REINS_SRC at an AIReins checkout."
    need_node; RUN_DESC="node $ENTRY"; return 0
  fi
  # 3) Remote release — prefer a compiled binary for this OS/arch; else the Node bundle.
  _plat="$(os_arch)"
  _tmp="$(mktemp -d "${TMPDIR:-/tmp}/reins-install.XXXXXX")"
  _binurl="$RELEASE_BASE/bin/aireins-$_plat"
  if fetch "$_binurl" "$_tmp/aireins" 2>/dev/null; then
    chmod +x "$_tmp/aireins"; BIN="$_tmp/aireins"; RUN_DESC="binary $_binurl"; return 0
  fi
  # Node bundle fallback.
  _pkgurl="$RELEASE_BASE/aireins-cli.tar.gz"
  fetch "$_pkgurl" "$_tmp/cli.tar.gz" || die "Couldn't download the compiled binary ($_binurl) or the CLI bundle ($_pkgurl). Check your connection, or install from a checkout with REINS_SRC=."
  ( cd "$_tmp" && tar -xzf cli.tar.gz )
  ENTRY="$(find "$_tmp" -name aireins.mjs -maxdepth 3 2>/dev/null | head -n1)"
  [ -n "$ENTRY" ] || die "CLI bundle downloaded but aireins.mjs was not found inside it."
  need_node; RUN_DESC="node $ENTRY"; return 0
}

# Download $1 to $2 with curl or wget; return non-zero if neither works or the fetch fails.
fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1"
  else return 1
  fi
}

# ---- run ----
resolve_runtime

# Build the `aireins install ...` argument list.
set -- install
[ "$WANT_CODEX" = "1" ] && set -- "$@" --codex
[ -n "$TOKEN" ] && set -- "$@" --token "$TOKEN"
[ -n "$URL" ] && set -- "$@" --url "$URL"

if [ "$DRY_RUN" = "1" ]; then
  # Rebuild the arg list for display with the token masked (never print a full secret).
  _masked=""
  _next_is_token=0
  for _a in "$@"; do
    if [ "$_next_is_token" = "1" ]; then _a="$(printf '%s' "$_a" | cut -c1-8)…"; _next_is_token=0
    elif [ "$_a" = "--token" ]; then _next_is_token=1
    fi
    _masked="$_masked $_a"
  done
  say "reins-install plan (dry run — nothing was changed)"
  say "  runtime : $RUN_DESC"
  say "  codex   : $([ "$WANT_CODEX" = 1 ] && echo 'wire (--codex)' || echo 'skip (--no-codex)')"
  say "  url     : ${URL:-(server default)}"
  say "  exec    : ${BIN:-$NODE $ENTRY}$_masked"
  exit 0
fi

say "Installing Reins…"
if [ -n "$BIN" ]; then
  exec "$BIN" "$@"
else
  exec "$NODE" "$ENTRY" "$@"
fi
