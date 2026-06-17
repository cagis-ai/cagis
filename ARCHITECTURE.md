# Architecture

## Goal

Let a human approve an AI agent's tool actions remotely (from a phone), starting with
**Claude Code → Slack**, designed to generalize across **agents** (Cursor, Codex,
headless SDK) and **messaging systems** (Slack, MS Teams, Telegram).

## Components

```
┌────────────────┐  PreToolUse hook (stdin JSON, blocks on stdout)
│  Claude Code    │──────────────────────────────────────────────┐
└────────────────┘                                                │
                                                                  ▼
                                                   ┌──────────────────────────┐
   other agents (Cursor / Codex / SDK) ───POST───▶ │  Approval Broker          │
                                                   │  ── server.ts (HTTP)       │
                                                   │  ── engine.ts (pending map)│
                                                   │  ── channels/ (adapters)   │
                                                   └─────────────┬──────────────┘
                                                                 │ Socket Mode (outbound WS)
                                                                 ▼
                                                      ┌────────────────────┐
                                                      │  Slack  ──push──▶ 📱 │
                                                      └────────────────────┘
```

- **Source adapter** (what's asking): a thin client that POSTs an approval request.
  `hooks/claude-approval-hook.mjs` is the reference. It blocks the agent until a
  decision returns.
- **Broker** (`src/`): the stable core.
  - `server.ts` — localhost HTTP API (`POST /v1/approvals`, `GET /healthz`).
  - `engine.ts` — keeps a map of pending requests, fans each out to all channels,
    resolves on the first human decision or on timeout.
  - `channels/` — `ChannelAdapter` implementations. Slack today.
- **Channel adapter** (where it's delivered): `present()` shows the request,
  `settle()` updates the UI when resolved. Buttons call back into `engine.resolve()`.

## Why these choices

| Decision | Rationale |
|---------|-----------|
| Claude Code **PreToolUse hook** | The supported pre-execution interception point in interactive mode. Returns `allow`/`deny`/`ask`; `allow` skips the terminal prompt entirely. Runs before permission rules. |
| **Slack Socket Mode** | Outbound WebSocket → no public endpoint, no ngrok, works behind NAT. Interactivity (buttons) arrives on the same socket. |
| **Local broker process** | Decouples the (fast, synchronous, per-tool) hook from the (stateful, long-lived) Slack connection. One Slack connection serves many agent sessions. |
| **Adapter interfaces** | Channels and sources are the two axes that will grow; everything else stays put. |
| Fail-safe defaults | Timeout → deny. Broker down → `ask` (normal local prompt), so the system degrades to today's behavior instead of blocking or over-permitting. |

## Request/response contract (`POST /v1/approvals`)

Request (from a source):
```jsonc
{
  "source": "claude-code",
  "session_id": "…", "cwd": "/path",
  "tool_name": "Bash",
  "summary": "Run a shell command",
  "subject": "touch /tmp/x",          // rendered as a code block in Slack
  "details": { "command": "touch /tmp/x" },
  "risk": "low|medium|high",
  "timeout_ms": 280000
}
```
Response (after the human/timeout decides — the connection is held open until then):
```json
{ "id": "ab12cd34", "decision": "allow", "reason": "...", "decided_by": "slack:dinesh", "decided_at": "..." }
```

## Claude Code hook contract (confirmed)

- Stdin: `{ session_id, cwd, tool_name, tool_input, hook_event_name, permission_mode }`.
- Stdout (exit 0):
  ```json
  { "hookSpecificOutput": { "hookEventName": "PreToolUse",
    "permissionDecision": "allow|deny|ask", "permissionDecisionReason": "…" } }
  ```
- `allow` → runs without the terminal prompt. `deny` → blocked, reason fed to the model.
  `ask` → falls through to the normal flow (local prompt / allowlist).
- Hooks run on **every** matched tool call, *before* permission rules — so the
  `matcher` in `settings.json` is the gate for what reaches Slack.

## Roadmap / extension points

### More messaging systems
Implement `ChannelAdapter` and register in `registry.ts`:
- **Telegram** — Bot API; `present()` = `sendMessage` with an inline keyboard;
  receive taps via `getUpdates` long-poll or webhook → `engine.resolve()`.
- **MS Teams** — Bot Framework / Adaptive Cards with `Action.Submit`; needs an
  endpoint (Azure Bot Service) or use incoming webhooks + a polling fallback.
The engine already broadcasts to all channels and accepts the first responder, so
multi-channel ("ping me on Slack *and* Telegram") works without engine changes.

### More agents
- **Headless / SDK agents**: use the Agent SDK `canUseTool` callback (or
  `--permission-prompt-tool` in print mode) instead of a hook — the callback body
  just POSTs to the same broker and returns `{behavior: "allow"|"deny"}`.
- **Cursor / Codex / generic CLIs**: wrap or hook their pre-exec step; reuse the same
  broker request shape. Set `source` so the Slack card shows which tool is asking.

### Nice-to-haves
- "Approve + remember" button → write an allow rule to `policy.json`.
- Per-source / per-risk routing (e.g. high-risk also needs a second approver).
- Audit log of every decision (who/when/what) to a file or DB.
- Replace in-memory pending map with Redis to survive broker restarts.
