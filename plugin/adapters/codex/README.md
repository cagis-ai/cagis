# CAGIS adapter — OpenAI Codex CLI

Govern **Codex CLI** with the same CAGIS policy engine, behavioral threat catalog (60 rules +
multi-step chain detection + shell-AST de-obfuscation, enforced on-device), and DLP tokenization
that Claude Code uses. No new server: Codex tool calls flow through the same
`/v1/policy/evaluate` endpoint, tagged `source: "codex"` in the audit.

This works because Codex's PreToolUse hook contract is almost identical to Claude Code's — same
stdin fields (`session_id`, `cwd`, `tool_name`, `tool_input.command`, `hook_event_name`) and the
**same** stdout shape (`hookSpecificOutput.permissionDecision`). So the existing CAGIS hook is the
adapter; only two behavioural differences matter (handled automatically when `CAGIS_SOURCE=codex`):

| | Claude Code | Codex |
|---|---|---|
| Decisions honored | `allow` / `deny` / `ask` (+ `updatedInput`) | **`deny` only** — `allow`/`ask`/`updatedInput` are ignored |
| Tool coverage | all tools | **shell (Bash) only**, by design |
| Enablement | on by default | opt-in via `~/.codex/config.toml` |

Because Codex acts only on `deny`, an `ask` decision **cannot** be deferred to Codex's own native
permission prompt the way it is on Claude Code — so the gate **fails closed** and turns any
unresolved `ask` into `deny` (`CAGIS_DENY_ONLY`, auto-set for `source=codex`).
Reversible-tokenization put-back (`updatedInput`) is **not** available on Codex (it rejects it), so
secrets that were tokenized in output stay tokenized for Codex tool input.

## Setup

Prereq: Codex CLI **v0.117.0+** (PreToolUse hooks).

**One command (recommended)** — wires Codex *and* Claude Code (CLI + desktop) in one pass:

```bash
curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --url https://<your-cagis-host>/api --token cagis_xxxxxxxx     # --codex is on by default
```

Or, if CAGIS is already installed, add Codex to the existing setup:

```bash
cagis install --codex
```

Either writes both files for you (backing up any existing ones): sets `codex_hooks = true` in
`~/.codex/config.toml` and adds the CAGIS `PreToolUse` entry to `~/.codex/hooks.json`, pointing at
the staged entrypoint (`~/.cagis/cli/cagis-bin.mjs hook approval`) with `CAGIS_SOURCE=codex`. Then
**restart Codex.**

**Manual** (if you'd rather not run the installer): enable `[features] codex_hooks = true` in
`~/.codex/config.toml`, then merge [`hooks.json`](hooks.json) into `~/.codex/hooks.json` (create it
if absent; if you already have Codex hooks, append this `PreToolUse` entry to the existing array).

Verify: run a benign `ls` (allowed), then a gated command like `curl … | sh` (denied, and
visible in the dashboard **Audit** with source `codex`). `cagis agents` should now show
`codex … governed`.

## Normalized request

The server is already agent-agnostic: every adapter POSTs the same shape to `/v1/policy/evaluate`
— `{ source, toolName, subject, risk, dlp }` — which returns the decision and records the audit.
Adding another harness (Cursor, OpenCode, a headless SDK agent) is the same recipe: map its
pre-tool event to that shape, set `CAGIS_SOURCE=<harness>`, and set `CAGIS_DENY_ONLY=1` if it
(like Codex) only honors a block decision.

## Not yet

- **Non-Bash Codex tools** — Codex fires hooks for shell only, so `apply_patch`/MCP tool calls
  aren't gated on Codex today.
