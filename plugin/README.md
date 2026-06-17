# Reins plugin for Claude Code

One-command onboarding — **no editing `settings.json`, no copying files, no `claude mcp add`.**
Installing the plugin wires up everything and prompts you for your token + server URL (the
token is stored in your OS keychain). This is the path for non-technical teammates.

## What it installs
- **Approval gate** (PreToolUse hook) — routes consent for `Bash`/`Write`/`Edit`/`Task`/`WebFetch`/`mcp__*`
  through your org policy: auto-approve / auto-deny / **desktop dialog → Slack**.
- **`ask_human` tool** (MCP) — lets the agent ask you a free-form question; you answer at
  your desk or from Slack.
- **Notification hook** — a Slack heads-up whenever Claude is waiting on you.

## Install
1. In the Reins dashboard → **My Agent** → **Generate token** (copy the `aia_…` value).
2. In Claude Code, run these **one at a time** — paste the first, press Enter, wait for it to
   finish, then the second. (Pasting both together fails: the first command swallows the second.)
   ```
   /plugin marketplace add dinesh2648/AIReins
   /plugin install aireins@aireins
   ```
   **Local / pilot** — point the marketplace at the repo path instead:
   ```
   /plugin marketplace add /path/to/AIReins
   /plugin install aireins@aireins
   ```
3. When prompted (the form appears when the plugin is **enabled**), paste:
   - **Reins agent token** → your `aia_…` token
   - **Reins server URL** → pre-filled with the pilot URL; change it only if yours differs
4. Set your **Slack member ID** on **My Agent**, then restart Claude Code. Done.

> **Already on an older version?** Run `/plugin marketplace update`, then `/plugin update aireins`,
> then disable → re-enable the plugin to surface the prompt.

## How config works
The manifest declares `userConfig` with a **`sensitive` token field**, so Claude Code prompts
for it when the plugin is enabled and stores it in the OS keychain — exposed to the bundled
hook + MCP as `${user_config.agent_token}` / `${user_config.api_base}`. Nothing is written to
`settings.json`; policy is managed centrally in the dashboard.

**Fallback:** if you leave the token blank, the hook + MCP read `~/.aireins/config.json`
(`{ "token": "...", "apiBase": "..." }`) instead — useful for scripted/unattended setups, since
the CLI `claude plugin install` can't pre-fill `userConfig` (interactive `/plugin` only).

## Files
- `.claude-plugin/plugin.json` — manifest (hooks + mcpServers + userConfig, inline)
- `hooks/claude-approval-hook-v2.mjs` — PreToolUse approval gate
- `hooks/aireins-ask-mcp.mjs` — `ask_human` MCP server (stdio)
- `hooks/claude-notify-hook.mjs` — Notification → Slack
- `hooks/policy.json` — offline fallback rules

## Team rollout
Teammates install from GitHub: `/plugin marketplace add dinesh2648/AIReins`. To ship an update,
push to `main` and bump `version` in `plugin.json`; teammates run `/plugin marketplace update`
then `/plugin update aireins`.
