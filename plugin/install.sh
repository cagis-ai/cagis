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
# Runtime: prefers a published zero-dependency `aireins` binary (SHA-256 verified); otherwise uses
# Node (>= 22.6), which Claude Code already ships. To point at a bundled runtime/binary without a
# network fetch: REINS_BIN=/path/to/aireins or REINS_NODE=/path/to/node. Pilot/local install from a
# repo checkout: REINS_SRC=/path/to/AIReins.
#
#   Flags:  --token <t>   --url <u>   --codex (default) / --no-codex   --dry-run   -h|--help
#   Env:    REINS_BIN  REINS_NODE  REINS_SRC  REINS_RELEASE_BASE

set -eu

TOKEN=""
URL=""
WANT_CODEX=1
DRY_RUN=0
# Release assets are published by .github/workflows/release-binary.yml to the GitHub Release; the
# `latest/download` path always resolves to the newest release's assets. Override for a mirror/CDN
# (e.g. a future get.reins.sh) via REINS_RELEASE_BASE.
RELEASE_BASE="${REINS_RELEASE_BASE:-https://github.com/dinesh2648/AIReins/releases/latest/download}"

die() { printf 'reins-install: %s\n' "$1" >&2; exit 1; }
say() { printf '%s\n' "$1"; }

usage() {
  # Self-contained (works under `curl … | sh`, where $0 is not a readable file).
  cat <<'EOF'
Reins one-command installer

  curl -fsSL https://get.reins.sh | sh -s -- --token aia_xxxxxxxx [--url https://acme/aireins/api]

Wires Claude Code (CLI + desktop) and OpenAI Codex through Reins, sets + verifies your token,
and registers this endpoint. Idempotent.

  --token <t>          your Reins agent token (Dashboard → My Agent → Generate token)
  --url <u>            your org's server URL (default: the pilot server)
  --no-codex           don't wire OpenAI Codex
  --dry-run            print the plan; download nothing, change nothing
  -h, --help           this help

  Env: REINS_BIN=/path/to/aireins   REINS_NODE=/path/to/node   REINS_SRC=/path/to/AIReins
       REINS_RELEASE_BASE=https://…
EOF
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

BIN=""       # set to a self-contained binary path, OR
NODE=""      # node + ENTRY (aireins-bin.mjs) when running from source/bundle
ENTRY=""
RUN_DESC=""

os_arch() {
  _os=$(uname -s 2>/dev/null | tr '[:upper:]' '[:lower:]')
  _arch=$(uname -m 2>/dev/null)
  case "$_arch" in x86_64|amd64) _arch=x64 ;; arm64|aarch64) _arch=arm64 ;; esac
  printf '%s-%s' "$_os" "$_arch"
}

# Download $1 to $2 (curl or wget); non-zero on any failure.
fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1"
  else return 1
  fi
}
# Fetch $1 to stdout.
fetch_stdout() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1"
  elif command -v wget >/dev/null 2>&1; then wget -qO- "$1"
  else return 1
  fi
}
sha256_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else return 1
  fi
}
# True only if $1's SHA-256 matches the hex published at "$2.sha256". Fails closed (missing checksum,
# no sha tool, or mismatch all return non-zero) so we never exec an unverified network artifact.
verify_sha256() {
  _want=$(fetch_stdout "$2.sha256" 2>/dev/null | awk '{print $1}' | head -n1) || return 1
  [ -n "$_want" ] || return 1
  _got=$(sha256_of "$1") || return 1
  [ "$_want" = "$_got" ]
}
# Reject an HTML/text body served in place of a binary (captive portal, error page).
looks_like_html() { case "$(head -c 1 "$1" 2>/dev/null)" in "<") return 0 ;; *) return 1 ;; esac; }

need_node() {
  _n="${REINS_NODE:-}"
  [ -z "$_n" ] && command -v node >/dev/null 2>&1 && _n="$(command -v node)"
  [ -n "$_n" ] || die "Node (>= 22.6) not found. Install Node, set REINS_NODE=/path/to/node, or wait for the compiled binary. (Claude Code ships with Node — where it's installed this usually just works.)"
  "$_n" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit((a>22||(a===22&&b>=6))?0:1)' \
    || die "Node at '$_n' is $("$_n" -v 2>/dev/null) but Reins needs >= 22.6."
  NODE="$_n"
}

