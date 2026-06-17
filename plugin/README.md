# AiActions plugin for Claude Code

One-command onboarding — **no editing `settings.json`, no copying files, no `claude mcp add`.**
Installing the plugin wires up everything and prompts you for your token (stored in your
OS keychain). This is the path for non-technical teammates.

## What it installs
- **Approval gate** (PreToolUse hook) — routes consent for `Bash`/`Write`/`Edit`/`Task`/`WebFetch`/`mcp__*`
  through your org policy: auto-approve / auto-deny / **desktop dialog → Slack**.
- **`ask_human` tool** (MCP) — lets the agent ask you a free-form question; you answer at
  your desk or from Slack.
- **Notification hook** — a Slack heads-up whenever Claude is waiting on you.

## Install (3 steps)
1. In the AiActions dashboard → **My Agent** → **Generate token** (copy the `aia_…` value).
2. In Claude Code, run:
   ```
   /plugin marketplace add dinesh2648/AIReins     # GitHub (team rollout)
   /plugin install aiactions@aiactions
   ```
   **Local / pilot** (before the repo is on GitHub) — point the marketplace at the repo path instead:
   ```
   /plugin marketplace add /Users/kandakatladinesh/Documents/Personal/AiActions
   /plugin install aiactions@aiactions
   ```
3. When prompted, paste:
   - **AiActions agent token** → your `aia_…` token
   - **AiActions server URL** → e.g. `http://127.0.0.1:8091` (or your hosted URL)

   Then set your **Slack member ID** on **My Agent** and restart Claude Code. Done.

## How config works
The manifest declares `userConfig` with a **`sensitive` token field**, so Claude Code prompts
for it on install and stores it in the keychain — exposed to the bundled hook + MCP server as
`${user_config.agent_token}`. The server URL is `${user_config.api_base}`. Nothing is written
to `settings.json`; policy is managed centrally in the dashboard.

## Files
- `.claude-plugin/plugin.json` — manifest (hooks + mcpServers + userConfig, inline)
- `hooks/claude-approval-hook-v2.mjs` — PreToolUse approval gate
- `hooks/aiactions-ask-mcp.mjs` — `ask_human` MCP server (stdio)
- `hooks/claude-notify-hook.mjs` — Notification → Slack
- `hooks/policy.json` — offline fallback rules

## Team rollout
Push this repo to GitHub (`dinesh2648/AIReins`) so teammates can
`/plugin marketplace add dinesh2648/AIReins`. Until then, share the repo path for local installs.
