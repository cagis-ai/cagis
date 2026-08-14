# Reins — zero-dependency binary (killing the Node prerequisite)

**Status: SPEC + build tooling ready; the compiled artifact is a follow-up PR (see "Why this is its
own PR").** The one-command installer (`install.sh`) already *prefers* a published binary and only
falls back to Node — so the day the binary ships, the same `curl … | sh` line uses it with **no
user-facing change**.

## Why a binary at all

Claude Code and Codex invoke our governance hooks as `command: "node <path>"`. So a machine running
Reins needs a JavaScript runtime **for the hooks**, not just for the `aireins` CLI. Numbat ships one
static Go binary with zero dependencies; to match that friction level we compile the whole Reins
endpoint — CLI **and** every hook — into one self-contained executable, and reference *that* from
`settings.json` / Codex `hooks.json` instead of `node`.

> Note: where Claude Code CLI is installed via npm, Node is already on the box, so this is really
> about **desktop-only / Codex-only** endpoints and about removing "install Node first" as a step
> for non-technical users. `install.sh` already covers the has-Node case today.

## The design: one multi-call binary

Like `busybox`, a single `aireins` binary dispatches by subcommand. New entrypoint
`plugin/hooks/aireins-bin.mjs` **statically imports** every entrypoint's `main` (static imports are
what Bun's `--compile` embeds) and routes:

| Invocation | Runs |
|---|---|
| `aireins hook approval`   | `claude-approval-hook-v2.mjs` `main()` (PreToolUse gate) |
| `aireins hook prompt`     | `aireins-prompt-hook.mjs` (UserPromptSubmit DLP) |
| `aireins hook output`     | `aireins-output-hook.mjs` (PostToolUse DLP) |
| `aireins hook notify`     | `claude-notify-hook.mjs` |
| `aireins hook inventory`  | `aireins-inventory.mjs` (SessionStart) |
| `aireins hook session-end`| `aireins-session-end.mjs` |
| `aireins mcp`             | `aireins-ask-mcp.mjs` (long-running stdio MCP server) |
| `aireins config/status/agents/scan/reveal/install/…` | today's CLI |

`writeSettingsHooks()` and `wireCodex()` then emit `"<binary> hook approval"` (etc.) instead of
`"node <path>"` **only when installed from the binary** — the Node command stays the default, so
this is non-breaking for existing installs.

## The one blocker per entrypoint (mechanical, but it touches the gate)

To be *importable without side effects* (so `aireins-bin.mjs` can call their `main()` without them
running on import), each entrypoint needs the same guard the approval hook already has:

- `claude-approval-hook-v2.mjs` — ✅ already has `main()` + `isMain` guard; just needs `export main`.
- `aireins-prompt-hook.mjs`, `aireins-output-hook.mjs` — wrap the top-level `main().catch(...)` in
  the `isMain` guard; `export main`.
- `claude-notify-hook.mjs`, `aireins-session-end.mjs` — move the top-level IIFE into a `main()`;
  guard; export.
- `aireins-inventory.mjs` — the big one: ~250 lines currently execute at module top level; wrap the
  whole flow in `main()` and guard. Highest-care change.
- `aireins-ask-mcp.mjs` — move the top-level `readline` wiring into `main()`; guard; export.

Plus: replace `aireins.mjs`'s `run(script, args)` **path-spawns** with the static-import dispatch so
the compiled binary doesn't try to `spawn node <sibling>` (which won't exist next to a binary).

## Build

```bash
scripts/build-binary.sh            # needs Bun: https://bun.sh
# → dist/bin/aireins  (per-platform; build on/for each of darwin-arm64, darwin-x64, linux-x64, linux-arm64)
```

Publish the per-platform binaries at `${REINS_RELEASE_BASE}/bin/aireins-<os>-<arch>`; `install.sh`
downloads the one matching `uname`.

## Why this is its own PR

This converts the **security-critical approval gate** and six other governance hooks. Per this
repo's hard-won rule — *always run the adversarial review before merging gate code; rushing the
approval hook once put a HIGH-severity ReDoS on `main`* — the conversion ships on its own branch,
gets its own adversarial review, is built with a real `bun --compile`, and passes a **live smoke
test** (a compiled binary actually gates a `curl … | sh` on a Node-free machine) before the wiring
is flipped from `node` to the binary. Everything around it — the one-command flow, Codex
auto-wiring, inline token, self-verify — ships now and is Node-compatible in the meantime.
