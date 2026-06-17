# AiActions cutover — lean broker (:8787) → platform (:8091 API / :8090 web)

Do this as **one deliberate session**, NOT while an AI agent is mid-task (step 4 gates the
agent's own tool calls). The new stack already has parity: auth, orgs, users, policy
(+evaluate), channels, approvals (+dashboard decide), `/v1/*` gateway, Slack engine
(dormant), onboarding — all verified. The v2 hook (`hooks/claude-approval-hook-v2.mjs`)
is verified against `/v1/policy/evaluate` + `/v1/approvals`.

## 1. Build both apps
```
cd /Users/kandakatladinesh/Documents/Personal/AiActions/platform
npm --workspace @aiactions/api run build
npm --workspace @aiactions/web run build
```

## 2. Stop the dev/session servers
Stop any `next dev` / `node dist/main.js` started during development so the launchd
agents own :8091 and :8090 (kill by PID, not by port — Colima also listens on some).

## 3. Make API + web durable (launchd)
```
cp platform/deploy/com.aiactions.api.plist ~/Library/LaunchAgents/
cp platform/deploy/com.aiactions.web.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.aiactions.api.plist   # API :8091, ENABLE_SLACK_DELIVERY=1
launchctl load ~/Library/LaunchAgents/com.aiactions.web.plist   # web :8090 (next start)
```
The API plist sets `ENABLE_SLACK_DELIVERY=1`, so the new Slack socket starts here — which
is why the lean broker must be stopped first (step 5) to avoid two sockets on one app token.

## 4. Point laptops at the new gateway
Each employee: open **My Agent** → **Generate token** → copy. Then merge into
`~/.claude/settings.json` (the screen shows this filled in):
```jsonc
{
  "disableAllHooks": false,            // LOCK THE GATE ON — do this last
  "env": {
    "AIACTIONS_POLICY_URL": "http://127.0.0.1:8091/v1/policy/evaluate",
    "AIACTIONS_APPROVALS_URL": "http://127.0.0.1:8091/v1/approvals",
    "AIACTIONS_TOKEN": "<agent token from My Agent>",
    "AIACTIONS_FAIL_MODE": "deny"
  },
  "hooks": {
    "PreToolUse": [{ "matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|Task|mcp__.*",
      "hooks": [{ "type": "command", "command": "node ~/.aiactions/claude-approval-hook-v2.mjs" }] }]
  }
}
```
Copy `hooks/claude-approval-hook-v2.mjs` to `~/.aiactions/`, then restart Claude Code.

## 5. Retire the lean broker
```
launchctl unload ~/Library/LaunchAgents/com.aiactions.broker.plist
```

## 6. Verify
- Dashboard loads at http://localhost:8090, login works.
- Trigger a gated tool in Claude Code → local dialog → (timeout) → Slack DM with
  Approve/Deny → tap → tool proceeds. Decision shows in **Audit**.

## Rollback
Unload the new agents, `launchctl load` the lean broker, revert `settings.json`
(`disableAllHooks: true` or point the hook back at the old `:8787` broker).
