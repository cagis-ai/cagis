# CAGIS — employee onboarding

CAGIS governs your AI coding agent (Claude Code and OpenAI Codex; eleven more agents in beta): native, policy-driven approval
for risky actions (allow / deny / ask — where `ask` defers to the agent's own permission prompt),
on-device behavioral threat detection, PII/secret DLP, and audit.

## Fastest path — one command

Paste the line your admin gave you (it includes your token). It puts `cagis` on your machine,
wires Claude Code (terminal **and** desktop) plus Codex if you have it, verifies your token, and
registers this laptop — nothing to hand-edit:

```bash
curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --url https://<your-cagis-host>/api --token cagis_xxxxxxxx
```

Add `--no-codex` if you don't use Codex (it skips adding Codex; if CAGIS already wired Codex on this laptop,
`cagis unwire codex` removes it). Using another agent too? Add `--agent <id>` for each one
(e.g. `--agent cursor`), or `--all-agents` for every supported agent on this laptop; later,
`cagis install --agent <id>` does the same. The ids, and which agents are still in beta (built from the
vendor's documentation, not yet tested against the live agent), are in the
[support matrix](../README.md#supported-agents). Then **restart Claude Code** (and any other agent you
wired). That's it — skip to step 4 to verify. The manual, step-by-step path below is for anyone who'd
rather install the plugin by hand.

## 1. Install the plugin

In Claude Code:

```
/plugin marketplace add cagis-ai/cagis
/plugin install cagis@cagis
```

## 2. Finish setup — `cagis install`

Run once in your **terminal** — this is the step that actually turns governance on:

```
cagis install
```

It:
- stages the `cagis` CLI on your PATH,
- **writes CAGIS' hooks into `~/.claude/settings.json`** — you never hand-edit that file, the command does it (and backs it up first),
- **disables the plugin's own hooks** so there's one source, no double-prompts,
- prompts for your **server URL** + **agent token** and verifies them against the server.

| Value | What to enter |
|-------|---------------|
| **CAGIS agent token** | Dashboard → **My Agent → Generate token** (starts `cagis_…`) |
| **CAGIS server URL** | Your own CAGIS server's API URL (e.g. `https://<your-cagis-host>/api`) |

> **Why not just the plugin?** Plugin-provided hooks run in the Claude Code **CLI** but **not** in the **desktop** app — only `~/.claude/settings.json` hooks do. `cagis install` writes them there, so approval + DLP work in **both**. It's idempotent — re-run it after any plugin update.
>
> `cagis: command not found`? Reopen Claude Code once (installing the plugin puts `cagis` on your PATH), then run it. To change the token/URL later: `cagis config` (or, for MDM/scripts, `cagis config --url … --token …`, or hand-write `~/.cagis/config.json`, chmod 600).

## 3. Restart Claude Code

Hooks + telemetry env are read at startup, so **quit and reopen Claude Code** once after installing.

## 4. Verify

```
cagis status
```

You should see your server URL, `agent token: set`, and (if your org enabled audit) `telemetry: on`.
Then a risky action (e.g. `git push`) should be handled per your org's policy — auto-allowed, auto-denied, or (for `ask`) surfaced as Claude Code's own permission prompt. The gate fails closed.
`cagis agents` lists the agents on this laptop and whether CAGIS governs each one (and, if not, why). On
an agent that cannot show a permission prompt, an `ask` is enforced as a deny.

## 5. Optional — meter your usage & cost (only if your org runs the LLM gateway)

The plugin above governs your agent's **actions**. Separately, your org may run the **CAGIS LLM
gateway** — a proxy in front of the model provider that meters token usage and spend **per person**
(and gives you provider failover + budget enforcement). If your admin has enabled it, point Claude
Code's model API at the gateway:

```
export ANTHROPIC_BASE_URL="https://<your-cagis-host>/llm"
export ANTHROPIC_API_KEY="cagis_xxx"     # your CAGIS agent token — the SAME one from step 1
```

Then restart Claude Code. Your admin may push these via MDM instead, so you may not need to do
anything. **Only set these if routing is enabled for your org** — otherwise Claude Code gets a
`cagis_routing_disabled` error. Not using the gateway? Your token counts are still metered via
telemetry; only per-user **cost** attribution needs the gateway.

## What CAGIS does once configured

- **Approval gating** — risky tool calls are auto-approved / auto-denied / sent for explicit approval (Claude Code's own prompt) per your org policy. Every decision is audited.
- **PII / DLP** — secrets in tool output are replaced with `CGS_…` tokens in what Claude reads (Claude Code ≥ 2.1.121; MCP tools on any version that supports `updatedMCPToolOutput`); the server only gets `{detector, count}`. Recover a value locally with `cagis reveal CGS_…`.
- **Audit** — if your org enables it, prompts/responses are captured (redacted) for review.
- **Usage & cost** — your token usage (and, via the gateway, your cost) is metered. **You can see your own** at the CAGIS dashboard → **My usage**.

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
| "CAGIS — setup needed" notification | Run `cagis config` (or set the token via `/plugin`). |
| `cagis: command not found` | Run `cagis install` (adds it to `~/.local/bin`; ensure that's on `PATH`). |
| `cagis status` shows old version | Re-run `cagis install` after a plugin update (it reads the real installed version). |
| Nothing happens on risky actions | Confirm `agent token: set` in `cagis status`; restart Claude Code. |
