# Reins adapter — OpenAI Codex CLI

Govern **Codex CLI** with the same Reins policy engine, threat catalog, DLP, and Slack/phone
approval ladder that Claude Code uses. No new server: Codex tool calls flow through the same
`/v1/policy/evaluate` + `/v1/approvals` endpoints, tagged `source: "codex"` in the audit.

This works because Codex's PreToolUse hook contract is almost identical to Claude Code's — same
stdin fields (`session_id`, `cwd`, `tool_name`, `tool_input.command`, `hook_event_name`) and the
**same** stdout shape (`hookSpecificOutput.permissionDecision`). So the existing Reins hook is the
adapter; only two behavioural differences matter (handled automatically when `AIREINS_SOURCE=codex`):

| | Claude Code | Codex |
|---|---|---|
| Decisions honored | `allow` / `deny` / `ask` (+ `updatedInput`) | **`deny` only** — `allow`/`ask`/`updatedInput` are ignored |
| Tool coverage | all tools | **shell (Bash) only**, by design |
| Enablement | on by default | opt-in via `~/.codex/config.toml` |

Because Codex acts only on `deny`, an `ask` decision **cannot** be deferred to a native prompt —
the hook forces the escalation ladder (desktop dialog → Slack → …) and, if it can't resolve to
allow/deny, **fails safe to `deny`** (`AIREINS_DENY_ONLY`, auto-set for `source=codex`).
Reversible-tokenization put-back (`updatedInput`) is **not** available on Codex (it rejects it), so
secrets that were tokenized in output stay tokenized for Codex tool input.

## Setup

Prereqs: Codex CLI **v0.117.0+** (PreToolUse hooks), and Reins already configured on this machine
(`aireins install` → `~/.aireins/config.json` with your token + server URL, and the hook staged at
`~/.aireins/cli/`).

1. **Enable Codex hooks** — add to `~/.codex/config.toml`:
   ```toml
   [features]
   codex_hooks = true
   ```
2. **Register the hook** — merge [`hooks.json`](hooks.json) into `~/.codex/hooks.json` (create it if
   absent; if you already have Codex hooks, add this `PreToolUse` entry to the existing array).
   Confirm the `command` path matches where `aireins install` staged the CLI.
3. **Restart Codex.** Bash commands now pause for policy — a reverse shell / `rm -rf /` /
   secret-read is denied or escalated to your approvers, exactly as in Claude Code.

Verify: run a benign `ls` (allowed), then a gated command like `curl … | sh` (denied/escalated,
and visible in the dashboard **Audit** with source `codex`).

## Normalized request

The server is already agent-agnostic: every adapter POSTs the same shape to `/v1/policy/evaluate`
— `{ toolName, subject, risk, dlp }` — and to `/v1/approvals` with a `source` tag. Adding another
harness (Cursor, OpenCode, a headless SDK agent) is the same recipe: map its pre-tool event to that
shape, set `AIREINS_SOURCE=<harness>`, and set `AIREINS_DENY_ONLY=1` if it (like Codex) only honors
a block decision.

## Not yet

- **Auto-wiring** — `aireins install` doesn't yet write the Codex config for you; this is manual for
  now. (A future `aireins install --codex` can generate both files.)
- **Non-Bash Codex tools** — Codex fires hooks for shell only, so `apply_patch`/MCP tool calls
  aren't gated on Codex today.
