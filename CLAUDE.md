# CLAUDE.md — Engineering standards & project guide for CAGIS

CAGIS.ai is a governance / security / cost control plane for AI coding agents (Claude Code, Codex),
deployed to Kubernetes via ArgoCD (GitOps). This file is the source of truth for **how we build here**.
Read it before writing code. The standards below are mandatory, not aspirational.

---

## 1. Test-Driven Development — write the test FIRST (mandatory)

**Always follow TDD. Write the failing test before the implementation.** No production code is written
without a test that fails first.

**The loop (red → green → refactor):**
1. **Red** — write a test that expresses the desired behavior. Run it; watch it FAIL for the right reason
   (the behavior is missing, not a typo). A test that has never failed proves nothing.
2. **Green** — write the *minimum* code to make it pass. Run the suite; it goes green.
3. **Refactor** — clean up implementation and test with the suite green; re-run after every change.

**Rules:**
- A bug fix starts with a test that reproduces the bug (fails before the fix, passes after). Commit that
  test in the same change — it is the regression guard.
- A new endpoint/function/component starts with its test. If you cannot write the test, the behavior
  isn't specified yet — specify it first.
- Test **behavior and contracts**, not implementation details. Cover the happy path, the error paths, the
  boundaries (empty, null, zero, max, unicode), and the security-relevant cases (authz, tenancy, injection).
- Never weaken a test to make it pass. If a test is wrong, fix the test deliberately and say why.
- Deterministic tests only — no reliance on wall-clock, network, ordering, or randomness. Seed RNG, inject
  clocks, stub I/O.

**Coverage target: ≥ 90% per suite, measured, individually** (API, unit, UI). Coverage is a floor, not a
goal — 90% of lines with no assertions is worthless. Every test must assert meaningful behavior. Do not
chase the number by testing getters; cover the branches that carry risk.

### How to run the suites

| Suite | Command | Framework |
|-------|---------|-----------|
| **API — unit** (`platform/apps/api`) | `npm run test:api` · coverage: `npm run coverage` | `node --test` + `--experimental-test-coverage` (services mocked) |
| **API — integration** (`platform/apps/api`) | `npm run test:int` | `node --test` boots the REAL app (`createApp`) against a Postgres via the harness in `test/helpers` |
| **Plugin** (`plugin/hooks`) | `npm run test:plugin` · coverage: `npm run coverage:plugin` (repo root) | `node --test` + `--experimental-test-coverage` |
| **Web / UI** (`platform/apps/web`) | `npm run test:e2e` | Playwright end-to-end (real browser drives the real Next.js app; specs in `e2e/`) |

**Integration tests need a Postgres.** Bring one up and point the suite at it:
```
docker run -d --name cagis-db-test -e POSTGRES_USER=cagis -e POSTGRES_PASSWORD=cagis -e POSTGRES_DB=cagis -p 55432:5432 postgres:16
TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis CAGIS_DEV=1 npm run test:int
```
The harness sets `DB_SYNC=1` so the schema is created from the models — the test DB needs no migration. **First-time web setup:** `npx playwright install chromium` (downloads the browser once).

Before opening a PR: all suites green, and coverage ≥ 90% for any area you touched (never let the
number regress). CI runs the suites; a red suite blocks merge.

---

## 2. Exception handling

- **Fail loud by default; fail safe only where documented.** Do not swallow errors silently. Every
  `catch` either (a) handles the error meaningfully, (b) re-throws with added context, or (c) is an
  explicitly-commented best-effort path (telemetry, fire-and-forget beacons) — and those still `.catch(()
  => {})` *deliberately*, never by accident.
- **Security paths fail CLOSED.** Gate/policy/auth: an unresolved or errored decision denies, never allows.
- **Best-effort paths fail OPEN and never block the user.** Inventory, usage beacons, and telemetry must
  never throw into the request path or break a hook/session. Wrap them, log at `debug`, move on.
- **Validate at the boundary.** Coerce and bound every external input (`String(x).slice(...)`, numeric
  clamps, enum allow-lists). Never trust the request body for identity — derive org/user from the token.
- **No partial writes.** Multi-step DB mutations run in a transaction (`BEGIN`/`COMMIT`/`ROLLBACK`).
- Catch narrowly. Don't wrap a 50-line block in one `try` that hides which call failed.

