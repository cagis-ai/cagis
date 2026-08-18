# Reins plugin for Claude Code

**One command — for a non-technical teammate on a fresh machine:**

```bash
curl -fsSL https://get.reins.sh | sh -s -- --token aia_xxxxxxxx
```

That runs [`install.sh`](install.sh): stages the `aireins` CLI, wires Claude Code (terminal +
desktop) and — unless `--no-codex` — OpenAI Codex, sets + verifies your token, and registers the
endpoint. Prefers a zero-dependency binary (see [BINARY.md](BINARY.md)); falls back to Node, which
Claude Code already ships. Admins/MDM: pass `--token`/`--url` for a fully non-interactive install.

The rest of this doc covers the **Claude Code plugin** path (`/plugin install`) — an alternative
that wires the same governance and stores the token in your OS keychain.

Scope: **Security, Governance, and Cost.**

## What it installs
- **Approval gate** (PreToolUse hook) — routes each risky `Bash`/`Write`/`Edit`/`Task`/`WebFetch`/`mcp__*`
  through your org policy and enforces the decision: **auto-approve** (safe by policy),
  **auto-deny** (blocked), or **explicit approval** (deferred to Claude Code's own permission
  prompt — the platform-native consent). Every decision is audited.
- **DLP** — PII/secret detection on prompts and tool output, with reversible tokenization.
- **Inventory / usage** — SessionStart sync for asset inventory and usage/cost metering.

No Slack/Teams escalation, no custom dialog, and no `ask_human` MCP — approval relies on the
platform's native consent, which keeps the endpoint fast and the footprint small.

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
4. Restart Claude Code. Done.

> **Already on an older version?** Run `/plugin marketplace update`, then `/plugin update aireins`,
> then disable → re-enable the plugin to surface the prompt.

## How config works
The manifest declares `userConfig` with a **`sensitive` token field**, so Claude Code prompts
for it when the plugin is enabled and stores it in the OS keychain — exposed to the bundled
hooks as `${user_config.agent_token}` / `${user_config.api_base}`. Nothing is written to
`settings.json`; policy is managed centrally in the dashboard.

**Fallback:** if you leave the token blank, the hooks read `~/.aireins/config.json`
(`{ "token": "...", "apiBase": "..." }`) instead — useful for scripted/unattended setups, since
the CLI `claude plugin install` can't pre-fill `userConfig` (interactive `/plugin` only).

## Files
- `.claude-plugin/plugin.json` — manifest (hooks + userConfig, inline)
- `hooks/aireins-bin.mjs` — the single entrypoint; every hook/CLI runs via `aireins-bin.mjs <verb>`
- `hooks/claude-approval-hook-v2.mjs` — PreToolUse approval gate logic (native-only: allow/deny/ask), dispatched by `aireins-bin.mjs hook approval`
- `hooks/aireins-prompt-hook.mjs` / `aireins-output-hook.mjs` — DLP on prompts / tool output
- `hooks/log.mjs` — local structured audit log (`~/.aireins/logs/aireins.log`)
- `hooks/policy.json` — offline fallback rules

## Team rollout
Teammates install from GitHub: `/plugin marketplace add dinesh2648/AIReins`. To ship an update,
push to `main` and bump `version` in `plugin.json`; teammates run `/plugin marketplace update`
then `/plugin update aireins`.
