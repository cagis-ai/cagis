# Architecture

## What CAGIS is

CAGIS is an org-level **control plane for AI coding agents** — it gives a CISO/admin
visibility into, and control over, what agents (Claude Code and Codex, plus eleven agents in beta) do on employee
endpoints: human **approval-gating** of risky tool calls, PII/secret **detection with
tokenization**, an **audit** trail, org-wide **policy** pushed to every endpoint, and an
**inventory** of the AI assets running across the fleet.

Two pillars:

1. **Security / governance** (primary) — approval gating, behavioral-threat + prompt-injection +
   MCP-supply-chain detection, DLP, a tamper-evident audit trail, an emergency kill switch, inventory,
   policy enforcement, and hosted-surface (claude.ai / Cowork) governance.
2. **FinOps / productivity** (secondary) — token/cost metering, budgets, provider routing,
   and adoption / ROI analytics.

Cross-cutting: **enterprise identity** (OIDC + SAML SSO), **SIEM/event connectors**, and a live
**compliance crosswalk** (SOC 2, ISO 27001, GDPR, HIPAA, OWASP Agentic, NIST AI RMF, EU AI Act).

## The moving parts

```
 Employee endpoint                          Control plane (per-tenant, org-scoped)
┌───────────────────────────┐              ┌────────────────────────────────────────┐
│ Coding agent + CAGIS hooks │              │ NestJS API  (platform/apps/api, :8091) │
│ (plugin/hooks/, zero-dep)  │   HTTPS      │  • policy engine (rule→risk→default)    │
│  • PreToolUse    → gate    │ ──/v1/*────▶ │  • audit trail (every decision)         │
│  • UserPromptSubmit → DLP  │ agent token  │  • DLP policy + forensic tier           │
│  • PostToolUse → DLP/token │              │  • inventory (devices + AI assets)      │
│  • SessionStart → inventory│              │  • usage / metering + connectors        │
│     + policy / caps sync   │              └──────┬─────────────────────────────────┘
└───────────────────────────┘                     │
                                            Next.js dashboard
                                            (apps/web, :8090)
```

