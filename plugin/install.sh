#!/bin/sh
# CAGIS — one-command endpoint installer (served at https://<your-cagis-host>/install.sh).
#
#   # interactive — asks for your server URL + agent token:
#   curl -fsSL https://<your-cagis-host>/install.sh | sh
#   # or non-interactive (paste / MDM):
#   curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --url https://<host>/api --token cagis_xxx
#
# What it does: puts the `cagis` CLI on this machine, wires CAGIS into Claude Code (CLI + desktop)
# and — unless --no-codex — OpenAI Codex if it is installed (plus any --agent <id> / --all-agents), sets
# your agent token, verifies it against the server, and registers this endpoint. One command; nothing to
# hand-edit. Safe to re-run (idempotent). Wired agents are remembered and re-wired by every update.
#
# Non-technical teammates: paste the line your admin gave you. Admins/MDM: pass --token/--url (and
# --no-codex / --agent <id> / --all-agents as needed); everything is non-interactive.
#
# Runtime: prefers a published zero-dependency `cagis` binary (SHA-256 verified); otherwise uses
# Node (>= 22.6), which Claude Code already ships. To point at a bundled runtime/binary without a
# network fetch: CAGIS_BIN=/path/to/cagis or CAGIS_NODE=/path/to/node. Pilot/local install from a
# repo checkout: CAGIS_SRC=/path/to/CAGIS.
#
#   Flags:  --token <t>   --url <u>   --codex (default) / --no-codex   --agent <id> / --agent=<id> (repeatable)
#           --all-agents   --dry-run   -h|--help
#   The --help agent-id list is pinned to the registry by install-sh.test.mjs: update both together.
#   Env:    CAGIS_BIN  CAGIS_NODE  CAGIS_SRC  CAGIS_RELEASE_BASE

set -eu

TOKEN=""
URL=""
WANT_CODEX=1
WANT_ALL=0
AGENTS=""   # space-separated ids from --agent (each validated as [a-z0-9-], so word-splitting is safe)
DRY_RUN=0
# Where the `cagis` runtime is fetched from. Precedence (resolved below, after we know --url):
#   1. CAGIS_RELEASE_BASE, if you set it (a mirror/CDN you run) — always wins.
#   2. else, when you pass --url, YOUR OWN server: <url>/downloads. It serves a version-matched Node
#      bundle (cagis-cli.tar.gz), so an install never depends on GitHub being reachable.
#   3. else the GitHub Release's latest/download — which only works if a release has been published.
RELEASE_BASE="${CAGIS_RELEASE_BASE:-https://github.com/cagis-ai/cagis/releases/latest/download}"

die() { printf 'cagis-install: %s\n' "$1" >&2; exit 1; }
say() { printf '%s\n' "$1"; }

usage() {
  # Self-contained (works under `curl … | sh`, where $0 is not a readable file).
  cat <<'EOF'
CAGIS one-command installer

  curl -fsSL https://<your-cagis-host>/install.sh | sh                       # interactive (prompts)
  curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --url https://<host>/api --token cagis_xxx

Wires Claude Code (CLI + desktop) — and OpenAI Codex if it is installed — through CAGIS, sets +
verifies your token, and registers this endpoint. Idempotent. With no --token/--url it PROMPTS for
them (needs a terminal). Wired agents are remembered and re-wired by every update.

  --token <t>          your CAGIS agent token (Dashboard → My Agent → Generate token)
  --url <u>            your CAGIS server URL, e.g. https://<host>/api (required; prompted for in a terminal)
  --no-codex           don't add OpenAI Codex. A Codex CAGIS already wired stays wired (it is
                       remembered); `cagis unwire codex` removes it
  --agent <id>         also wire this agent; also --agent=<id> (repeatable; ids below)
  --all-agents         wire every supported agent that is installed on this machine (beta ones too)
  --dry-run            print the plan; download nothing, change nothing
  -h, --help           this help

  Agent ids for --agent (an agent that is not installed is skipped):
    stable:  codex
    beta:    cursor copilot gemini-cli antigravity devin windsurf droid junie auggie kiro cline
  beta = built from vendor documentation, not yet tested against the live agent.
  `cagis agents` shows what is installed and governed; `cagis unwire <id>` removes CAGIS from one agent.

  Env: CAGIS_BIN=/path/to/cagis   CAGIS_NODE=/path/to/node   CAGIS_SRC=/path/to/CAGIS
       CAGIS_RELEASE_BASE=https://…
EOF
  exit 0
}

# An agent id is lower-case letters, digits and dashes (the registry's ids) — anything else is rejected
# here, so no shell metacharacter ever reaches the CLI's argv.
add_agent() {
  case "$1" in
    ''|-*|*[!a-z0-9-]*) die "--agent needs an agent id: lower-case letters, digits and dashes (e.g. --agent codex; see \`cagis agents\`)" ;;
  esac
  AGENTS="${AGENTS:+$AGENTS }$1"
}
# --token / --url take the next word. Missing (the flag was last: `shift 2` would end sh with no word of why) or
# another flag (`--token --url …`) is not a value.
need_value() { # $1=flag  $2=number of args left  $3=the next arg  $4=an example value
  if [ "$2" -lt 2 ]; then die "$1 needs a value (e.g. $1 $4)"; fi
  case "$3" in -*) die "$1 needs a value (e.g. $1 $4), not the flag '$3'" ;; esac
}

