# AiActions — approve AI agent actions from your phone

When Claude Code (or another AI agent) needs permission to run a tool, this routes
the prompt to **Slack** so you can tap **Approve / Deny** from your phone — no need
to be at the laptop. Built to extend to other agents (Cursor, Codex, …) and other
messaging systems (MS Teams, Telegram, …).

```
Claude Code ──PreToolUse hook (blocks)──▶ hook ──HTTP (localhost)──▶ Broker
   Broker ──Slack Socket Mode (outbound WS)──▶ Slack ──push──▶ 📱 you
   tap ✅/⛔ ──▶ Slack ──WS──▶ Broker resolves ──▶ hook returns allow/deny ──▶ Claude continues
```

Why Socket Mode: the broker connects **outbound** to Slack, so there's **no public
URL / ngrok** to run. It works from your laptop behind NAT.

---

## 1. Create the Slack app (5 min)

1. Go to <https://api.slack.com/apps> → **Create New App** → **From a manifest** →
   paste [`slack-app-manifest.yaml`](slack-app-manifest.yaml).
2. **Basic Information → App-Level Tokens → Generate Token** with scope
   `connections:write`. Copy the `xapp-…` → this is `SLACK_APP_TOKEN`.
3. **OAuth & Permissions → Install to Workspace**. Copy the **Bot User OAuth Token**
   `xoxb-…` → this is `SLACK_BOT_TOKEN`.
4. Pick a delivery target:
   - **DM (recommended — best mobile push):** open a DM with the *AI Approvals* bot,
     then get **your** member id (your profile → ⋯ → *Copy member ID*, looks like
     `U01ABC…`) → `SLACK_DM_USER_ID`.
   - **Channel:** invite the bot to a channel (`/invite @AI Approvals`) and copy the
     channel id → `SLACK_CHANNEL_ID`.

## 2. Configure & run the broker

```bash
cd /Users/kandakatladinesh/Documents/Personal/AiActions
npm install
cp .env.example .env        # then fill in the Slack tokens + target + BROKER_TOKEN
npm start
```

You should see `slack: connected (socket mode)` and `broker listening on
http://127.0.0.1:8787`. Keep this running (a terminal tab, `pm2`, or a launchd/login
item — see ARCHITECTURE.md).

## 3. Wire up the Claude Code hook

```bash
cp hooks/policy.example.json hooks/policy.json   # local fast-path allow/deny rules
```

Merge the `hooks` block from [`config/claude-settings.snippet.json`](config/claude-settings.snippet.json)
into your **`~/.claude/settings.json`** (applies to all sessions) or a project's
`.claude/settings.json`. Set the env so the hook can reach the broker — either in the
snippet's shell or your shell profile:

```bash
export AIACTIONS_BROKER_TOKEN="<same as BROKER_TOKEN in .env>"
export AIACTIONS_FAIL_MODE="ask"   # if broker is down, fall back to a normal local prompt
```

Restart Claude Code. Now when it tries to run `Bash`/`Write`/`Edit`/`WebFetch`
(the matcher in the snippet), you get a Slack message with Approve/Deny.

## 4. Try it

In Claude Code, ask it to run something that isn't auto-allowed, e.g.
`run "touch /tmp/aiactions_test"`. Your phone buzzes; tap **Approve**; the command runs.

---

## How decisions are made

| Stage | Where | Behavior |
|------|-------|----------|
| Fast-path allow/deny | `hooks/policy.json` | known-safe cmds (`git status`, `ls`) auto-allow; known-dangerous auto-deny. No Slack round-trip. |
| Human approval | Slack | everything else → tap on your phone. |
| Timeout | broker | no response in `DEFAULT_TIMEOUT_MS` → **deny**. |
| Broker down | hook | `AIACTIONS_FAIL_MODE`: `ask` (normal local prompt, default) / `deny` / `allow`. |

The matcher in `settings.json` controls **which tools even reach the hook** — keep
read-only tools (`Read`, `Grep`, `Glob`) out of it so they never prompt.

## Security notes

- Broker binds to `127.0.0.1` only; set `BROKER_TOKEN` so only your hook can post.
- Approving arbitrary `Bash` from a phone is powerful — the Slack card shows the exact
  command, working dir, and a risk flag so you can decide informed. Tune `policy.json`.
- Tokens live in `.env` (gitignored). Treat `xoxb-`/`xapp-` like passwords.

## Extending it

- **New messaging system** (Teams/Telegram): implement `ChannelAdapter`
  (`src/channels/*.ts`) and register it in `src/channels/registry.ts`.
- **New agent** (Cursor/Codex/headless): anything that can run a pre-exec hook or
  shell wrapper just needs to POST to `http://127.0.0.1:8787/v1/approvals`. The hook
  in `hooks/` is the reference client.

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the full design and roadmap.