The hook names in the box are Claude Code's. Every other agent is wired through its own hook events,
which its adapter maps onto these (see [Agent adapters](#agent-adapters)).

Optional per-tenant data-plane services:

- **LLM gateway** (`platform/services/llm-gateway`) — a resilience + cost-metering proxy in
  front of the model API (provider routing/failover, budgets, authoritative usage records).
- **MCP gateway** (`platform/services/mcp-gateway`) — a remote MCP connector that governs
  **hosted surfaces** (claude.ai / Cowork) which have no local hook, gating their tool calls
  through the same org policy.

The endpoint ships two ways: as zero-dependency Node hooks, and as a single **compiled binary**
(`cagis-bin`, built with `bun --compile`) so a machine can be governed with **no Node installed**.
`plugin/hooks/cagis-bin.mjs` is the sole entrypoint; every governance verb runs as `cagis-bin hook <name>`.

## The gating flow (the core loop)

1. The agent is about to run a tool (Bash / Write / Edit / WebFetch / Task / MCP…). It fires its
   pre-tool hook (Claude Code: **PreToolUse**), which runs `cagis hook approval`
   (`plugin/hooks/claude-approval-hook-v2.mjs`; other agents' hooks add `--agent <id>`). The gate holds the
   action, has the agent's adapter map it onto the canonical tool contract, scans it locally, and POSTs it to
   `/v1/policy/evaluate` with the employee's agent token.
2. The **server policy engine** decides, first match wins: **rule** (tool/subject regex + max-risk) →
   **risk-based auto-decision** → **default effect**. A matched **behavioral threat** can raise the
   effective risk (never lower it). Result is `allow` / `deny` / `ask`.
3. The endpoint **also enforces on-device** (see below): it runs the same behavioral-threat catalog
   locally, so it governs even offline. The local verdict can only ever **tighten** the server's
   answer — never loosen it. Offline it *is* the decision; online it is defense-in-depth against a
   stale or permissive server.
4. `allow` / `deny` return immediately. An `ask` defers to the agent's own native permission prompt
   (`deny` / `allow` are still enforced by the hook regardless); on an agent whose hooks cannot prompt,
   the ask is enforced as a deny. The gate **fails closed** — any error ends in a decision (default
   `deny`), because a crashed hook is treated as *allow* by Claude Code and by most other agents.
5. The decision returns to the hook, rendered in the agent's own format, and the agent allows or blocks
   the tool call. **Every** decision is persisted as an **audit** record — locally (metadata only) and
   server-side, attributed to the agent.

## Agent adapters

CAGIS's core (the gate, DLP, threat catalog, chains, vault, audit) is written once, against one
**canonical tool contract**. Each agent gets an **adapter**, `plugin/hooks/agent-<id>.mjs` (Claude Code's
is `agent-claude.mjs`), that translates between that contract and the agent's own hooks. The registry,
`plugin/hooks/agent-registry.mjs`, lists them in a fixed order: `claude-code` and `codex` are **stable**;
`cursor`, `copilot`, `gemini-cli`, `antigravity`, `devin`, `windsurf`, `droid`, `junie`, `auggie`, `kiro`
and `cline` are **beta** (built from each vendor's hook documentation, not yet tested against the live
agent). The per-agent facts (what is covered, the limits, minimum version, hook files) are generated
from the adapters into the [README support matrix](README.md#supported-agents) and
`plugin/adapters/<id>/README.md` by `scripts/gen-agent-docs.mjs`.

An adapter declares:

- **`caps`** — what the agent's hooks can do. `caps.approval`: whether it can show an `ask` prompt,
  whether it can apply a rewritten tool input (`updatedInput`), how it reads a decision (JSON, exit
  code, or both), its hook timeout, and `readOnly`, the native read tools CAGIS may allow without a
  policy call. `caps.prompt` and `caps.output`: whether prompt DLP and tool-output DLP are possible at all.
- **`parse` / `toCanonical`** — the agent's payload → a normalized event: session id, cwd, the canonical
  tool name and input, and the raw name and input it came from. When the adapter cannot fully read a
  call, it sets a `parseProblem`, and the gate never auto-allows that call.
- **`render`** — CAGIS's decision → the bytes, stderr and exit code that agent enforces.
- **`wirePlan` / `wire` / `unwire` / `detect`** — which hook files it writes, writing and removing
  only CAGIS's own entries (the user's hooks stay), and whether the agent is installed and wired.
- **`docs`** — coverage, limits, minimum version and the capture-hook snippet, the source of the docs.

### Which adapter handles a call

`resolveAgent` decides, in this order:

1. **`--agent <id>`** on the hook command, which is how `cagis install` wires every agent but Claude Code.
   An unknown or empty id resolves to no adapter.
2. **`CAGIS_SOURCE`** (the approval gate only; the legacy `CAGIS_SOURCE=codex` wiring). It selects a stable
   or beta adapter only for `codex`, or when that adapter's sniff recognizes the payload as its own. Any
   other case falls through to the steps below: a planned or unknown value, or a supported one with a
   Claude-shaped payload (a DIY shim that reads Claude Code's decision keeps getting it). The value is still
   kept as the audit `source` label (the server records unknown labels as `other`).
3. **sniff** — the first adapter that recognizes the payload's shape (for an agent that runs hooks it
   imported from `~/.claude/settings.json`). A sniff that throws counts as no match.
4. **`claude-code`**.

The best-effort hooks (prompt, output, usage, session-end, forensic) resolve the same way but never
read `CAGIS_SOURCE`, so a value leaked into Claude Code's environment cannot switch Claude Code's hooks
to another agent's format.

### The canonical tool contract

Adapters map native tools onto Claude Code's tool names, so one set of policy rules, risk heuristics and
threat rules covers every agent: `Bash {command}`, `Write {file_path, content}`, `Edit`, `MultiEdit`
(one call that edits several files lists every path, one per line, in `file_path`), `Read`, `WebFetch`,
`Task`, and MCP tools as `mcp__<server>__<tool>`, with the server named as the user configured it (Kiro's
sanitized id `github_enterprise` is gated as `github-enterprise`). A server an agent ships built in keeps
its own name: Copilot's built-in GitHub MCP is `mcp__github-mcp-server__<tool>`, so a rule for "the GitHub
MCP" has to name both, e.g. `^mcp__(github|github-mcp-server)__`. A file delete is gated as the shell command it amounts
to, `Bash {command: "rm -f -- <paths>"}`, so `rm` rules apply to every agent's delete tool. A tool
with no mapping keeps its raw name and is evaluated with its whole input as the subject, at medium risk.
Local path rules, the threat scan and chain tags are applied to each line of a multi-line `file_path`,
and the strictest result wins. The policy server is asked the same way: the server matches a rule's
subject pattern against the whole subject it is sent (`^` and `$` anchor to the joined text, so on the
joined value alone `\.env$` would see only the last path and `^/repo/src/` only the first), so the gate
sends the joined value first (with the DLP metadata) and then, unless that was already a deny, one
evaluation per path, and takes the strictest answer. Each of those evaluations is audited. If a per-path
evaluation goes unanswered the call is decided offline, and an answer the server did give still binds.

### Fail-closed rules

The approval gate always prints exactly one decision, and every path that is not a clean decision ends
in a deny or in the `CAGIS_FAIL_MODE` decision (default `deny`):

- **No usable adapter** (an unknown `--agent`, or a planned one): the call is not evaluated. The gate
  denies in a form every agent enforces — Claude Code's deny JSON plus a top-level `decision: "block"`
  and reason, the reason on stderr, and exit code 2.
- **Stdin that is not a JSON object**: an `ask`, which becomes a deny on an agent that cannot prompt. A
  UTF-8 BOM in front of the JSON is dropped first.
- **An `ask` the agent cannot show** becomes a deny with the reason saying so (`degradeApproval`). An
  invalid decision becomes a deny. A rewritten input is passed on only with an allow, and only to an
  agent that can apply it. `CAGIS_DENY_ONLY=1` treats every agent as unable to prompt.
- **A spoofed MCP name** (an empty server part, or a tool part that embeds another `mcp__` name) and any
  call the adapter could not fully read are never auto-allowed.
- **A render that throws or returns garbage**: the same adapter is asked once more, for a plain deny;
  only if that fails too does the gate print the all-agents deny above.
- **A slow run**: a watchdog answers with the `CAGIS_FAIL_MODE` decision at the agent's hook timeout
  minus a safety margin (20%, at least 2 s; the deadline is never under 1 s), because several agents run
  the tool when a hook times out. `CAGIS_GATE_DEADLINE_MS` can only shorten it. The watchdog is a timer,
  so it bounds waiting (stdin, the policy call) but cannot interrupt synchronous work: a CPU-bound local
  scan delays it until the scan ends, and its reason then states how long the gate really ran. The local
  scans therefore have to finish far inside the deadline on their own. The detectors that backtrack on a
  long token (`email`, `url_credentials`, `jwt`), on a long whitespace run (`secret_assignment`, whose
  lookbehind V8 re-reads from every position) or on a run of `BEGIN … PRIVATE KEY` headers with no `END`
  line (`private_key`, whose lazy body scans to the end of the input from every header) are matched in
  linear time, with the same regex and the same matches: the first four by trying the regex only where it
  can start (and, for the first three, past the rest of a run once an attempt fails), `private_key` by
  finding each header and then the first `END` after it once. Every driver is read from its regex's own
  source, so an edit to a regex reaches its driver; a regex of another shape keeps its plain regex
  (correct, not linear), and the tests fail until it is driven again. An org's custom
  detector regex cannot be made linear, so each custom pass runs inside a vm time limit (250 ms a pass,
  2 s for all custom passes of one hook run), which V8 enforces even mid-regex: a pattern that runs past it
  is dropped for the rest of the run and logged (`dlp.custom_detector_dropped`), and the scan goes on
  without it. This limit is what bounds every custom pass: the API only checks that a custom pattern
  compiles under RE2, which accepts catastrophic patterns such as `(a+)+$` (RE2 runs them in linear time
  on the server), while endpoints run them on V8's backtracking engine.
- **Any other error** in the gate: the `CAGIS_FAIL_MODE` decision, rendered for the agent.

Native read tools listed in an adapter's `caps.approval.readOnly` are the one exception to evaluation:
they are allowed without a policy call, as Claude Code never sends reads to its gate, but they are still
DLP-scanned and recorded in the session's chain trail. The best-effort hooks fail the other way: when
they cannot identify the agent or the agent lacks the capability, they exit 0 with no output, so they
never block a session.

## Behavioral threat detection

Beyond risk labels, the gate runs a **60-rule behavioral threat catalog** (`plugin/hooks/threats.mjs`,
mirrored to the server as `threats.ts`, kept byte-identical by `scripts/threats-parity.test.mjs`)
against every action's subject:

- **Single-call rules** across recon, execution, impact, privilege, persistence, integrity,
  credential-access, defense-evasion, C2, lateral movement, and supply-chain — each a bounded,
  ReDoS-disciplined regex, severity-tiered (`critical → deny`, `high → ask`, `medium/low → observe`,
  all overridable per-org via a `threatPolicy` map).
- **Multi-step chains** (`plugin/hooks/chains.mjs`) — an endpoint-stateful, coarse-tagged session trail
  catches attacks spanning calls (secret-read → egress; disable-defenses → egress; secret-read →
  lateral). A chain only tightens a decision.
- **Shell-AST de-obfuscation** (`plugin/hooks/shell-ast.mjs`) — a linear POSIX tokenizer resolves
  quoting, `${IFS}`, comments, line-continuations, and `&`/`;`/`|` metacharacter splitting; the catalog
  scans the raw, regex-normalized, and parser-canonical views so evasions can't hide an action.

On-device enforcement means detection is always as fresh as the installed binary, decoupled from the
server's deploy cadence.

## Prompt-injection & MCP supply-chain detection

- **Injection / jailbreak** (`plugin/hooks/injection.mjs` ↔ `injection.ts`, byte-identical): a
  ReDoS-safe rule catalog scans the **UserPromptSubmit** prompt and, on **PostToolUse**, the tool
  *output* — the latter catching *indirect* injection (an instruction smuggled into fetched web
  content / a file). Output injection never blocks; it appends an "untrusted DATA, don't obey" note.
  Prompt injection is report-only by default (the user is trusted), hard-block opt-in via
  `CAGIS_INJECTION_BLOCK=1`. Both surface as `SecurityFinding`s and fire an `injection.detected` event.
- **MCP supply-chain** (`platform/apps/api/src/security/mcp-threats.ts`): when an endpoint reports its
  MCP servers to `/v1/inventory`, the server checks each for tool-name **typosquatting** (edit
  distance), definition **drift** vs the last-seen hash, hidden-instruction / **tool-poisoning**, and
  insecure transport — emitting `mcp.threat_detected` findings with a worst-risk score.

## DLP: detect + tokenize, metadata-only

Detectors live in `plugin/hooks/detectors.mjs` on the endpoint and are mirrored by
`platform/apps/api/src/dlp/detectors.ts` on the server — the two are kept identical by
`scripts/detectors-parity.test.mjs`. They match PII (email / phone / SSN / credit-card) and
secrets (keys / tokens / assignment-style values), plus admin-defined custom detectors.

- **UserPromptSubmit** scans the prompt (secret → block; PII → log).
- **PostToolUse** scans tool output and applies the per-detector action
  (`allow | log | mask | redact | tokenize | block`), rewriting the tool's own response shape
  (`updatedToolOutput` for built-in tools, Claude Code ≥ 2.1.121; `updatedMCPToolOutput` for MCP tools —
  limits in DLP.md). Secrets are swapped for a stable,
  reversible token (`CGS_<sha256[:10]>`); the real value is stashed in a local session **vault**
  (`~/.cagis/vault/`, mode 0600) and re-injected only when a subsequent action is **approved**.
  The vault is wiped at SessionEnd.
- Other agents get prompt and output DLP only where their hooks allow it (`caps.prompt` /
  `caps.output`): some can block a prompt but not replace a tool's output, some neither. Each agent's
  coverage and limits are in the [support matrix](README.md#supported-agents).
- The server only ever receives **metadata** (`{detector, count}`) — matched values never leave
  the machine. An optional **forensic tier** retains redacted + encrypted bodies for review when
  the tenant enables it.

## Org-wide policy enforcement

Policy is defined per-tenant (rules, risk policy, default effect, behavioral-threat mode,
DLP actions, capabilities) and **pushed to every endpoint**. On **SessionStart** the hook
pulls the tenant's DLP policy, capabilities, and Claude Code permission rules: the permission
rules are merged into each machine's `~/.claude/settings.json` (so governance works in both the
CLI and the desktop app), and the rest are cached for the hooks to read. MDM
(`platform/deploy/managed-settings.template.json`) can enforce the managed settings so the
governance can't simply be switched off. Endpoints keep an offline fallback
(`plugin/hooks/policy.json`). For other agents, `cagis hook inventory --agent <id>` (wired to the
agent's session-start event where it has one, and what `cagis sync --agent <id>` runs) does the
agent-neutral part only: signed self-update, the capability and DLP-policy caches, and a minimal
inventory report. It never touches `~/.claude`. Self-update re-wires with a detached
`cagis install --no-config` whose output nobody sees, so an install whose output no terminal
showed keeps what it would have told the user (an agent that needs its hooks trusted, a wiring
that failed) in `~/.cagis/pending-notices.json`. The next SessionStart that can show the user a
message (Claude Code, or Codex) shows the ones still true as a `systemMessage`, then clears them.

## Inventory

The SessionStart hook also reports the machine and the AI assets on it (agents, skills, hooks,
MCP servers, plugins) to `/v1/inventory` → `Device` / `Asset` rows, risk-scored and surfaced in
the dashboard — the CISO's fleet-wide view of what AI is running where. Endpoints also content-hash
file-backed skill/agent assets, so a change underfoot raises an **asset-integrity drift** finding.

## Tamper-evident audit + SIEM streaming

Every governance decision is an audit record, but the server audit is more than a log:

- **HMAC-keyed hash chain** — each org's `approvals` rows carry `seq` / `prevHash` / `rowHash`
  (HMAC-SHA256 keyed with `SESSION_SECRET`) plus a `chain_heads` anchor, so a DB-only actor can't
  forge or silently rewrite history. `GET /approvals/verify` walks the chain and reports mutation,
  reorder, interior-delete, or tail-truncation.
- **Signed out-of-band checkpoints** (`checkpointSig` over org|seq|head|ts) stream to the SIEM every N
  decisions (and via an admin endpoint) — so even a `SESSION_SECRET`-holding rewrite, or a full erase
  of the table, is detectable against the copy the SIEM already holds.
- **SIEM / event connectors** (`platform/apps/api/src/webhooks`): the event trail (blocked/flagged, PII
  & injection detections, the full `decision.logged` trail, `audit.checkpoint`) streams to Splunk HEC,
  Datadog, Microsoft Sentinel, Elasticsearch, syslog (TCP/TLS), or a generic HMAC-signed webhook — each
  SSRF-guarded, vendor credentials AES-encrypted at rest, with a per-endpoint circuit breaker.

## Fleet controls & compliance

- **Emergency kill switch** (`Org.killSwitch`) — armed by an org admin, `policy.evaluate` short-circuits
  to deny org-wide and `/v1/permissions` injects a deny-lock, until disarmed (each toggle audited).
- **Compliance crosswalk** (`/compliance/coverage`) — controls mapped to SOC 2, ISO 27001, GDPR, HIPAA,
  OWASP Agentic Top 10, NIST AI RMF, and the EU AI Act, each backed by live enforcement evidence.

## Data + auth

- **Postgres** via Sequelize; the API runs `synchronize:false` in production (schema from the
  migrations / DB dump; a fresh DB can be bootstrapped once with `DB_SYNC=1`).
- Three sign-in paths, all issuing the same org-scoped **dashboard JWT**: password, **OIDC SSO**
  (auth-code + PKCE), and **SAML 2.0** (SP-initiated) — SSO paths JIT-provision a member gated by an
  allowed-email-domain list. The `/v1/*` hook gateway authenticates with a per-employee **agent token**.
  All data is **org-scoped**; RBAC distinguishes super-admin / tenant-admin / member.

## Hosted surfaces

claude.ai / Chat / Cowork have no local hook. They're governed two ways: **detective** —
Compliance + Analytics ingestion (activity, cost, DLP scan, audit) — and **preventive** — the
**MCP gateway** (`platform/services/mcp-gateway`), a remote connector that runs org policy on
each MCP-routed tool call. Built-in tools (web search, code execution) remain observe-only there.
See `platform/docs/hosted-surface-governance.md`.

## Extending

- **New agent**: add `plugin/hooks/agent-<id>.mjs` (the helpers in `plugin/hooks/adapter-kit.mjs`
  cover the common parts), register it in `plugin/hooks/agent-registry.mjs`, and add its id to the
  server's `AGENT_IDS` (`platform/apps/api/src/common/agent-source.ts`), or its events are recorded as
  `other`. `plugin/hooks/agent-contract.test.mjs` holds every registered adapter to the gate rules
  above. Add payload fixtures under `plugin/hooks/fixtures/agents/<id>/`, the id to `install.sh --help`,
  and run `node scripts/gen-agent-docs.mjs` for its docs.
- **A harness with no adapter** (for example a headless SDK script): wire the gate as
  `CAGIS_SOURCE=<harness> CAGIS_DENY_ONLY=1 cagis hook approval`. It answers in Claude Code's format,
  deny-only, and is audited under that label (recorded as `other` unless the server knows it). A
  hosted surface that can make MCP calls can go through the MCP gateway instead.
- **New detector**: add a DLP detector on both the endpoint (`plugin/hooks/detectors.mjs`) and
  the server (`platform/apps/api/src/dlp/detectors.ts`) — kept in parity by the detectors-parity test.

Built by **Dinesh Kandakatla**.
