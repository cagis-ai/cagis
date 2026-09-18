# CAGIS — tenant setup runbook (onboarding a customer org)

Step-by-step to stand up a new tenant (e.g. AstroLabs) and enable governance for its people.
Audience: **tenant admin** (org creation needs **super-admin**). Each step names the dashboard page.

## 0. Prerequisites
- Server deployed + healthy (`…/cagis/api/healthz` → ok); see `platform/deploy/deploy-staging.sh`.
- For hosted-surface preventive governance: the MCP gateway live behind nginx at `/mcp`
  (see `platform/services/mcp-gateway/README.md`).

## 1. Create the tenant org  *(super-admin → Tenants)*
Create the org, then create its first **tenant_admin** user. Hand that admin their login. Everything
below is done by the tenant_admin.

## 2. Pick the plan tier  *(Dashboard → settings; `PUT /org/plan`)*
- **Team** — policy gating + DLP + the core dashboards.
- **Enterprise** — additionally unlocks the Analytics + Compliance connectors and the **Adoption /
  Activity / Org governance / Hosted governance** dashboards (claude.ai/Chat/Cowork visibility).
Set **Enterprise** if you want hosted-surface visibility; otherwise Team.

## 3. Org capabilities  *(Team page; `GET/PUT /org/capabilities`)*
Toggle org-wide (absent = on): `gate` (policy gating), `dlp`, `audit` (OTEL raw-body), `inventory`,
`forensics` (retain redacted flagged bodies), `hosted_visibility` (Compliance ingestion). Leave
defaults on unless the customer opts out.

## 4. Policy  *(Policy page)*
- **Risk auto-decisions** (`PUT /policy/risk`): `low→allow`, `medium→ask`, `high→ask` is a sensible
  start. Tune per appetite. A matched **behavioral threat** can only raise the effective risk.
- **Rules** (`POST /policy/rules`): per tool/subject overrides, evaluated top-down.
- **Command permissions** (`/org/permissions`): the **Auto-allow / Always-ask / Hard-deny** lists
  synced to every employee's Claude Code. 66 read-only defaults ship out of the box; add your
  hard-deny set (e.g. `Bash(rm -rf:*)`, `Bash(sudo:*)`, `Bash(git push --force:*)`).
- **Default effect** (`PUT /policy/default`): what happens when no rule/risk matches — `ask`
  (defer to the AI tool's own permission prompt), `deny` (fail-closed), or `allow`. Recommend `ask`
  for usability, `deny` for high-security. An `ask` decision defers to the agent's native prompt;
  `deny`/`allow` are enforced by the hook regardless.

## 5. Add employees  *(Team)*
For each person: create the user (username, email, role member/tenant_admin), and have them
generate an **agent token** on **My Agent**. Per-user capability toggles live here too (override
the org defaults).

## 6. (Enterprise) Connectors  *(Connectors)*
Add the Anthropic keys for usage/audit/visibility ingestion (each is a different key type):
- **anthropic_admin** (Admin key) → usage + cost.
- **claude_code_analytics** (Admin key) → Claude Code analytics.
- **enterprise_analytics** (Analytics key, Enterprise) → per-user activity/cost/adoption.
- **compliance_anthropic** (Compliance Access key, Enterprise) → hosted-surface **metadata activity**
  (members added/removed, API keys created/revoked, role changes, file/skill create/download/delete) on
  the **Activity / Hosted governance** dashboards. Per-employee opt-out via the disabled-employee
  block-list (enforced server-side — disabled users' data is never fetched). Run a manual **Sync** after
  adding. **Hard limit (Anthropic platform):** the Compliance API returns **metadata only — NOT prompt/
  completion content**, and **excludes Cowork entirely**. So there is **no conversation view, no content
  DLP, and no tokenization on hosted surfaces** — those exist only on Claude Code (endpoint hooks +
  OTEL + Forensic capture). See `platform/docs/hosted-surface-capability-matrix.md`.

## 7. Hosted surfaces — claude.ai / Chat / Cowork  *(Hosted governance)*
These have no client hook. Two levers:
- **Detective (visibility)** — the Compliance/Analytics connectors above feed the Hosted governance
  dashboard (prompts, actions, cost, DLP findings). Available on Enterprise with no per-user action.
- **Preventive (MCP gateway)** — add the **CAGIS connector** in claude.ai (Org → Settings →
  Connectors → Add custom connector → `https://<host>/mcp`). The path is whatever your nginx routes to
  the gateway: the canonical single-origin config (`platform/deploy/nginx/cagis.conf`, used by cagis.ai)
  serves it at **`/mcp`**; a reverse proxy that prefixes everything under `/cagis` uses `/cagis/mcp`.
  Confirm with `curl https://<host>/mcp/healthz` → `ok (...)` before adding the connector. Each user
  authorizes via OAuth (pastes their agent token). Then tools routed through the gateway are policy-gated.
  Decide scope:
  wire the customer's real tools (inline `INLINE_TOOLS` or `CAGIS_UPSTREAM_CMD`), or start
  visibility-only and add the connector later. Built-in tools (web search, code-exec) are
  observe-only on these surfaces — a platform limit.

## 8. Roll out to employees (Claude Code = full governance)
Employees see this same flow — with copy-paste commands and a self-check — on their **My Agent**
page (`/dashboard`, the page they land on). Point them there; the steps below are the admin's copy.

**Before each employee starts:** install **Claude Code** (CLI or desktop app) and sign in, then
**generate an agent token** on the My Agent page (Agent token card) — it's pasted during step 3.

Each employee, once:
```
/plugin marketplace add dinesh2648/CAGIS-ai      # in Claude Code
/plugin install cagis@cagis                 # in Claude Code
cagis install                                 # in a terminal — stages CLI, writes hooks, sets token/URL
# restart Claude Code
```
`cagis install` writes the governance hooks into `~/.claude/settings.json` (works in the **CLI and
the desktop Code tab**) and sets the agent token. Fleet alternative: push via **managed-settings**
(MDM) so it's non-overridable and no per-laptop command is needed.

**Employee self-check:** ask Claude Code to do something risky (`git push`, delete a file) → it's
allowed, blocked, or surfaced as an `ask` (Claude Code's own permission prompt) per policy; read-only
commands run without a prompt (full e2e in §9).

**Keep updated:** when you ship a CAGIS update, employees re-run inside Claude Code
`/plugin marketplace update` → `/plugin update cagis`, then `cagis install` again, and restart.
The agent token is preserved.

## 9. Verify end-to-end
1. In Claude Code, run a gated command (e.g. `git push --force`) → policy evaluates → allowed,
   blocked, or an `ask` prompt. A matching deny rule → blocked.
2. Hard-deny works (e.g. `rm -rf …` blocked everywhere, incl. desktop).
3. (Hosted) In claude.ai, call a gateway tool → policy decision → result.
4. Dashboards populate: Detections (DLP), Activity/Adoption (Enterprise), Audit.

## Surface coverage recap
| Surface | Preventive | Detective |
|---|---|---|
| Claude Code (CLI / desktop Code / IDE) | ✅ hooks (policy gate → allow/deny/ask) | ✅ |
| claude.ai / Chat / Cowork | ✅ MCP-gateway tools only | ✅ Compliance/Analytics |
| Built-in tools on hosted surfaces | ❌ platform limit | ✅ observe |
