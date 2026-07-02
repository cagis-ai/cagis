# Reins — tenant setup runbook (onboarding a customer org)

Step-by-step to stand up a new tenant (e.g. AstroLabs) and enable governance for its people.
Audience: **tenant admin** (org creation needs **super-admin**). Each step names the dashboard page.

## 0. Prerequisites
- Server deployed + healthy (`…/aireins/api/healthz` → ok); see `platform/deploy/deploy-staging.sh`.
- Slack delivery configured server-side (`ENABLE_SLACK_DELIVERY` + bot creds in `apps/api/.env`).
- For hosted-surface preventive governance: the MCP gateway live behind nginx at `/aireins/mcp`
  (see `platform/services/mcp-gateway/README.md`).

## 1. Create the tenant org  *(super-admin → Tenants)*
Create the org, then create its first **tenant_admin** user. Hand that admin their login. Everything
below is done by the tenant_admin.

## 2. Pick the plan tier  *(Dashboard → settings; `PUT /org/plan`)*
- **Team** — approval gating + DLP + the core dashboards.
- **Enterprise** — additionally unlocks the Analytics + Compliance connectors and the **Adoption /
  Activity / Org governance / Hosted governance** dashboards (claude.ai/Chat/Cowork visibility).
Set **Enterprise** if you want hosted-surface visibility; otherwise Team.

## 3. Org capabilities  *(Policy page; `GET/PUT /org/capabilities`)*
Toggle org-wide (absent = on): `gate` (approvals), `dlp`, `audit` (OTEL raw-body), `ask`
(ask_human), `inventory`, `forensics` (retain redacted flagged bodies), `hosted_visibility`
(Compliance ingestion). Leave defaults on unless the customer opts out.

## 4. Notification channels  *(Integrations)*
Connect **Slack** at minimum (the approval + ask_human delivery path). Optional: Telegram, Teams,
Twilio/voice. Each employee also sets their own Slack member ID (step 7 / My Agent).

## 5. Policy  *(Policy page)*
- **Risk auto-decisions** (`PUT /policy/risk`): `low→allow`, `medium→ask`, `high→ask` is a sensible
  start. Tune per appetite.
- **Rules** (`POST /policy/rules`): per tool/subject overrides, evaluated top-down.
- **Command permissions** (`/org/permissions`): the **Auto-allow / Always-ask / Hard-deny** lists
  synced to every employee's Claude Code. 66 read-only defaults ship out of the box; add your
  hard-deny set (e.g. `Bash(rm -rf:*)`, `Bash(sudo:*)`, `Bash(git push --force:*)`).