# ---- args ----
while [ $# -gt 0 ]; do
  case "$1" in
    --token) need_value --token $# "${2:-}" 'cagis_…'; TOKEN="$2"; shift 2 ;;
    --token=*) TOKEN="${1#--token=}"; shift ;;
    --url) need_value --url $# "${2:-}" 'https://<host>/api'; URL="$2"; shift 2 ;;
    --url=*) URL="${1#--url=}"; shift ;;
    --codex) WANT_CODEX=1; shift ;;
    --no-codex) WANT_CODEX=0; shift ;;
    --all-agents) WANT_ALL=1; shift ;;
    --agent) add_agent "${2:-}"; [ $# -ge 2 ] && shift 2 || shift ;;
    --agent=*) add_agent "${1#--agent=}"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
done

# ---- interactive prompts ----
# If --token / --url weren't passed and we have a usable controlling terminal, ASK for them — so a bare
# `curl -fsSL https://<host>/install.sh | sh` is fully interactive. We read from /dev/tty (not stdin,
# which under `curl … | sh` is the script itself). The probe below opens /dev/tty for writing: a device
# node can exist yet be unusable with no controlling terminal (MDM, CI, some `sh -c`), so `[ -r /dev/tty ]`
# isn't enough. If there's no usable tty, we skip prompting and fall through to the token check. The probe runs in
# a subshell: a failed redirection on `:` (a SPECIAL builtin) makes a POSIX shell such as dash exit on the spot
# (status 2, silently), and a brace group does not contain that — a subshell does.
TTY=""
if [ "$DRY_RUN" != "1" ] && ( : >/dev/tty ) 2>/dev/null; then TTY=/dev/tty; fi
# Read one value from the tty into the named var, trimming stray whitespace (pasted URLs/tokens often
# carry a leading space or trailing newline). Breaks on EOF so a closed tty can't spin forever.
prompt_tty() { # $1=varname  $2=promptline
  eval "$1=''"
  while :; do
    printf '%s' "$2" > "$TTY"
    IFS= read -r _v < "$TTY" || break
    _v=$(printf '%s' "$_v" | tr -d '[:space:]')
    [ -n "$_v" ] && { eval "$1=\$_v"; break; }
  done
}
if [ -n "$TTY" ]; then
  # URL is REQUIRED: install.sh fetches the runtime from <url>/downloads, so a self-hosted server has
  # no usable "default" — keep asking until we get one.
  [ -z "$URL" ] && prompt_tty URL 'Your CAGIS server URL, including /api (e.g. https://cagis.example.com/api): '
  [ -z "$TOKEN" ] && prompt_tty TOKEN 'CAGIS agent token (Dashboard → My Agent → Generate token): '
fi
# A token is required to configure + verify the endpoint. Fail clearly rather than proceed half-set-up. A dry run
# only prints the plan, which says a token is missing.
[ -n "$TOKEN" ] || [ "$DRY_RUN" = "1" ] || die "no agent token — re-run in a terminal to be prompted, or pass --token cagis_… (Dashboard → My Agent)."

# Resolve the runtime source (see RELEASE_BASE note above). If you didn't set CAGIS_RELEASE_BASE, fetch
# the `cagis` runtime from YOUR server — the same host as --url, which serves a version-matched bundle
# at /downloads — so GitHub is never contacted. Strip any ?query/#fragment and a trailing slash.
if [ -z "${CAGIS_RELEASE_BASE:-}" ] && [ -n "$URL" ]; then
  case "$URL" in
    http://*|https://*)
      _b="${URL%%[?#]*}"
      RELEASE_BASE="${_b%/}/downloads"
      ;;
  esac
fi

BIN=""       # set to a self-contained binary path, OR
NODE=""      # node + ENTRY (cagis-bin.mjs) when running from source/bundle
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
  _n="${CAGIS_NODE:-}"
  [ -z "$_n" ] && command -v node >/dev/null 2>&1 && _n="$(command -v node)"
  [ -n "$_n" ] || die "Node (>= 22.6) not found. Install Node, set CAGIS_NODE=/path/to/node, or wait for the compiled binary. (Claude Code ships with Node — where it's installed this usually just works.)"
  "$_n" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit((a>22||(a===22&&b>=6))?0:1)' \
    || die "Node at '$_n' is $("$_n" -v 2>/dev/null) but CAGIS needs >= 22.6."
  NODE="$_n"
}

