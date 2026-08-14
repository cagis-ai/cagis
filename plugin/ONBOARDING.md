# Reins — employee onboarding

Reins governs your AI coding agent (Claude Code, and OpenAI Codex): human approval for risky
actions, PII/secret DLP, and audit.

## Fastest path — one command

Paste the line your admin gave you (it includes your token). It puts `aireins` on your machine,
wires Claude Code (terminal **and** desktop) plus Codex, verifies your token, and registers this
laptop — nothing to hand-edit:

```bash
curl -fsSL https://get.reins.sh | sh -s -- --token aia_xxxxxxxx
```

Add `--no-codex` if you don't use Codex. Then **restart Claude Code**. That's it — skip to step 4 to
verify. The manual, step-by-step path below is for anyone who'd rather install the plugin by hand.

## 1. Install the plugin

In Claude Code:

```
/plugin marketplace add dinesh2648/AIReins
/plugin install aireins@aireins
```

## 2. Finish setup — `aireins install`

Run once in your **terminal** — this is the step that actually turns governance on:

```
aireins install
```

It:
- stages the `aireins` CLI on your PATH,
- **writes Reins' hooks into `~/.claude/settings.json`** — you never hand-edit that file, the command does it (and backs it up first),
- **disables the plugin's own hooks** so there's one source, no double-prompts,
- prompts for your **server URL** + **agent token** and verifies them against the server.

| Value | What to enter |
|-------|---------------|
| **Reins agent token** | Dashboard → **My Agent → Generate token** (starts `aia_…`) |
| **Reins server URL** | Your org's URL (e.g. `https://…/aireins/api`) — usually pre-filled |

> **Why not just the plugin?** Plugin-provided hooks run in the Claude Code **CLI** but **not** in the **desktop** app — only `~/.claude/settings.json` hooks do. `aireins install` writes them there, so approval + DLP work in **both**. It's idempotent — re-run it after any plugin update.
>
> `aireins: command not found`? Reopen Claude Code once (installing the plugin puts `aireins` on your PATH), then run it. To change the token/URL later: `aireins config` (or, for MDM/scripts, `aireins config --url … --token …`, or hand-write `~/.aireins/config.json`, chmod 600).

## 3. Restart Claude Code

Hooks + telemetry env are read at startup, so **quit and reopen Claude Code** once after installing.

## 4. Verify

```
aireins status
```

You should see your server URL, `agent token: set`, and (if your org enabled audit) `telemetry: on`.
Then a risky action (e.g. `git push`) should route to your approver per your org's policy.

## 5. Optional — meter your usage & cost (only if your org runs the LLM gateway)

The plugin above governs your agent's **actions**. Separately, your org may run the **Reins LLM
gateway** — a proxy in front of the model provider that meters token usage and spend **per person**
(and gives you provider failover + budget enforcement). If your admin has enabled it, point Claude
Code's model API at the gateway:

```
export ANTHROPIC_BASE_URL="https://your-org/aireins/llm"
export ANTHROPIC_API_KEY="aia_xxx"     # your Reins agent token — the SAME one from step 1
```

Then restart Claude Code. Your admin may push these via MDM instead, so you may not need to do
anything. **Only set these if routing is enabled for your org** — otherwise Claude Code gets a
`reins_routing_disabled` error. Not using the gateway? Your token counts are still metered via
telemetry; only per-user **cost** attribution needs the gateway.

## What Reins does once configured

- **Approval gating** — risky tool calls are auto-approved / auto-denied / sent for explicit approval (Claude Code's own prompt) per your org policy. Every decision is audited.
- **PII / DLP** — secrets in tool output are tokenized (`RNS_…`) before the model/server see them; recover locally with `aireins reveal RNS_…`.
- **Audit** — if your org enables it, prompts/responses are captured (redacted) for review.
- **Usage & cost** — your token usage (and, via the gateway, your cost) is metered. **You can see your own** at the Reins dashboard → **My usage**.

Everything is gated by your org's capability + plan settings; an admin controls what's on.

## Transparency — what your admins can see

Your organization's admins (and, if you're on a team, your **team lead**) can see your individual
usage — tokens, estimated cost, and Claude Code activity — for **cost management and enablement,
not performance ranking**. You can see exactly the same numbers about yourself at **Dashboard →
My usage**. Team-level and org-level views are the default; individual figures are never presented
as a productivity score, and teams smaller than 3 people are hidden entirely (k-anonymity).

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Reins — setup needed" notification | Run `aireins config` (or set the token via `/plugin`). |
| `aireins: command not found` | Run `aireins install` (adds it to `~/.local/bin`; ensure that's on `PATH`). |
| `aireins status` shows old version | Re-run `aireins install` after a plugin update (it reads the real installed version). |
| Nothing happens on risky actions | Confirm `agent token: set` in `aireins status`; restart Claude Code. |
