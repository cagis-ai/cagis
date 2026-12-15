# Data-loss prevention (DLP) in CAGIS

CAGIS scans for PII and secrets at every point in the agent lifecycle where sensitive data
can enter or leave. The guiding principle across every tier: **scan locally, report only
`{detector, category, count}` metadata — the matched value never leaves the machine.** The
two exceptions (OTEL direct mode and the LLM gateway) are called out explicitly below.

## Detectors

Twelve regex detectors, defined once and mirrored between server and hooks:

- Server: [`platform/apps/api/src/dlp/detectors.ts`](platform/apps/api/src/dlp/detectors.ts)
- Hooks/collector: [`plugin/hooks/detectors.mjs`](plugin/hooks/detectors.mjs) (keep in sync)

| id | category | notes |
|----|----------|-------|
| `email`, `phone`, `credit_card`, `ssn` | pii | log-only by default; `credit_card` is regex-only (no Luhn) → may over-match |
| `aws_key`, `private_key`, `jwt`, `api_key` | secret | block / redact / escalate; `private_key` spans the full BEGIN..END PEM block |
| `slack_token`, `github_token`, `google_api_key` | secret | distinctive-prefix tokens (`xox…`, `ghp_/gho_/…`, `github_pat_`, `AIza…`) |
| `secret_assignment` | secret | assignment-style secrets — `DB_PASSWORD=…`, `aws_secret_access_key: …`, `client_secret=…`. Lookbehind matches **only the value** (the variable name is left intact); ≥6 chars to skip `secret: true` noise |

Detections are recorded metadata-only (`meta = null`) and surfaced on the **PII / DLP**
dashboard. Ingest endpoints: `POST /v1/policy/evaluate` (action overlay), `POST /v1/dlp/event`
(prompt/output/collector), `POST /v1/otlp/v1/logs` (OTEL direct).

## Tiers

| Surface | Mechanism | Plugin-native? | Enforcement | Content egress |
|---------|-----------|:--------------:|-------------|:--------------:|
| Action inputs (command, file write, fetch, MCP args) | `PreToolUse` hook | ✅ | secret → escalate to `ask`; PII logged | none |
| User prompt | `UserPromptSubmit` hook | ✅ | secret → **block**; PII logged | none |
| Tool output (into model context) | `PostToolUse` hook | ✅ | secret → **tokenize** (default) or redact (`CAGIS_DLP_TOKENIZE=0`); PII logged. Rewrite applied by Claude Code ≥ 2.1.121 (built-in tools) or any version with `updatedMCPToolOutput` (MCP tools) — see *Output rewrite limits* | none |
| Token put-back (reversible) | vault + detok-on-approve (default on) | ✅ | real value re-injected only on an approved action | none |
| Full request/response — **audit** | OTEL raw bodies → local collector | daemon + setup script | visibility only | **none** (collector scans locally) |
| Full request/response — **audit (direct)** | OTEL raw bodies → `/v1/otlp/v1/logs` | settings env | visibility only | **yes** (bodies hit the server, scan-and-discard) |
| Full request — **real-time enforce** | LLM gateway | ❌ separate infra | block / redact / tokenize the assembled request | **yes** (gateway is a full MITM) |

Reversible tokenization is the **default** for output secrets (no env needed): `PostToolUse`
swaps a secret for a stable token (`CGS_<hash>`) and stashes the real value in a session-local
vault (`~/.cagis/vault/`, chmod 600); `PreToolUse` re-injects the real value via
`updatedInput` **only on an approved action**; `SessionEnd` wipes the vault. When the client applies
the rewrite, the model sees only the token, and the hook sends the server `{detector, count}` only. Set
`CAGIS_DLP_TOKENIZE=0` for destructive redaction instead.

### Output rewrite limits

How the rewrite reaches the model, per the Claude Code hooks docs ("PostToolUse decision control"):

- **Built-in tools** (Bash, Read, Grep, Glob, WebFetch, Task, …) → `hookSpecificOutput.updatedToolOutput`.
  Claude Code applies it (since 2.1.121) **only when the value has the tool's own output shape**,
  e.g. Bash `{stdout, stderr, interrupted, isImage}`. A plain string is dropped and the model reads the raw
  result — which is what releases up to 2.1.4 sent. The hook therefore rewrites the string fields of the
  tool's own response and keeps every key, type and array position. Image bytes are left alone.