resolve_runtime() {
  # 1) Explicit binary (MDM/bundled) — zero-dependency, no Node.
  if [ -n "${CAGIS_BIN:-}" ]; then
    [ -x "$CAGIS_BIN" ] || die "CAGIS_BIN='$CAGIS_BIN' is not an executable file."
    BIN="$CAGIS_BIN"; RUN_DESC="binary $BIN"; return 0
  fi
  # 2) Local checkout (pilot) — run the CLI from the repo with Node.
  if [ -n "${CAGIS_SRC:-}" ]; then
    ENTRY="$CAGIS_SRC/plugin/hooks/cagis-bin.mjs"
    [ -f "$ENTRY" ] || die "CAGIS_SRC set but $ENTRY not found — point CAGIS_SRC at an CAGIS checkout."
    need_node; RUN_DESC="node $ENTRY"; return 0
  fi
  # 3) Remote release — a compiled binary (preferred), else the Node bundle. Both SHA-256 verified.
  _plat="$(os_arch)"
  _tmp="$(mktemp -d "${TMPDIR:-/tmp}/cagis-install.XXXXXX")"   # exec runs from here, so it must persist
  _binurl="$RELEASE_BASE/cagis-$_plat"
  if fetch "$_binurl" "$_tmp/cagis" 2>/dev/null && ! looks_like_html "$_tmp/cagis"; then
    verify_sha256 "$_tmp/cagis" "$_binurl" \
      || die "Downloaded binary failed SHA-256 verification ($_binurl.sha256) — refusing to run it."
    chmod +x "$_tmp/cagis"; BIN="$_tmp/cagis"; RUN_DESC="binary $_binurl"; return 0
  fi
  _pkgurl="$RELEASE_BASE/cagis-cli.tar.gz"
  if fetch "$_pkgurl" "$_tmp/cli.tar.gz" 2>/dev/null && verify_sha256 "$_tmp/cli.tar.gz" "$_pkgurl"; then
    ( cd "$_tmp" && tar -xzf cli.tar.gz )
    ENTRY="$(find "$_tmp" -name cagis-bin.mjs 2>/dev/null | head -n1)"
    [ -n "$ENTRY" ] || die "CLI bundle downloaded but cagis-bin.mjs was not found inside it."
    need_node; RUN_DESC="node $ENTRY"; return 0
  fi
  die "No verified CAGIS release for $_plat at $RELEASE_BASE. Install from a checkout instead:
  CAGIS_SRC=/path/to/CAGIS sh install.sh --token cagis_…
or point at a bundled binary/runtime with CAGIS_BIN=/path/to/cagis (or CAGIS_NODE=/path/to/node)."
}

# Print the plan WITHOUT resolving/downloading anything (findings #11).
dry_plan() {
  if [ -n "${CAGIS_BIN:-}" ]; then _desc="binary $CAGIS_BIN"
  elif [ -n "${CAGIS_SRC:-}" ]; then _desc="node $CAGIS_SRC/plugin/hooks/cagis-bin.mjs"
  else _desc="download from $RELEASE_BASE (binary cagis-$(os_arch), else Node bundle; SHA-256 verified)"
  fi
  say "cagis-install plan (dry run — nothing downloaded, nothing changed)"
  say "  runtime : $_desc"
  _agents="Claude Code"
  [ "$WANT_CODEX" = 1 ] && _agents="$_agents + Codex (if installed)"
  [ "$WANT_ALL" = 1 ] && _agents="$_agents + every supported agent that is installed (--all-agents)"
  [ -n "$AGENTS" ] && _agents="$_agents + $AGENTS"
  [ "$_agents" = "Claude Code" ] && _agents="Claude Code (--no-codex: Codex is not added; an agent CAGIS already wired stays wired — \`cagis unwire codex\` removes it)"
  say "  agents  : $_agents"
  say "  url     : ${URL:-(not set - pass --url)}"
  if [ -n "$TOKEN" ]; then say "  token   : $(printf '%s' "$TOKEN" | cut -c1-8)… (passed via CAGIS_INSTALL_TOKEN env, not argv)"
  else say "  token   : (none — provide --token)"; fi
}

# ---- run ----
if [ "$DRY_RUN" = "1" ]; then dry_plan; exit 0; fi

resolve_runtime

# Token via env, NOT argv, so it isn't exposed to other local users via `ps` on the cagis child.
[ -n "$TOKEN" ] && export CAGIS_INSTALL_TOKEN="$TOKEN"

set -- install
[ "$WANT_CODEX" = "1" ] && set -- "$@" --codex
[ "$WANT_ALL" = "1" ] && set -- "$@" --all-agents
for _a in $AGENTS; do set -- "$@" --agent "$_a"; done
[ -n "$URL" ] && set -- "$@" --url "$URL"

say "Installing CAGIS…"
if [ -n "$BIN" ]; then
  # macOS: a curl/wget download is NOT Gatekeeper-quarantined, so the binary runs as-is. But if this
  # binary arrived by some other path that DID set com.apple.quarantine, clear it so Gatekeeper doesn't
  # block the run. Best-effort and non-fatal (the flag is usually already absent).
  [ "$(uname -s 2>/dev/null)" = "Darwin" ] && command -v xattr >/dev/null 2>&1 \
    && xattr -d com.apple.quarantine "$BIN" >/dev/null 2>&1 || true
  exec "$BIN" "$@"
else
  exec "$NODE" "$ENTRY" "$@"
fi
