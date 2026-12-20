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

`source` identifies the harness (`claude-code`, `codex`, …) and is recorded on every audit row, so a
CISO can attribute activity per agent across the fleet.

## Adapters map to this

- **Claude Code** — `plugin/hooks/claude-approval-hook-v2.mjs` (PreToolUse hook). `describe()` maps
  each tool's input to `subject`/`summary`/`risk`; `scanText` produces `dlp[]`.
- **Codex** — same gate via `plugin/hooks/agent-codex.mjs` (`hook approval --agent codex`, deny-only); maps shell → `Bash`, `apply_patch` → `MultiEdit`, MCP as-is. See `plugin/adapters/codex/`.
- **Retroactive** — `plugin/hooks/cagis-scan.mjs` reconstructs the same request shape from on-disk
  transcripts for a read-only backfill.

A new harness needs only: read its pre-tool event → build a `governance-request` → POST it → enforce
the `governance-decision`. The server is already agent-agnostic; nothing server-side changes.

## Privacy

Only **metadata** crosses the wire. `subject` carries tokenized (`CGS_…`) content — never a raw
secret — and `dlp[]` carries `{detector, count}`, never the matched value. That is the property that
lets org-wide visibility coexist with secrets staying on the machine.

## Versioning

Breaking changes get a new `schemaVersion` and a new `v{N}/` directory; `v1/` stays frozen. The enums
(`risk`, `severity`, `category`, `decision`) are kept in sync with the code by `schema.test.mjs`,
which fails if a detector/threat introduces a value the schema doesn't declare — so these are a live
contract, not stale docs.
