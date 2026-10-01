# CAGIS — availability & failure modes

What happens to users when the CAGIS **backend** (the API at `:8091`, its Postgres, and the optional
MCP `:8092` / LLM `:8093` gateways) is fully unreachable. Audience: **operators** (capacity/HA/SLA
planning) and **client-facing** conversations (CISO/SRE reassurance). Grounded in the actual code —
each claim names the file + mechanism so it can be re-verified.

---

## TL;DR — the design principle

**Governance runs on the developer's machine; the backend is a control + analytics plane, not the
critical path.** The Claude Code / Codex hooks carry a bundled threat catalog and read policy from a
local cache, so a total backend outage does **not** brick anyone's coding agent — endpoint governance
**degrades to human-in-the-loop (an approval prompt) and never silently opens.** The real blast radius
of an outage is (1) the admin **dashboard** goes dark and (2) the **optional hosted-surface gateways**
fail closed. Nothing endpoint-side hangs: every backend call is bounded by an `AbortController` well
under the hook timeout, and every failure path is `catch`-wrapped.

---

## Impact by audience

| Audience | Backend fully down | Verdict |
|---|---|---|
| **Developers in Claude Code** | Keep working; gated actions fall back to a local decision → usually an approval prompt. | Resilient |
| **Developers in Codex** | Keep working, but **stricter** — a would-be "ask" becomes **deny** (Codex can't prompt). | Resilient, stricter |
| **Admins (web dashboard)** | Dashboard unavailable; no offline mode; a DB-down 5xx logs them out. | Unavailable |
| **Users behind the MCP gateway** (claude.ai / Cowork) | Every proxied tool call **blocked**; new connector auth fails. | Fails **closed** (blocked) |
| **Users behind the LLM gateway** (model proxy) | Warm token keeps working on stale budget/routing; **cold token → 503**. | Degraded / cold-fail-closed |

Verdict legend: **local-only** = decided on-device, no backend dependency · **fail-open** =
best-effort, silently skipped, never blocks · **fail-closed** = denies/blocks when it can't confirm ·
**degraded** = runs on stale local cache · **unavailable** = feature simply off.

---

## 1. Claude Code endpoint — resilient (the population that matters most)

**Approval / gate hook** (`plugin/hooks/claude-approval-hook-v2.mjs`): its single backend call
(`serverEvaluate` → `POST /v1/policy/evaluate`) is force-aborted at **6 s** (`EVAL_TIMEOUT_MS`), well
under the 30 s PreToolUse hook timeout, so the session **never hangs**. On any network error or non-2xx
(e.g. API up but Postgres down → 500) it returns `decision:null` and falls through to a **local
decision** — it does not need a live backend:

- `localEvaluate(policy.json)` from the on-disk cached policy. With the shipped default (empty
  auto-allow/deny) every gated action → **"ask"** → Claude Code's native approval prompt. One click and
  the developer proceeds; the gate **never silently allows**.
- The **bundled threat catalog** (`threats.mjs`) and **on-disk attack-chain trail** (`chains.mjs`) layer
  on top, **tighten-only**: critical threat → **deny** even offline, high → ask, a leaked secret blocks
  auto-allow, a completed multi-step chain (e.g. secret-read → egress) upgrades to ask.
- **Kill-switch (emergency stop):** the last server-confirmed state is cached with a TTL (`killswitch.mjs`,
  default **300 s**, max 1 h). An armed stop within TTL still **denies** during an outage; past TTL the
  state is unknown, so high-risk auto-allows are floored down to **ask**.
- The hook **always emits a decision** (top-level `try/catch` → `FAIL_MODE`, default `deny`; unparseable
  input → `ask`), which matters because Claude Code treats a crashed/non-emitting PreToolUse hook as
  *allow*.

**PII / secret DLP** (`detectors.mjs`, `cagis-prompt-hook.mjs`, `cagis-output-hook.mjs`): **100 %
on-device** — the scan engine is pure regex + Luhn with no network. Detection, masking,
`[REDACTED:…]`, `CGS_` tokenization, and the **prompt-block on a leaked secret** are all computed
locally *before* any (best-effort) report POST, from the cached policy
(`~/.cagis/dlp-policy.json`). On a total cache miss it falls back to safe **baselines** (prompt:
secret → block, PII → log; output: secret → tokenize, PII → log), and DLP stays **enabled** because
the capability check treats "absent" as on. The token→secret vault (`~/.cagis/vault`) is local and
**never sent to the server**, so reversible tokenization works fully offline.

**Best-effort beacons** (inventory, usage/adoption, tool-failure, forensic upload, session-end,
version check, self-update): all **fail-open** — bounded by a 4–8 s `AbortController` and terminated in
`.catch(()=>{})` / `safe()`. They silently no-op; none block the session.

**One nuance — hung vs refused backend:** a *refused* connection (API process down) rejects instantly.
A *black-hole* backend (host hangs, packets dropped) runs to the abort timeout, so the few hooks that
`await` a telemetry POST add a **bounded ≤ 4–6 s** delay before giving up. Slower hooks, never broken.

---

## 2. Codex endpoint — resilient but stricter

Codex is a **deny-only** harness — it cannot render an "ask" prompt. Offline, the gate's default "ask"
becomes **deny** (`adjustForDenyOnly`), so gated actions are **blocked** rather than prompted. Safe,
but a real UX impact for Codex users during an outage. Claude Code is unaffected because it can prompt.

---

## 3. Web dashboard — unavailable, nothing to fail open

The Next.js app is a pure read-through client: **no service worker, no offline cache, no client-side
governance** (`platform/apps/web/lib/api.ts`, `app/dashboard/layout.tsx`). With the backend down,
`apiJson` promises reject and the `/auth/me` gate bounces the admin to `/login`. If the **API is up but
Postgres is down** (5xx), `/auth/me` returns not-ok → the token is cleared → the admin is **logged
out**, and `/login` also can't reach the API. There is no offline admin mode — but the browser makes
**no** security decision, so there is nothing here to fail open. Admins simply cannot view or change
governance state during the outage.

---

## 4. Optional gateways — the fail-closed surfaces

These apply **only** if the client routes hosted-surface or model traffic through CAGIS.

**MCP gateway** (`platform/services/mcp-gateway/server.mjs`) — governs claude.ai / Cowork / Chat tool
calls. **Fails closed, with NO local policy cache.** When it can't reach the API for a decision, the
gate falls through to an approval call that also fails, returning *"approval request failed … Treat as
NOT approved."* Every governed tool call is **blocked** and never forwarded upstream; new connector
**OAuth authorization also fails** (`validCagisToken` rejects an unreachable API). That surface is
unusable until CAGIS recovers — safe, but a hard availability hit.

**LLM gateway** (`platform/services/llm-gateway/server.mjs`) — model-API proxy (`ANTHROPIC_BASE_URL`
→ CAGIS). Mixed behavior:

- **Cold token** (no cached policy — first call in the outage, or cache evicted): hard **503**
  (`cagis_unavailable`). The gateway will not proxy without a policy → the user **can't reach the
  model** through it.
- **Warm token** (called within the ~30 s policy TTL, entry still live): keeps proxying to the
  primary/fallback provider chain on the **stale** cached policy — this is the gateway's intended
  resilience. Governance is **degraded**: budget caps and routing are frozen at the last-fetched value,
  so a budget crossed during the outage is **not enforced** until CAGIS returns.
- **Content governance** (injection scan + enforce-block, secret redaction) runs **in-process/local**
  and still blocks/redacts during the outage.
- **Usage / cost metering** is **durably spooled and retried** (server-side dedupe), so cost data is
  **delayed, not lost**.

---

## What's lost vs. retained during an outage

**Lost (backend-dependent):**
- The admin dashboard.
- Live propagation of policy / capability / permission / DLP-allowlist **edits** (endpoints run on the
  last-synced cache until the backend returns).
- New signed **self-update** rollouts (skipped; the working install is kept byte-for-byte).
- **Detection telemetry** to the dashboard — DLP / injection / gate events are best-effort and **not**
  spooled, so the dashboard has a **reporting gap** for the outage window. *(This is a visibility gap,
  not an endpoint bypass — the enforcement still happened locally.)*

**Retained (on-device):**
- The approval gate, DLP scan/block/tokenize, threat + kill-switch + chain enforcement — all from the
  bundled catalog + local policy cache.
- The local session vault + chain-trail wipe on SessionEnd (no network).
- LLM-gateway **usage metering** (spooled, backfills on recovery).

---

## Operational recommendations

1. **Run the API and Postgres HA.** The dashboard and *all* live telemetry/aggregation depend on them.
   Managed/replicated Postgres + ≥ 2 API replicas removes the single points of failure.
2. **Make the MCP gateway HA if a client depends on hosted-surface governance.** It fails **closed**
   with no local cache, so its outage = that client's claude.ai/Cowork tools are blocked. It is the one
   component whose availability directly gates end-user productivity.
3. **Expect a telemetry blind spot, not a security bypass.** During an outage endpoint enforcement
   continues locally, but DLP/injection/gate **detections don't reach the dashboard and aren't
   backfilled** — factor that into any "continuous monitoring" SLA language. (LLM usage/cost *is*
   backfilled.)
4. **Set client expectations for Codex users:** offline, their gated actions **deny** rather than
   prompt. Tune the org's local auto-allow policy for the read-only/low-risk actions they rely on.
5. **Monitor the endpoint experience, not just the backend:** `…/api/healthz`, the MCP/LLM gateway
   health, and `CAGIS_UPDATE_DIR` freshness. A green API doesn't prove the gateways are reachable.

---

*Method: this matrix was produced by reading the actual hook / gateway / web source; re-verify against
`plugin/hooks/claude-approval-hook-v2.mjs`, `detectors.mjs`, `cagis-inventory.mjs`, `cagis-selfupdate.mjs`,
`platform/services/mcp-gateway/server.mjs`, `platform/services/llm-gateway/server.mjs`, and
`platform/apps/web/lib/api.ts` if behavior changes.*
