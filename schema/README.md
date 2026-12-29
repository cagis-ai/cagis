# CAGIS wire schema

Versioned JSON Schemas for the **agent-agnostic governance contract** — the wire format an endpoint
adapter speaks to CAGIS to govern an AI coding agent's tool calls. This is what makes CAGIS
*AI-agent* governance rather than *Claude-Code* governance: any harness that maps its native pre-tool
event to this shape can be gated, audited, and DLP-scanned by the same server.

## Files (`v1/`)

| Schema | Purpose |
|---|---|
| [`governance-request.json`](v1/governance-request.json) | What an adapter POSTs to gate one tool call (`/v1/policy/evaluate`). |
| [`governance-decision.json`](v1/governance-decision.json) | The server's `allow`/`deny`/`ask` response — on `ask`, the adapter defers to the agent's own native permission prompt. |
| [`dlp-finding.json`](v1/dlp-finding.json) | One metadata-only PII/secret hit (`{detector, count}` — never the value). |
| [`threat-hit.json`](v1/threat-hit.json) | One matched behavioral-threat rule (dangerous action). |

## The contract in one line

```
agent pre-tool event ──(adapter maps to governance-request)──▶ POST /v1/policy/evaluate ──▶ governance-decision
```

`source` identifies the agent (`claude-code`, `codex`, `cursor`, …) from a closed vocabulary — the
server's `AGENT_IDS` (`platform/apps/api/src/common/agent-source.ts`), which the schema enum mirrors.
The server normalises it (trimmed, case-insensitive, aliases such as `gemini` → `gemini-cli`; an
unrecognised value → `other`; a missing one → `claude-code`, for older plugins) and records it on every
audit row, on the session attestation, on the DLP detections and injection findings the hooks report,
and in webhook/SIEM payloads (as `agent`), so a CISO can attribute activity per agent across the fleet
and filter the audit log by it (`GET /approvals?source=<id>`). It is **attribution only**: self-asserted, never used for authorization,
and an unknown value can change the label but never the decision.

## Adapters map to this

- **Claude Code** — `plugin/hooks/claude-approval-hook-v2.mjs` (PreToolUse hook). `describe()` maps
  each tool's input to `subject`/`summary`/`risk`; `scanText` produces `dlp[]`.
- **Codex** — same gate via `plugin/hooks/agent-codex.mjs` (`hook approval --agent codex`, deny-only); maps shell → `Bash`, `apply_patch` → `MultiEdit`, MCP as-is. See `plugin/adapters/codex/`.
- **Beta agents** — Cursor, GitHub Copilot, Gemini CLI, Google Antigravity, Devin, Windsurf, Factory
  Droid, JetBrains Junie, Augment Auggie, Kiro and Cline: the same gate via `plugin/hooks/agent-<id>.mjs`
  (`hook approval --agent <id>`), each built from the vendor's hook documentation and not yet tested
  against the live agent. See `plugin/adapters/<id>/` and the
  [support matrix](../README.md#supported-agents).
- **Retroactive** — `plugin/hooks/cagis-scan.mjs` reconstructs the same request shape from on-disk
  transcripts for a read-only backfill.

A new harness needs: read its pre-tool event → build a `governance-request` with **canonical** tool
names (org rules match on them) → POST it → enforce the `governance-decision`. The decision path is
agent-agnostic; the only server-side change is giving the agent an id — add it to `AGENT_IDS` and to the
`source` enum here together (`schema.test.mjs` fails if they drift). Until then the agent is governed the
same way but recorded as `other`.

## Privacy

Only **metadata** crosses the wire. `subject` carries tokenized (`CGS_…`) content — never a raw
secret — and `dlp[]` carries `{detector, count}`, never the matched value. That is the property that
lets org-wide visibility coexist with secrets staying on the machine.

## Versioning

Breaking changes get a new `schemaVersion` and a new `v{N}/` directory; `v1/` stays frozen. The enums
(`source`, `risk`, `severity`, `category`, `decision`) are kept in sync with the code by `schema.test.mjs`,
which fails if the code (a detector, a threat, an agent id) introduces a value the schema doesn't declare — so these are a live
contract, not stale docs.
