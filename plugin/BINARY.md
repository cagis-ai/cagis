# Reins — zero-dependency binary (killing the Node prerequisite)

**Status: BUILT and unit-tested; the only thing left is running the actual `bun --compile` on a CI
box (no Bun on the dev machine here) + a live Node-free smoke test before flipping the wiring
default.** This branch adds the multi-call dispatcher, converts all seven governance entrypoints to
importable guarded `main()`s (behavior-preserving — the full suite stays green and equivalence tests
prove `aireins hook <name>` is byte-identical to the direct hook), makes the settings/Codex wiring
binary-aware (opt-in, so Node installs are unchanged), and points `install.sh` at the binary when
published — so shipping it is a build+publish step, not more code.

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

## Entrypoint conversion — DONE in this branch

Each entrypoint is now *importable without side effects* (guarded `main()` + `export main`), so
`aireins-bin.mjs` can call them and Bun can embed them:

- `claude-approval-hook-v2.mjs` — ✅ exports `main` (already had the `isMain` guard).
- `aireins-prompt-hook.mjs`, `aireins-output-hook.mjs` — ✅ guarded `main().catch(...)`, export.
- `claude-notify-hook.mjs`, `aireins-session-end.mjs` — ✅ top-level flow moved into a guarded `main()`.
- `aireins-inventory.mjs` — ✅ the ~250-line SessionStart flow wrapped in `main()` (helpers stay at
  module scope); behavior identical for direct `node …`.
- `aireins-ask-mcp.mjs` — ✅ `readline` wiring moved into a guarded `main()` (`aireins mcp`).

Still a known limitation (documented, not blocking hooks): `aireins.mjs`'s `run(script, …)` verbs
(`scan`/`reveal`/`otel`/`sync`) still `spawn node <sibling>`, so those *manual CLI* verbs need Node
inside the binary today. The **auto-invoked governance path** (every hook + the MCP server + inline
`config`/`status`/`agents`/`install`) is fully embeddable and Node-free — which is what removes the
Node prerequisite for the endpoint. Converting those four verbs to static-import dispatch is a small
follow-up.

## Build

```bash
scripts/build-binary.sh            # needs Bun: https://bun.sh
# → dist/bin/aireins  (per-platform; build on/for each of darwin-arm64, darwin-x64, linux-x64, linux-arm64)
```

Publish the per-platform binaries at `${REINS_RELEASE_BASE}/bin/aireins-<os>-<arch>`; `install.sh`
downloads the one matching `uname`.

## Safety of the conversion

This touches the **security-critical approval gate** and six other governance hooks, so the changes
are strictly behavior-preserving for direct `node <file>` invocation: the guards are additive, the
existing suite stays green, and `plugin/hooks/aireins-bin.test.mjs` spawns `aireins hook <name>` and
asserts its stdout+exit code are **byte-identical** to running the hook directly (prompt, output,
session-end, and the approval gate under an offline auto-allow policy). The binary-mode wiring is
gated on `typeof Bun !== "undefined"`, so under plain Node every existing install is untouched.

Remaining before the wiring default flips from `node` to the binary: run `scripts/build-binary.sh`
on each target platform in CI (needs Bun), publish the SHA-256'd artifacts, and run one live smoke —
a compiled binary actually gating a command on a machine with **no Node at all**.
