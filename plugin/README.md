# CAGIS plugin for Claude Code

**One command — for a non-technical teammate on a fresh machine:**

```bash
curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --url https://<your-cagis-host>/api --token cagis_xxxxxxxx
```

That runs [`install.sh`](install.sh): stages the `cagis` CLI, wires Claude Code (terminal +
desktop) and — unless `--no-codex` — OpenAI Codex, sets + verifies your token, and registers the
endpoint. Uses a compiled binary if your server publishes one (see [BINARY.md](BINARY.md));
otherwise it runs on Node.js 22.6 or newer. Admins/MDM: pass `--token`/`--url` for a fully
non-interactive install.

The rest of this doc covers the **Claude Code plugin** path (`/plugin install`) — an alternative
way to get the same code onto the machine; `cagis install` then turns governance on.

Scope: **Security, Governance, and Cost.**

## What it installs
- **Approval gate** (PreToolUse hook) — routes each risky `Bash`/`Write`/`Edit`/`Task`/`WebFetch`/`mcp__*`
  through your org policy and enforces the decision: **auto-approve** (safe by policy),
  **auto-deny** (blocked), or **explicit approval** (deferred to Claude Code's own permission
  prompt — the platform-native consent). On-device behavioral threat detection (a 60-rule
  catalog + multi-step chain detection + shell-AST de-obfuscation) runs locally as
  defense-in-depth, and works offline via `policy.json`. Every decision is audited.
- **DLP** — PII/secret detection on prompts and tool output, with reversible tokenization.
- **Inventory / usage** — SessionStart sync for asset inventory and usage/cost metering.

No Slack/Teams escalation, no custom dialog, and no `ask_human` MCP — approval relies on the
platform's native consent, which keeps the endpoint fast and the footprint small.

## Install
1. In the CAGIS dashboard → **My Agent** → **Generate token** (copy the `cagis_…` value).
2. In Claude Code, run these **one at a time** — paste the first, press Enter, wait for it to
   finish, then the second. (Pasting both together fails: the first command swallows the second.)
   ```
   /plugin marketplace add cagis-ai/cagis
   /plugin install cagis@cagis
   ```
   **Local checkout** — point the marketplace at the repo path instead:
   ```
   /plugin marketplace add /path/to/CAGIS
   /plugin install cagis@cagis
   ```
3. Reopen Claude Code (installing the plugin puts the `cagis` CLI on your PATH), then run this in
   a **terminal** — it is the step that actually turns governance on:
   ```
   cagis install
   ```
   It asks for your **server URL** (your own server's API URL, e.g. `https://<your-cagis-host>/api`)
   and **agent token** (`cagis_…`), verifies them against the server, and writes the hooks into
   `~/.claude/settings.json`. For MDM or scripts: `cagis install --url … --token …`.
4. Restart Claude Code. Done.

> **Already on an older version?** Run `/plugin marketplace update`, then `/plugin update cagis`,
> then `cagis install` again (it is idempotent).

## How config works
The server URL and token live in `~/.cagis/config.json` (`{ "token": "...", "apiBase": "..." }`,
mode 600), written by `cagis install` / `cagis config`. Environment variables `CAGIS_TOKEN` and
`CAGIS_API_BASE` override it. `cagis install` writes the hooks into `~/.claude/settings.json` and
disables the plugin's own copies, so there is one hook source and the hooks also run in the desktop
app. Policy is managed centrally in the dashboard.

## Files
- `.claude-plugin/plugin.json` — manifest (hooks, inline)
- `hooks/cagis-bin.mjs` — the single entrypoint; every hook/CLI runs via `cagis-bin.mjs <verb>`
- `hooks/claude-approval-hook-v2.mjs` — PreToolUse approval gate logic (native-only: allow/deny/ask), dispatched by `cagis-bin.mjs hook approval`
- `hooks/cagis-prompt-hook.mjs` / `cagis-output-hook.mjs` — DLP on prompts / tool output
- `hooks/threats.mjs` / `chains.mjs` / `shell-ast.mjs` / `detectors.mjs` — on-device threat catalog (60 rules), chain + shell-AST detection, DLP detectors
- `hooks/log.mjs` — local structured audit log (`~/.cagis/logs/cagis.log`)
- `hooks/policy.json` — offline fallback rules

## Team rollout
Teammates install from GitHub: `/plugin marketplace add cagis-ai/cagis`. To ship an update,
push to `main` and bump `version` in `plugin.json`; teammates run `/plugin marketplace update`
then `/plugin update cagis`.