resolve_runtime() {
  # 1) Explicit binary (MDM/bundled) — zero-dependency, no Node.
  if [ -n "${REINS_BIN:-}" ]; then
    [ -x "$REINS_BIN" ] || die "REINS_BIN='$REINS_BIN' is not an executable file."
    BIN="$REINS_BIN"; RUN_DESC="binary $BIN"; return 0
  fi
  # 2) Local checkout (pilot) — run the CLI from the repo with Node.
  if [ -n "${REINS_SRC:-}" ]; then
    ENTRY="$REINS_SRC/plugin/hooks/aireins-bin.mjs"
    [ -f "$ENTRY" ] || die "REINS_SRC set but $ENTRY not found — point REINS_SRC at an AIReins checkout."
    need_node; RUN_DESC="node $ENTRY"; return 0
  fi
  # 3) Remote release — a compiled binary (preferred), else the Node bundle. Both SHA-256 verified.
  _plat="$(os_arch)"
  _tmp="$(mktemp -d "${TMPDIR:-/tmp}/reins-install.XXXXXX")"   # exec runs from here, so it must persist
  _binurl="$RELEASE_BASE/aireins-$_plat"
  if fetch "$_binurl" "$_tmp/aireins" 2>/dev/null && ! looks_like_html "$_tmp/aireins"; then
    verify_sha256 "$_tmp/aireins" "$_binurl" \
      || die "Downloaded binary failed SHA-256 verification ($_binurl.sha256) — refusing to run it."
    chmod +x "$_tmp/aireins"; BIN="$_tmp/aireins"; RUN_DESC="binary $_binurl"; return 0
  fi
  _pkgurl="$RELEASE_BASE/aireins-cli.tar.gz"
  if fetch "$_pkgurl" "$_tmp/cli.tar.gz" 2>/dev/null && verify_sha256 "$_tmp/cli.tar.gz" "$_pkgurl"; then
    ( cd "$_tmp" && tar -xzf cli.tar.gz )
    ENTRY="$(find "$_tmp" -name aireins-bin.mjs 2>/dev/null | head -n1)"
    [ -n "$ENTRY" ] || die "CLI bundle downloaded but aireins-bin.mjs was not found inside it."
    need_node; RUN_DESC="node $ENTRY"; return 0
  fi
  die "No verified Reins release for $_plat at $RELEASE_BASE. Install from a checkout instead:
  REINS_SRC=/path/to/AIReins sh install.sh --token aia_…
or point at a bundled binary/runtime with REINS_BIN=/path/to/aireins (or REINS_NODE=/path/to/node)."
}

# Print the plan WITHOUT resolving/downloading anything (findings #11).
dry_plan() {
  if [ -n "${REINS_BIN:-}" ]; then _desc="binary $REINS_BIN"
  elif [ -n "${REINS_SRC:-}" ]; then _desc="node $REINS_SRC/plugin/hooks/aireins-bin.mjs"
  else _desc="download from $RELEASE_BASE (binary aireins-$(os_arch), else Node bundle; SHA-256 verified)"
  fi
  say "reins-install plan (dry run — nothing downloaded, nothing changed)"
  say "  runtime : $_desc"
  say "  codex   : $([ "$WANT_CODEX" = 1 ] && echo 'wire (--codex)' || echo 'skip (--no-codex)')"
  say "  url     : ${URL:-(server default)}"
  if [ -n "$TOKEN" ]; then say "  token   : $(printf '%s' "$TOKEN" | cut -c1-8)… (passed via REINS_INSTALL_TOKEN env, not argv)"
  else say "  token   : (none — provide --token)"; fi
}

# ---- run ----
if [ "$DRY_RUN" = "1" ]; then dry_plan; exit 0; fi

resolve_runtime

# Token via env, NOT argv, so it isn't exposed to other local users via `ps` on the aireins child.
[ -n "$TOKEN" ] && export REINS_INSTALL_TOKEN="$TOKEN"

set -- install
[ "$WANT_CODEX" = "1" ] && set -- "$@" --codex
[ -n "$URL" ] && set -- "$@" --url "$URL"

say "Installing Reins…"
if [ -n "$BIN" ]; then
  exec "$BIN" "$@"
else
  exec "$NODE" "$ENTRY" "$@"
fi
