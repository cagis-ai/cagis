# Reins — go-live checklist (first customer: AstroLabs pilot)

Status legend: [ ] pending · [~] in progress · [x] done. Priorities: **P0** = blocker before any
real use · **P1** = before go-live · **P2** = verify before flipping on · deferred = not a blocker.

## P0 — Security blockers
- [ ] **Rotate leaked credentials** — the live agent token (`…387326`) and dashboard password were
      in cleartext during development sessions. Rotate both. *(owner: Dinesh)*
- [ ] **Strong `SESSION_SECRET` in prod `.env`** — AES key for connector keys + agent-token reveal +
      routing provider keys, and signs sessions. The API now **refuses to boot in production** if it's
      unset/weak. `openssl rand -hex 32`. *(owner: Dinesh / server)*
- [ ] **`AIREINS_GATEWAY_SECRET`** set in `apps/api/.env` **and matching** both gateway systemd units
      (`aireins-mcp-gateway`, `aireins-llm-gateway`). Without it, `POST /v1/routing` fails closed (403)
      and **LLM routing won't work** (gateway → 503); MCP token-sealing also uses it. *(owner: server)*
- [x] **MCP gateway OAuth hardening** — opaque (sealed) access tokens so claude.ai never holds the
      raw agent token; DCR + redirects restricted to claude.ai/Anthropic. *(done; set a strong
      `AIREINS_GATEWAY_SECRET` on the server, and redeploy the gateway)*
- [x] **No secrets in the public repo** (`dinesh2648/AIReins`) — root `.gitignore` now guards
      `.env*` / `node_modules` / build output / logs (was empty); tree tracks only `*.env.example`.
      Full git **history** scanned (all commits) for `.env` files + AWS/Slack/GitHub/private-key
      patterns → **clean**: only placeholders (`xoxb-replace-me`), doc text, and the test's example
      AWS key. The dev-leaked agent token + dashboard password never entered the repo (still rotate
      them — they appeared in dev sessions). *(owner: Dinesh)*

## P1 — Production / ops
- [x] **Automated regression suite** — `npm run test:units` (30 tests, `node --test`, no DB/build/
      deps) covers the security-critical logic: gateway SSRF / token-sealing / OAuth-redirect
      guards, the approval-hook risk classifier + detokenize-only-on-allow invariant, and the
      metadata-only DLP engine. `deploy-staging.sh` runs it as a **gate** before migrate/restart.
      *(extend with DB-backed e2e — see P2)*
- [ ] Postgres **backups** (the control plane: policies, audit, tokens).
- [ ] **Monitoring + alerting** (api / web / gateway health, error rate, approval long-poll failures).
- [ ] Confirm infra fixes are **permanent**: nginx `proxy_read_timeout ≥600s`, the gateway systemd
      unit + `/aireins/mcp` nginx location, API `requestTimeout=0` — all survive restart/redeploy.
- [ ] **Tenant isolation review** — every query org-scoped (critical before tenant #2).
- [ ] A real **prod environment** (or formally treat staging as prod with the above).

## P1 — Customer enablement
- [x] **Tenant setup runbook** — `docs/tenant-setup-runbook.md` (org + tenant_admin, plan tier,
      capabilities, policy, escalation ladder, channels, employees, connectors, hosted-surface scope,
      rollout, end-to-end verify). *(execute it per real customer)*
- [x] **One-command employee onboarding** — `aireins install` now stages the CLI, writes the hooks +
      `ask_human` MCP into `~/.claude/settings.json` (works in CLI + desktop), disables the plugin's
      own hooks (single source), and sets URL+token. plugin.json is now self-loading (no `userConfig`
      gate) so the bootstrap SessionStart can stage `aireins` onto PATH. Flow: `/plugin marketplace
      add` → `/plugin install` → `aireins install` → restart. *(employees update by re-running
      `aireins install` after a plugin update. **Decision: per-employee `aireins install` is the
      pilot path; managed-settings/MDM fleet-push is deferred to post-pilot scale.**)*
- [ ] **Decide hosted-surface scope** — wire AstroLabs' real tools into the gateway (inline/upstream)
      for preventive claude.ai/Cowork, OR start hosted as visibility-only (Compliance/Analytics).
      `deploy_service` is a demo only.

## P2 — Verify before go-live
- [ ] **DB-backed end-to-end on staging** — approval flow, DLP, analytics ingestion, token reveal
      (local DB was down during dev).
- [ ] **Desktop full gated action** — confirm the dialog renders + ladder holds on a real high-risk
      command (hook firing is proven; the `ask`-path dialog/long-block is not yet).
- [ ] **Concurrency sanity** for the pilot's user count.

## Deferred (not blockers)
managed-settings / MDM fleet-push (pilot uses per-employee `aireins install`) · SSE streaming ·
HTTP-upstream + per-user upstream auth · Presidio/forensic content review · LLM gateway · SSO ·
HA / multi-region.

---
**Minimum to safely flip on for AstroLabs:** all P0 + the employee-onboarding decision + tenant
config + a DB-backed smoke test. The rest can follow during the pilot.
