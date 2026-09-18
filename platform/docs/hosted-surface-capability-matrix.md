# CAGIS — capability matrix by surface (what you can and can't govern)

A one-page, honest scope you can hand to a client. It answers the recurring question: *"Can CAGIS see /
gate / DLP my Cowork and Chat activity?"* The short answer: **conversation-level governance is a Claude
Code capability; hosted surfaces (claude.ai Chat, Cowork) are limited to tool-gating and metadata by
Anthropic's platform — not a CAGIS gap.**

## The matrix

| Capability | Claude Code (CLI + desktop Code tab) | claude.ai **Chat** | **Cowork** |
|---|---|---|---|
| See the actual **conversation / transcript** | ✅ (Forensic capture — redacted at rest) | ❌ not exposed by Anthropic | ❌ excluded by Anthropic |
| **DLP** scan + redaction/tokenization of content | ✅ on-device, real-time | ❌ (no content available) | ❌ (no content available) |
| **Gate / block tool calls** (allow / ask / deny) | ✅ native PreToolUse hook | ⚠️ only tools routed **through the CAGIS MCP connector** | ⚠️ only tools routed **through the CAGIS MCP connector** |
| Gate **built-in** tools (web search, code-exec, artifacts) | ✅ | ❌ impossible below Anthropic | ❌ impossible below Anthropic |
| **Metadata activity** (members, API keys, roles, file/skill events) | ✅ | ✅ Compliance connector | ❌ Cowork excluded even from metadata |
| **Usage / cost / adoption** aggregates | ✅ | ✅ Analytics connectors (Enterprise) | ⚠️ limited |
| Per-user identity for policy | ✅ agent token | ✅ via connector OAuth | ✅ via connector OAuth |

## Why the ❌s are hard platform limits (not config)

- **No client hook on hosted surfaces.** claude.ai Chat / Cowork are Anthropic-hosted; there is no
  PreToolUse hook or local script extension point, so real-time content interception is impossible there.
  Verified 2026-06-23 — see `hosted-surface-governance.md`.
- **The Compliance API is metadata-only.** Anthropic's Compliance API (the only hosted-surface feed)
  returns admin/resource **events**, **not** prompts or completions, and **excludes Cowork**. So there is
  nothing to build a conversation view or content-DLP from. See `compliance-api-ingestion.md`.
- **Built-in tools can't be gated.** Only tools you expose *through* the CAGIS MCP connector are gated;
  claude.ai's own built-ins (web search, code-exec, artifacts) run below any layer CAGIS can reach.

## So, to actually get "real transcripts / real data"

- **Conversation content + DLP** → **Claude Code**. Run `install.sh` on each machine (auto-enables
  raw-body OTEL) and turn on **Forensic capture** at the org level (Dashboard → PII/DLP → Forensic review
  → Capture = All, or `PUT /forensics/policy {"mode":"all"}`). Then real, redacted transcripts appear
  under **DLP → Forensic review / Sessions**. This is the surface where CAGIS sees everything.
- **Gate specific tools on hosted surfaces** → deploy the **MCP gateway** and wire the real MCP server
  whose tools you want governed as an upstream (`CAGIS_UPSTREAM_CMD`, pre-installed binary, on a box with
  headroom). Users invoke those tools through the CAGIS connector; each call is gated. Built-ins stay
  ungoverned.
- **Hosted-surface metadata visibility** → the **Compliance connector** (Enterprise): who added a
  member / created an API key / downloaded a skill. Not conversations.

## One-line summary for a client

> CAGIS gives you **full conversation-level governance on Claude Code** (see, DLP, gate). On claude.ai
> **Chat and Cowork**, Anthropic exposes no content and no hook, so CAGIS is limited to **gating the tools
> you route through its connector** and **admin/resource metadata** — this is an Anthropic platform
> boundary, the same for any third-party governance tool.