- **MCP tools** (`mcp__*`) → `hookSpecificOutput.updatedMCPToolOutput`: a string or a content-block array.
- **`policy=block`** replaces each field that carries the match with
  `[CAGIS DLP: tool output suppressed — contained <detector>]`. It cannot use `decision: "block"`: the
  docs say Claude still sees the original output with that.
- **What the rewrite cannot do:** the tool has already run, so its side effects stand; OpenTelemetry tool
  spans capture the original output before the hook runs (so the OTEL audit tiers above see it); clients
  older than 2.1.121 ignore a built-in tool rewrite. The hook cannot see whether the client applied the
  rewrite, so its note to the model says what was detected, says not to repeat it, and says that a raw
  value still visible means the replacement was not applied. It never claims the value is gone.

OTEL collector setup is turnkey: `node <plugin>/hooks/cagis-otel-setup.mjs on` (and `off`).
It points `ANTHROPIC`-unrelated `OTEL_*` env at a local collector daemon that scans bodies and
forwards metadata only.

---

## LLM gateway (deferred — enterprise data-plane)

The one tier that is **not** plugin-reachable and is intentionally deferred. It is a reverse
proxy between Claude Code and `api.anthropic.com` that sees the **complete assembled request**
(system prompt + full message history + tools — everything the hooks cannot see) and can
**block / redact / tokenize in real time** before it reaches the model.

### Routing is easy; the proxy is not

Pointing Claude Code at a gateway is the same `settings.json` `env` mechanism the OTEL setup
uses — set `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`. Claude Code forwards the Messages API
request with the `anthropic-beta`, `anthropic-version`, and `X-Claude-Code-Session-Id` headers.
A setup script could write this exactly like `cagis-otel-setup.mjs`.

The **gateway process itself cannot be a plugin component**, and is categorically heavier and
riskier than every other tier:

1. **Holds the upstream Anthropic credential** and is a full man-in-the-middle on every model
   call — the most sensitive component in the system.
2. **In the critical path.** Hooks and the collector fail open harmlessly; a broken or slow
   gateway means no model → the agent is dead, with added latency on every token.
3. **Must correctly proxy** the streaming Messages API (SSE), prompt caching, tool use, and
   the beta/version/session headers.
4. **Inverts the privacy model** — it sees 100% of content in plaintext by definition. Only
   acceptable strictly on `localhost`; a shared remote gateway routes all org prompt content
   through central infra.

### The gating prerequisite: auth model

A self-hosted gateway forwarding to Anthropic needs valid upstream auth:

- **API-key auth** → the gateway holds/forwards the key. Viable.
- **Claude subscription (OAuth login)** → there may be no API key to forward; the gateway would
  have to pass through the OAuth bearer. **Confirm this is supported and advisable before
  building** — it determines whether a self-hosted gateway is practical at all.

### Reference architecture (local, the only privacy-preserving shape)

```
Claude Code  --(ANTHROPIC_BASE_URL=127.0.0.1:port)-->  CAGIS gateway (localhost)
                                                          |  scan assembled request
                                                          |  block secret / redact / tokenize
                                                          |  (reuse detectors.mjs + vault)
                                                          v
                                                        api.anthropic.com
                                                          |  (stream response back)
                                                          v
                                                        scan response, then to Claude Code
              detections (metadata only) ----------->  CAGIS /v1/dlp/event
```

Design constraints for any build:

- **Fail-open** by default: if the proxy errors, pass the request through unmodified so the
  agent never breaks. (Fail-closed is an option for max security, accepting outage risk.)
- **Streaming passthrough** (SSE) so responses still stream token-by-token.
- Reuse the existing detectors + the tokenization vault; record detections to `/v1/dlp/event`.
- Localhost only for the privacy-preserving deployment; a shared remote gateway is a separate
  org-wide decision that changes the data-flow guarantees.

### When to build

Build this when a customer needs **guaranteed real-time enforcement on the full assembled
request** (not just the hook-visible surfaces) and accepts that the gateway is in the critical
path and handles upstream credentials. Until then, the OTEL audit tier already provides
full-context **visibility**; the hooks provide enforcement on every surface new sensitive data
actually enters from.