- **Default effect** (`PUT /policy/default`) + **On-timeout** (`PUT /policy/timeout`): pick what
  happens when nobody responds — `ask` (defer to the AI tool's native prompt), `deny` (fail-closed),
  or `allow`. Recommend `ask` for usability, `deny` for high-security.

- **Enforcement mode** (`PUT /policy/approval-mode`; Policy page): **Approvals ladder** (default —
  `ask` runs the Reins dialog → channel escalation) or **Guardrails** (`ask` defers to the AI tool's
  **own** permission prompt — no dialog, no messenger). Deny/allow are enforced identically in both.
  Pick **Guardrails** for orgs that just want policy guardrails without human-approval routing — it
  drops the notification-channel setup (§4/§7) and the escalation ladder (§6) for employees.

## 6. Escalation ladder  *(Policy → escalation; `PUT /policy/escalation`)*  *(Approvals mode only)*
Ordered `[{channel, windowSec}]`, e.g. `[{dialog,60},{slack,480}]`. The **dialog** rung runs locally
(desktop popup); remote rungs (slack/voice/…) are walked server-side. **Keep dialog + remote total
≤ ~590s** (Claude Code's PreToolUse hook ceiling is 600s) or the tail rungs get truncated. Hosted
surfaces (claude.ai/Cowork) use a short window (~45s) regardless — see step 9. *(Ignored in Guardrails mode.)*

## 7. Add employees  *(Team)*
For each person: create the user (username, email, role member/tenant_admin), and have them set their
**Slack member ID** + generate an **agent token** on **My Agent**. Per-user capability toggles live
here too (override the org defaults).

## 8. (Enterprise) Connectors  *(Connectors)*
Add the Anthropic keys for usage/audit/visibility ingestion (each is a different key type):
- **anthropic_admin** (Admin key) → usage + cost.
- **claude_code_analytics** (Admin key) → Claude Code analytics.
- **enterprise_analytics** (Analytics key, Enterprise) → per-user activity/cost/adoption.
- **compliance_anthropic** (Compliance Access key, Enterprise) → claude.ai/Chat conversations →
  DLP-scanned for the **Hosted governance** + **DLP → Detections** dashboards. Per-employee opt-out
  via the disabled-employee block-list. Run a manual **Sync** after adding.

## 9. Hosted surfaces — claude.ai / Chat / Cowork  *(Hosted governance)*
These have no client hook. Two levers:
- **Detective (visibility)** — the Compliance/Analytics connectors above feed the Hosted governance
  dashboard (prompts, actions, cost, DLP findings). Available on Enterprise with no per-user action.
- **Preventive (MCP gateway)** — add the **Reins connector** in claude.ai (Org → Settings →
  Connectors → Add custom connector → `https://<host>/aireins/mcp`). Each user authorizes via OAuth
  (pastes their agent token). Then tools routed through the gateway are policy-gated + Slack-approved.
  Decide scope: wire the customer's real tools (inline `INLINE_TOOLS` or `AIREINS_UPSTREAM_CMD`), or
  start visibility-only and add the connector later. Built-in tools (web search, code-exec) are
  observe-only on these surfaces — a platform limit.

## 10. Roll out to employees (Claude Code = full governance)
Employees see this same flow — with copy-paste commands and a self-check — on their **My Agent**
page (`/dashboard`, the page they land on). Point them there; the steps below are the admin's copy.

**Before each employee starts:** install **Claude Code** (CLI or desktop app) and sign in, then
**generate an agent token** on the My Agent page (Agent token card) — it's pasted during step 3.

Each employee, once:
```
/plugin marketplace add dinesh2648/AIReins      # in Claude Code
/plugin install aireins@aireins                 # in Claude Code
aireins install                                 # in a terminal — stages CLI, writes hooks+MCP, sets token/URL
# restart Claude Code, then set a notification channel (Slack member ID etc.) on My Agent
```
`aireins install` writes the hooks into `~/.claude/settings.json` (works in the **CLI and the desktop
Code tab**), registers the `ask_human` MCP, and sets the agent token. Fleet alternative: push via
**managed-settings** (MDM) so it's non-overridable and no per-laptop command is needed.

**Guardrails-mode orgs (§5):** skip the notification-channel line above — employees don't set a
channel. An `ask` shows Claude Code's own permission prompt; deny/allow policy still applies. Setup
is just: add marketplace → install → `aireins install` → restart.

**Employee self-check:** ask Claude Code to do something risky (`git push`, delete a file) → a desktop
approval dialog should appear and escalate to the chosen channel if unanswered (full e2e in §11).

**Keep updated:** when you ship a Reins update, employees re-run inside Claude Code
`/plugin marketplace update` → `/plugin update aireins`, then `aireins install` again, and restart.
Token + channel settings are preserved.

## 11. Verify end-to-end
1. In Claude Code, run a gated command (e.g. `git push --force`) → desktop dialog → ignore → **Slack
   approval** → approve → it proceeds. Deny → blocked.
2. Hard-deny works (e.g. `rm -rf …` blocked everywhere, incl. desktop).
3. (Hosted) In claude.ai, call a gateway tool → policy + Slack approval → result.
4. Dashboards populate: Detections (DLP), Activity/Adoption (Enterprise), Audit.

## Surface coverage recap
| Surface | Preventive | Detective |
|---|---|---|
| Claude Code (CLI / desktop Code / IDE) | ✅ hooks (gate → dialog → Slack → ladder) | ✅ |
| claude.ai / Chat / Cowork | ✅ MCP-gateway tools only | ✅ Compliance/Analytics |
| Built-in tools on hosted surfaces | ❌ platform limit | ✅ observe |