## 3. Error messages

- **Actionable and specific**: say *what* went wrong and *how to fix it* — `"org required"` →
  `"org required: pass ?org=<id> or authenticate as a tenant admin"`. Never a bare `"error"` or a stack
  trace as the user-facing message.
- **Never leak secrets or internals** in a message returned to a client: no tokens, connection strings,
  raw SQL, or file paths. Redact before it leaves the process (see the DLP redaction helpers).
- **Match the audience**: API responses use the right HTTP status + a stable machine-readable code; hook
  output guides the human at the terminal; SIEM/webhook payloads are structured, redacted, and typed.
- Errors are data — one shape, logged and returned consistently.

## 4. Logging, tracing & debuggability

Instrument so a failure can be diagnosed from logs alone, without a repro.

- **Levels**: `error` (needs attention), `warn` (recovered/degraded), `info` (state transitions —
  boot, deploy, config change), `debug` (developer detail — off in prod by default), `trace` (verbose
  step-by-step). Respect `LOG_LEVEL` / `CAGIS_DEBUG`; never log at `info` what belongs at `debug`.
- **Structured**, not string-concat: log an object with a stable event name + fields (orgId, sessionId,
  toolName, decision, latencyMs, outcome). Include a **correlation id** (session id / request id) on every
  line so a trajectory can be reconstructed across services.
- **Never log secrets or PII** — tokens, passwords, prompt/response bodies, raw tool args. Log the
  *metadata* (a detector name, a match count), never the value. The DLP redaction pass exists for exactly
  this; keep it in front of anything that leaves the box.
- Log the **decision and the why** at governance points (allow/deny + matched rule), and time the hot
  paths (`latencyMs`) so regressions are visible.
- On error: log once, at the boundary that owns the recovery, with enough context to act — not at every
  frame on the way up.

---

## 5. Project map & conventions

- **API** — NestJS + Sequelize (Postgres) at `platform/apps/api`. Models map to existing snake_case tables
  (`models.ts`, `underscored: true`). Org-scope EVERY query. Migrations are idempotent SQL in
  `platform/deploy/migrate.sql` (`CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`), applied by a
  migrate step on every rollout — additive only, never destructive.
- **Web** — Next.js (app router) at `platform/apps/web`. Server components by default; `"use client"` only
  where needed. Dashboard reads go through `apiJson`.
- **Plugin / hooks** — dependency-free Node `.mjs` at `plugin/hooks`, dispatched by `cagis-bin.mjs`. Hooks
  are **best-effort and must never block a session**. Three parity points must stay in sync for any hook
  change: `cagis-bin.mjs` (dispatch), `plugin/.claude-plugin/plugin.json` (Claude Code config), and
  `buildHooksConfig()` in `cagis.mjs` (what `cagis install` writes). There is a parity test — keep it green.
- **First-party instrumentation** — usage/adoption features are built on CAGIS's own hooks + OTLP, NOT the
  claude.ai Enterprise Analytics connector (most customers aren't on Enterprise plans). Keep the connector
  as optional enrichment, never a dependency.
- **Tamper-evident chains** — approvals + audit are HMAC hash-chained (`common/chain.ts`). Never write a
  chained row without a valid `seq`/`prevHash`/`rowHash` + head anchor, or verify will (correctly) fail.

## 6. Definition of done (per change)

1. Test written first, fails, then passes; suite green; coverage ≥ 90% for the touched area.
2. Exceptions handled per §2, messages per §3, logging per §4.
3. `tsc` clean (API + web). Lint/format consistent with the surrounding code.
4. Adversarial self-review: authz/tenancy, injection, edge cases, regression risk, no scope creep.
5. Conventional-commit message; PR describes what + why + how it was validated.

## 7. Deploy (GitOps) — publishing ≠ deploying

Merging to `main` builds + pushes the image and auto-pins the immutable `sha-<commit>` tag into
`platform/deploy/k8s/kustomization.yaml`; ArgoCD reconciles that. A deploy is only real once
`curl -s https://cagisai.aiatscale.dev/api/healthz | jq .commit` returns the merged short SHA. Never claim
"deployed" without that check.
