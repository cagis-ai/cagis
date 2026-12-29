# CAGIS.ai

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![Self-host](https://img.shields.io/badge/deploy-self--host-success.svg)](platform/DEPLOY.md)

**Website:** [cagis.ai](https://cagis.ai) · [Features](https://cagis.ai/features) · [How it works](https://cagis.ai/how-it-works) · [Self-hosting](https://cagis.ai/open-source)

**Guardrails for AI agents.** Govern every move your AI agents make.

> **Open source (AGPL-3.0).** Run the whole control plane on your own infrastructure — audit every line,
> keep your data in your environment. There is one edition and it has every feature: no license fee, no
> seat cap, no paid tier. Questions? Start a [discussion](https://github.com/cagis-ai/cagis/discussions)
> or email [admin@cagis.ai](mailto:admin@cagis.ai).

CAGIS.ai is a governance and control plane for AI coding agents — Claude Code and Codex, plus eleven
more agents in beta (Cursor, GitHub Copilot, Gemini CLI and others: see [Supported agents](#supported-agents)).
Every risky action an agent takes is evaluated **on the endpoint**
against your organization's policy, prompts and outputs are scanned for secrets and PII, the AI assets
on every machine are inventoried, and token usage and cost are metered per person and per team — all
recorded to an immutable audit trail.

**CAGIS** — where AI intelligence meets governance, security, and cost control:

| | |
|---|---|
| **C** — Cost control | Per-user / per-team token & spend metering, budgets, and an optional LLM proxy. |
| **A** — Agent | First-class support for AI coding agents (Claude Code and Codex; eleven more in beta; hosted surfaces via the MCP gateway). |
| **G** — Governance | Native approval policy (auto-approve / explicit-approval / auto-deny) + full audit. |
| **I** — Intelligence | Behavioral threat detection, DLP, and inventory — insight without slowing the agent down. |
| **S** — Security | 60-rule threat catalog, multi-step chain detection, shell-AST de-obfuscation, secret tokenization. |

The name also evokes *cages*: safe containment and control over AI agents — without unnecessarily
restricting what they can do.

```
Agent wants to run Bash / Write / Edit / WebFetch / MCP call …
        │  (PreToolUse hook — can block, fails CLOSED)
        ▼
   CAGIS gate  ──▶  allow  /  ask (native prompt)  /  deny
        │            └─ risk + behavioral-threat catalog + multi-step chains + DLP, enforced ON-DEVICE
        ▼               (offline it decides locally; online it also consults your org policy — and can
   Agent continues        only ever TIGHTEN the org's answer, never loosen it)
   (or is blocked) — every decision audited locally and server-side
```

---

## What's inside

| Path | What |
|---|---|
| **`plugin/`** | The **endpoint**. A zero-dependency Claude Code plugin, with adapters for Codex and the beta agents ([`plugin/adapters/`](plugin/adapters/)) — Node built-ins only, nothing to `npm install`; an optional compiled binary can be built (see [`plugin/BINARY.md`](plugin/BINARY.md)). Runs the PreToolUse **gate**, the **behavioral threat catalog**, **prompt-injection / jailbreak** scanning, PII/secret **DLP** with tokenization, **inventory**, and usage hooks. One-command install. |
| **`platform/apps/api`** | NestJS 11 API (`:8091`) — JWT auth + **SSO (OIDC & SAML 2.0)**, orgs/users/teams, the **policy engine** (`/v1/policy/evaluate`), **emergency kill switch**, **tamper-evident audit** (HMAC-keyed hash chain + `verify` + signed checkpoints), **injection / MCP-threat** findings, **compliance** crosswalk, DLP policy + forensic tier, outbound **SIEM connectors**, **inventory**, usage/cost + connectors, and the `/v1/*` hook gateway. Sequelize → Postgres. |
| **`platform/apps/web`** | Next.js 16 + React 19 + Tailwind 4 dashboard (`:8090`) — login (password + SSO/SAML), My Agent, Team, Policy (+ kill switch), Threats, PII/DLP, Compliance, Usage & cost, Inventory, Audit, Org governance (SSO/SAML + SIEM connectors), Hosted governance, multi-tenant admin. |
| **`platform/services/llm-gateway`** | Optional LLM proxy (`:8093`) — meters tokens/cost, enforces budgets, and can route/failover across providers. |
| **`platform/services/mcp-gateway`** | Optional OAuth MCP connector (`:8092`) — extends governance to hosted surfaces (claude.ai, Cowork). |
| **`schema/`** | Versioned JSON Schemas for the normalized governance events (request, decision, DLP finding, threat hit). |
| **`platform/deploy`** | `migrate.sql` (the schema), systemd units + installer, the nginx config, Kubernetes manifests (`k8s/`), MDM managed-settings template, macOS launchd examples, and the legacy sub-path deploy script. |

---

## Capabilities

**Security — behavioral threat detection (on-device)**
- **60-rule threat catalog** across recon, execution, impact, privilege, persistence, integrity,
  secrets/credential-access, defense-evasion, C2, lateral movement, and supply-chain — with strong
  macOS coverage (keychain, SIP/Gatekeeper, EDR, LaunchAgents, `diskutil`).
- **Multi-step chain detection** — correlates a session's actions to catch attacks that span calls
  (read a secret → exfiltrate it; disable defenses → exfiltrate; steal creds → move laterally).
- **Shell-AST de-obfuscation** — a linear POSIX tokenizer resolves quoting, `${IFS}`, comments,
  line-continuations, and metacharacter splitting so evasions can't hide an action from the rules.
- **Prompt-injection / jailbreak detection** — a ReDoS-safe rule catalog (identical on endpoint and
  server) scans the user's prompt and, critically, **tool output** for *indirect* injection: an
  injected instruction in fetched content is flagged as untrusted DATA, not obeyed. Report-only by
  default; hard-block is opt-in (`CAGIS_INJECTION_BLOCK=1`).
- **MCP supply-chain scanning** — on inventory ingest, connected MCP servers are checked for
  tool-name typosquatting (edit-distance), definition drift, hidden-instruction / tool-poisoning, and
  insecure transport, surfaced as findings with a risk score.
- **PII/secret DLP** with reversible **tokenization** — a detected secret is swapped for a vault token
  so its value never reaches the model, the logs, or the wire (only `{detector, count}` metadata leaves
  the machine).

**Governance — native approval policy + fleet controls**
- Policy decides **allow** (auto-approved), **ask** (deferred to the agent's own permission prompt — no
  custom dialog), or **deny** (blocked). On an agent whose hooks cannot prompt, an ask is enforced as a
  deny. The gate **fails closed** on any error.
- **Local/offline enforcement**: the endpoint runs the same catalog the server does, so it governs even
  with no connectivity — `critical → deny`, `high → ask`, `medium/low → observe` (audit-only), all
  overridable per-org. Online, the server policy is authoritative and the local layer is defense-in-depth
  that can only *tighten* the decision, never loosen it.
- **Emergency kill switch** — an org admin can arm a fleet-wide stop: the gate denies every action and
  the permission set locks, org-wide, until disarmed (each toggle audited).
- **Custom threat rules & DLP detectors** — admin-authored, ReDoS-guarded, enforced identically on the
  endpoint and server.

**Audit — tamper-evident + streamed**
- Every allow/deny/ask is **audited** — locally (metadata only) and server-side (attributed to
  source / session / cwd / user).
- The server audit is an **append-only hash chain, keyed with HMAC-SHA256** (per-org `seq`/`prevHash`/
  `rowHash` + a head anchor): a DB-only actor can't forge or silently rewrite history. `GET /approvals/verify`
  walks the chain and reports any mutation, reorder, interior-delete, or tail-truncation.
- **Signed out-of-band checkpoints** stream to your SIEM (and an admin endpoint) so even a
  server-secret-holding rewrite — or a full erase of the table — is detectable against the copy your
  SIEM already received.
- **Asset-integrity drift** — endpoint content-hashes of skill/agent files raise a drift finding when a
  governed asset changes underfoot.

**Identity & integrations**
- **SSO** — OIDC (authorization-code + PKCE) **and** SAML 2.0 (SP-initiated), per-org, with JIT
  member provisioning gated by an allowed-email-domain list.
- **SIEM / event connectors** — stream the governance event trail (blocked/flagged, PII & injection
  detections, the full `decision.logged` trail, audit checkpoints) to **Splunk HEC, Datadog, Microsoft
  Sentinel, Elasticsearch, syslog (TCP/TLS)**, or a generic HMAC-signed webhook — all SSRF-guarded, no
  custom collector needed.
- **Compliance crosswalk** — controls mapped live to **SOC 2, ISO 27001, GDPR, HIPAA, OWASP Agentic
  Top 10, NIST AI RMF, and the EU AI Act**, backed by real enforcement evidence.

**Cost & intelligence**
- Per-user and per-team **token & cost metering** (via telemetry, or precisely via the LLM proxy),
  budgets, model routing/failover, ROI / "spend saved" analytics, and an **inventory** of the AI assets
  on each endpoint.

**Reach**
- Claude Code and Codex (stable), eleven more coding agents in beta through per-agent adapters (see
  [Supported agents](#supported-agents)), hosted surfaces (claude.ai / Cowork) via the MCP gateway, and one
  normalized event schema and policy endpoint shared by every adapter.

---

## Prerequisites

- **Endpoint:** macOS or Linux with **Node ≥ 22.6** — that is all the dependency-free hooks need. No
  compiled binary is published by default; to ship one (no Node on the endpoint), build it with
  `scripts/build-binary.sh` and serve it from your server — see [`plugin/BINARY.md`](plugin/BINARY.md).
- **Platform:** **Node ≥ 22.12** (the API will not start on older 22.x), **Postgres 14+** (Docker
  Compose config included), and npm.

---

## Install on an endpoint (the easy path)

**One command** (for non-technical users — no config files, no `settings.json` editing):

```bash
curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --url https://<your-cagis-host>/api --token cagis_YOUR_TOKEN
```

Your own CAGIS server serves the installer — there is no central download host. Run with no flags in a
terminal and it prompts for the URL and token instead. It fetches the `cagis` runtime from the same
server (`<url>/downloads`, SHA-256 verified: a version-matched Node bundle, or a compiled binary if you
publish one), installs the governance hooks for Claude Code, wires the Codex adapter when Codex is
installed (`--no-codex` skips adding it; a Codex CAGIS already wired stays wired until `cagis unwire codex`), self-verifies against `/v1/capabilities`, registers the endpoint, and
prints a green **governed** line. Flags: `--url <api-base>`, `--token <t>`, `--no-codex`,
`--agent <id>` (or `--agent=<id>`; repeatable — wire another agent, see [Supported agents](#supported-agents)),
`--all-agents` (every supported agent installed on the machine), `--dry-run`. `install.sh` hands the token to
`cagis install` through the `CAGIS_INSTALL_TOKEN` environment variable, never argv; when you run
`cagis install` yourself (e.g. from MDM), it reads the token from that variable too. `install.sh` itself takes
it only from `--token` or the prompt.

**Or via the Claude Code plugin marketplace** — run these **one at a time**:

```
/plugin marketplace add cagis-ai/cagis
/plugin install cagis@cagis
```

Then reopen Claude Code and run **`cagis install`** in a terminal — that is the step that turns
governance on: it asks for your **server URL** (e.g. `https://<your-cagis-host>/api`) and **agent token**
(`cagis_…`, from the dashboard → **My Agent**), verifies them, saves them to `~/.cagis/config.json`
(mode 600), and wires the hooks into `~/.claude/settings.json` so they run in the CLI and the desktop app.
See [`plugin/README.md`](plugin/README.md) and [`plugin/ONBOARDING.md`](plugin/ONBOARDING.md).

---

## Supported agents

CAGIS governs each coding agent through an **adapter**: a module that reads the agent's own hook payloads,
maps them onto one canonical tool contract (Claude Code's tool names), and answers in the agent's own
format. Every agent gets the same policy engine, threat catalog and DLP; what differs is what each
agent's hooks let CAGIS see and enforce, which the matrix below spells out per agent. How it works:
[`ARCHITECTURE.md` → Agent adapters](ARCHITECTURE.md#agent-adapters).

- **stable** — Claude Code (the reference agent) and Codex (checked against the openai/codex source; see
  [its README](plugin/adapters/codex/README.md)).
- **beta — built from vendor documentation, not yet tested against the live agent.** Each beta adapter
  follows the vendor's published hook reference, and its tests run on payloads written from that
  reference, not captured from the agent. Expect gaps. If you use one, please
  [record real payloads](#record-real-payloads-and-send-them-to-us) and send them to us.

### Install an agent

```bash
cagis install                              # Claude Code: always wired
cagis install --agent cursor               # also wire one more agent (repeat --agent for several)
cagis install --all-agents                 # every supported agent installed on this machine (beta ones too)
cagis agents                               # what is installed, and whether CAGIS governs it
cagis unwire cursor                        # remove CAGIS's hooks from one agent (your own hooks stay)
```

`cagis install --codex` is the same as `--agent codex`. With the one-command installer, pass the same
flags after `sh -s --`, e.g. `… | sh -s -- --url https://<your-cagis-host>/api --token cagis_YOUR_TOKEN --agent cursor`;
it wires Codex by default when Codex is installed. `--no-codex` skips adding it, but does not unwire a Codex
CAGIS already wired: wired agents are remembered and re-wired on every install, so run `cagis unwire codex` to
remove it.

- An agent is wired only if it is installed on this machine. Otherwise `cagis install --agent <id>`
  prints a "not found — skipped" line (`--all-agents` skips it quietly).
- Wired agents are remembered in `~/.cagis/config.json` (`agents`), so every later `cagis install` —
  including the one a signed self-update runs — wires them again.
- Some agents need one more step inside the agent (Codex: trust the new hooks in `/hooks`).
  `cagis install` prints it.

### Support matrix

Generated from the adapter registry (`plugin/hooks/agent-registry.mjs`) by `node scripts/gen-agent-docs.mjs`;
`scripts/gen-agent-docs.test.mjs` fails when it drifts. Each agent's README under
[`plugin/adapters/`](plugin/adapters/) has the same facts, its hook files and its capture snippet.

<!-- BEGIN GENERATED: agent-support-matrix — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| Agent | id | Status | Minimum version | Install | Details |
|---|---|---|---|---|---|
| Claude Code | `claude-code` | stable | 2.1.121 (tool-output rewrite) | `cagis install` (always wired) | [plugin/adapters/claude-code](plugin/adapters/claude-code/README.md) |
| Codex | `codex` | stable | 0.124 | `cagis install --agent codex` | [plugin/adapters/codex](plugin/adapters/codex/README.md) |
| Cursor | `cursor` | beta — built from vendor documentation, not yet tested against the live agent | 3.24 | `cagis install --agent cursor` | [plugin/adapters/cursor](plugin/adapters/cursor/README.md) |
| GitHub Copilot | `copilot` | beta — built from vendor documentation, not yet tested against the live agent | 1.0.86 | `cagis install --agent copilot` | [plugin/adapters/copilot](plugin/adapters/copilot/README.md) |
| Gemini CLI | `gemini-cli` | beta — built from vendor documentation, not yet tested against the live agent | 0.33.0 | `cagis install --agent gemini-cli` | [plugin/adapters/gemini-cli](plugin/adapters/gemini-cli/README.md) |
| Google Antigravity | `antigravity` | beta — built from vendor documentation, not yet tested against the live agent | agy CLI 1.5.30 / Antigravity App 2.41.1 (hooks exist earlier, but older builds have fail-open hook bugs; quoted Windows hook commands need CLI 1.5.8 / App 2.33.0) | `cagis install --agent antigravity` | [plugin/adapters/antigravity](plugin/adapters/antigravity/README.md) |
| Devin | `devin` | beta — built from vendor documentation, not yet tested against the live agent | 3000.11.205 | `cagis install --agent devin` | [plugin/adapters/devin](plugin/adapters/devin/README.md) |
| Windsurf (legacy Cascade hooks) | `windsurf` | beta — built from vendor documentation, not yet tested against the live agent | 1.12.41 | `cagis install --agent windsurf` | [plugin/adapters/windsurf](plugin/adapters/windsurf/README.md) |
| Factory Droid | `droid` | beta — built from vendor documentation, not yet tested against the live agent | 1.26.0 | `cagis install --agent droid` | [plugin/adapters/droid](plugin/adapters/droid/README.md) |
| JetBrains Junie | `junie` | beta — built from vendor documentation, not yet tested against the live agent | a Junie CLI with hooks (hooks docs dated 2026-12-15; no minimum version is published) | `cagis install --agent junie` | [plugin/adapters/junie](plugin/adapters/junie/README.md) |
| Augment Auggie | `auggie` | beta — built from vendor documentation, not yet tested against the live agent | 1.2.0 | `cagis install --agent auggie` | [plugin/adapters/auggie](plugin/adapters/auggie/README.md) |
| Kiro | `kiro` | beta — built from vendor documentation, not yet tested against the live agent | Kiro CLI 3.0 (V3 harness — global hooks) | `cagis install --agent kiro` | [plugin/adapters/kiro](plugin/adapters/kiro/README.md) |
| Cline | `cline` | beta — built from vendor documentation, not yet tested against the live agent | 3.36 (hooks; CAGIS wires macOS/Linux) — verified against the Cline v4 VS Code extension and the SDK/CLI source | `cagis install --agent cline` | [plugin/adapters/cline](plugin/adapters/cline/README.md) |

<details>
<summary><b>Claude Code</b> (<code>claude-code</code>) — stable</summary>

**Covers:** PreToolUse gate (Bash, Write, Edit, MultiEdit, NotebookEdit, WebFetch, Task, MCP) with ask + input rewrite; prompt and output DLP; inventory; forensic capture.

**Limits:**

- plugin-provided hooks do not run in the desktop app — `cagis install` wires \~/.claude/settings.json instead

</details>

<details>
<summary><b>Codex</b> (<code>codex</code>) — stable</summary>

**Covers:** PreToolUse gate on shell commands (Bash / exec_command), apply_patch file edits and MCP tools (deny-only); prompt DLP (UserPromptSubmit); tool-output DLP on shell and MCP results (PostToolUse — the model receives the redacted text instead of the result).

**Limits:**

- ask is enforced as deny (Codex hooks cannot prompt for approval)
- detokenized input is never re-injected (no updatedInput)
- user hooks run only after a one-time trust review in Codex (/hooks), and again after CAGIS changes them; managed hooks (/etc/codex) need none
- not gated: write_stdin to a running exec session, view_image, hosted web search, and other non-shell built-ins
- a multi-file apply_patch is ONE MultiEdit (one audit row) whose file_path lists every path on its own line; local path rules, the threat scan and chain tags are applied to EACH path (the strictest result wins), and a patch CAGIS cannot fully read is denied
- onFailure:block (a crashed or timed-out gate blocks the tool) needs Codex 0.173+; older Codex runs the tool
- SessionStart is not wired: capability / DLP-policy caches refresh only when Claude Code starts a session or on `cagis sync`
- SessionEnd is not wired: a Codex session's local token vault and chain trail are not wiped when it ends

</details>

<details>
<summary><b>Cursor</b> (<code>cursor</code>) — beta — built from vendor documentation, not yet tested against the live agent</summary>

**Covers:** Native \~/.cursor/hooks.json gate, deny-only and failClosed: agent shell commands (beforeShellExecution), MCP tool calls (beforeMCPExecution, as mcp\_\_\<server\>\_\_\<tool\>), file writes/edits, deletes, sub-agent launches and web fetches (preToolUse); prompt DLP that can block (beforeSubmitPrompt); output DLP for MCP results only (postToolUse); Cursor-shaped payloads reaching CAGIS's imported Claude Code hooks are recognised and answered in Cursor's format.

**Limits:**

- Deny-only: Cursor ignores ask for MCP calls and preToolUse (and has not applied it reliably to shell), so every CAGIS ask is enforced as a deny with an explanation — there is no in-editor approval prompt.
- allow is not authoritative: a CAGIS allow only means 'no objection'; Cursor's run mode, allowlists and other hooks still decide (any deny wins).
- No input rewrite: preToolUse updated_input is not used, so a command that contains CAGIS DLP display tokens runs with the tokens, not the original values.
- Fail-open cases: CAGIS sets failClosed on its gate entries (a crash, timeout or missing node blocks the call); the prompt, output, usage and session hooks stay best-effort and fail open. A deny is also exit 2, so a lost stdout (a past Cursor bug) still blocks.
- \~/.cursor/hooks.json is user-writable: a user, or an agent command running outside Cursor's sandbox, can remove the gate. For enforcement push the same entries in the system hooks.json (/Library/Application Support/Cursor/hooks.json, /etc/cursor/hooks.json, C:\\ProgramData\\Cursor\\hooks.json) via MDM; dashboard team hooks cannot set failClosed.
- First-prompt race: hooks may not be loaded before the first prompt after a restart unless the enterprise setting 'Block until hooks are ready' is on.
- Not gated: file reads (beforeReadFile is not wired), Grep/Glob/search, WebSearch, built-in browser actions, Tab completions, the user's own terminal, web tools before Cursor 3.35, and hosted cloud agents (they run only project/team/enterprise hooks and no MCP hooks).
- Self-hosted workers run \~/.cursor/hooks.json, but for URL MCP servers that run on the vendor's backend only preToolUse and postToolUse fire, and the gate's preToolUse entry does not cover MCP:\<tool\> (that payload names no MCP server, and local MCP calls would be gated twice): those MCP calls are NOT gated — restrict them with the enterprise MCP allowlist or route them through the CAGIS MCP gateway.
- Delete is gated as a synthesized `rm -f -- <path>` Bash call, so the org's Bash rm rules apply. The Write/Delete/Task/WebFetch input shapes are undocumented: a call CAGIS cannot read in exactly one way (no path, a relative path it cannot anchor, two different files, edit fields next to full content) is denied (fail closed), never allowed.
- MCP rules see mcp\_\_\<server\>\_\_\<tool\> with the server from mcp_server_name (the user's mcp.json key), never from the tool name; an MCP call without a server name, with a tool named like another server's (mcp\_\_… / MCP:…), with an ambiguous `__`, or with arguments that are not a JSON object, is denied.
- On the gate, a tool name CAGIS does not know (anything but the shell, write/edit, delete, Task, WebFetch, MCP:\<tool\> and the read-only Read/Grep/WebSearch) is denied rather than evaluated under a name no rule targets.
- Output DLP and injection scanning cover MCP results only (updated_mcp_tool_output); built-in tool output (shell, file reads) cannot be rewritten by Cursor. A built-in result that reaches CAGIS through imported Claude Code hooks gets a warning that CAGIS could not remove what it found — the model still reads the original.
- Prompt DLP: a prompt blocked by beforeSubmitPrompt may still reach the model on the next turn (Cursor desktop known issue); headless cursor-agent -p does not run beforeSubmitPrompt.
- Third-Party Imports (on by default) also runs CAGIS's Claude Code hooks inside Cursor: CAGIS recognises the Cursor payload and answers in Cursor's format, but a call may be evaluated twice and the imported matchers do not cover every Cursor tool name — turn the Claude Code hook import off once the native hooks are wired.
- Windows: hooks run through PowerShell (the wired command starts with `&`) and exit 2 blocks only from Cursor 3.34. The UTF-8 BOM PowerShell may put in front of stdin is dropped before the payload is parsed, so such a call is evaluated like any other.
- Self-hosted workers before agent CLI 2026.11.19 send no conversation_id: their calls get a local session id and no server session attribution.
- The Grok TUI and the legacy cursor-agent CLI apply their own hook rules (the TUI allows on malformed output unless failClosed; the CLI may not load the user hooks.json); coverage there is best-effort. The Grok TUI renames Claude's tools and its own tool names are undocumented: a TUI call whose tool name CAGIS does not know is denied. A `cursor-agent` command alone (it may be the TUI) does not count as Cursor being installed.

</details>

<details>
<summary><b>GitHub Copilot</b> (<code>copilot</code>) — beta — built from vendor documentation, not yet tested against the live agent</summary>

**Covers:** Copilot CLI preToolUse gate (ask supported interactively) on bash / powershell commands and text typed into a running shell, file create / edit / str_replace_editor / apply_patch, web_fetch, task sub-agents, run_program and MCP tools; prompt DLP via userPromptTransformed (a blocked prompt is replaced by a notice before the model sees it); tool-output DLP via postToolUse modifiedResult (the model reads the redacted text).

**Limits:**

- a hook that times out is fail-open in Copilot (the tool runs): the gate is wired with timeoutSec 60 and bounds its policy call (CAGIS_EVAL_TIMEOUT_MS, 6 s by default — a larger value set in the environment is not clamped), and the gate's own watchdog renders the CAGIS_FAIL_MODE decision (deny by default) at 48 s, before timeoutSec — only a gate stuck in synchronous work, or one that never got to start, still reaches the timeout and lets the call through; a gate that crashes or cannot start denies
- any repository the user opens can switch every non-policy hook off — CAGIS included — with "disableAllHooks": true in .github/copilot/settings.json; only admin-deployed policy hooks survive it: for enforcement deploy cagis-gate.json as a root-owned, not group/world-writable /etc/github-copilot/policy.d/cagis-gate.json (Windows: C:\\ProgramData\\GitHub\\Copilot\\policy.d) and set allowManagedHooksOnly in managed settings
- user hooks are also off when \~/.copilot/settings.json sets disableAllHooks or managed settings set allowManagedHooksOnly / strictPluginOnlyCustomization — detect reads the managed-settings.json file and, on macOS, the MDM plist (com.github.copilot; a binary plist that sets one of those keys is reported as unverified, not governed); server-managed settings (copilot/managed-settings.json in the enterprise's .github-private repo) and the Windows registry policy (HKLM\\SOFTWARE\\Policies\\GitHubCopilot) cannot be read locally, so a governed machine there can still have user hooks switched off
- the gate is in its own file (hooks/cagis-gate.json) and the best-effort hooks in hooks/cagis.json: Copilot rejects a whole file for a structural error and does not document unknown event names, so a CLI that rejects userPromptTransformed (no changelog entry names its first release) loses only prompt / output DLP, never the gate
- the Copilot cloud agent (GitHub.com) runs only the repository's .github/hooks from the default branch — user hooks, and so CAGIS, do not run there; repository .github/hooks files are not inspected by detect
- an MCP tool whose `server-tool` name cannot be split unambiguously (more than one "-", e.g. brave-search-brave_web_search) keeps its raw name: mcp\_\_server\_\_tool rules do not match it, and the gate never auto-allows it (ask; deny when Copilot cannot ask)
- Copilot's built-in GitHub MCP server reports its tools as github-mcp-server-\<tool\> and is gated as mcp\_\_github-mcp-server\_\_\<tool\> — its own server name, not github — so an org rule meant for "the GitHub MCP" must name both servers, e.g. ^mcp\_\_(github\|github-mcp-server)\_\_ (a rule on ^mcp\_\_github\_\_ alone does not stop Copilot's built-in GitHub tools)
- toolArgs that CAGIS cannot read (not JSON, not an object) and an apply_patch it cannot split into files are denied whatever the policy says; a call with no recognisable command / file path / url is never auto-allowed (ask)
- a gate payload that is not JSON at all is an ask (the core's rule for every agent), not a deny — Copilot always sends JSON
- the argument names of create / edit / str_replace_editor (path, file_text, old_str, new_str) are not documented by GitHub — CAGIS reads several spellings, scans an unrecognised shape whole, and treats a call without a path as unreadable
- ask is interactive only: Copilot turns it into a deny in autopilot and the cloud agent
- detokenized input is never re-injected (no updatedInput): CAGIS renders an allow as `{}` so the user's own deny rules still apply, and re-injecting would mean answering with modifiedArgs in Copilot's own (undocumented) argument names — the tool sees the CGS\_ token instead of the value
- not gated: read-only built-ins (view, grep / rg, glob, web_search, read_bash, list_bash), ask_user, update_todo, skill, list / read / write_agent, and any future single-word built-in (the gate matcher lists the mutating tools; every MCP name with "-" or "/" is gated)
- postToolUse fires only on success: failed tool results (postToolUseFailure) are not DLP-scanned; permissionRequest, agentStop / subagentStop and notification are not wired
- sessionEnd hooks share a 1.5 s budget when Copilot quits (the vault / trail wipe runs first; the end beacon may be cut off), and in -p mode sessionEnd fires after every turn
- the VS Code-compatible PascalCase events are not wired by CAGIS; their payloads are read when routed to --agent copilot, and recognised (sniffed) when a CAGIS Claude-style hook in a repository's .claude/settings.json runs under Copilot; hooks in the VS Code Copilot agent and the Copilot app are unverified — CAGIS targets the Copilot CLI

</details>

<details>
<summary><b>Gemini CLI</b> (<code>gemini-cli</code>) — beta — built from vendor documentation, not yet tested against the live agent</summary>

**Covers:** BeforeTool gate on run_shell_command, write_file / replace, web_fetch, invoke_agent (sub-agents), discovered tools and MCP tools (deny-only); prompt DLP (BeforeAgent); tool-output DLP on shell (background output too: read_background_output), file-read, directory, search, web and MCP results (AfterTool — the model receives the notice and the redacted text instead of the result); asset usage (skills, sub-agents, MCP); SessionStart sync and SessionEnd cleanup.

**Limits:**

- ask is enforced as deny (Gemini skips an ask for trusted MCP servers and lets it override a policy deny)
- detokenized input is never re-injected (no hookSpecificOutput.tool_input), and another hook's tool_input rewrite runs after the CAGIS decision
- ACP / IDE mode (gemini --acp) fires no BeforeTool, AfterTool or SessionStart hooks — tools run ungoverned there
- `!` shell mode and `@path` file inclusion run directly from the prompt, without hooks
- untrusted folders run no settings hooks (GEMINI_RESTRICTED_MODE=true or GEMINI_CLI_TRUST_WORKSPACE=false force that everywhere)
- a trusted project's .gemini/settings.json can turn hooks off (hooksConfig.enabled) or disable the CAGIS hook by its command (hooksConfig.disabled is a union of all scopes)
- Gemini fails open when the gate times out, exits 1, or prints nothing — so a missing cagis-bin.mjs (node exit 1) fails open; a missing node or cagis binary (bash exit 127) blocks every gated tool on macOS/Linux, but on Windows (hooks run in PowerShell) it fails open (`cagis agents` reports each). The gate's own watchdog answers first: at the agent's timeout minus a safety margin it renders the CAGIS_FAIL_MODE decision (deny by default) — only a gate stuck in synchronous work, or one that never got to start, still reaches the agent's timeout (24 s here)
- Gemini enforces only a top-level decision: CAGIS's own deny, a render that fails (answered again with Gemini's own deny) and the fail-closed deny for a caller CAGIS cannot identify (it carries a top-level decision: block) all block. An older cagis that does not know gemini-cli (for example a \~/.cagis/cli rolled back by hand) answers in Claude Code's format, which Gemini reads as an allow — keep the wired cagis current
- tool-output DLP replaces the whole result: Gemini marks the call failed and shows "Tool result blocked: …" to the user
- web_fetch: Gemini fetches the `url` parameter (direct-fetch mode) or every URL in the prompt (default mode) and a hook cannot tell which, so the WebFetch url lists every one, one per line; a call naming several is never auto-allowed. A github.com …/blob/ URL may be fetched from raw.githubusercontent.com
- write_file / replace: Gemini removes NUL characters from file_path and may drop a leading `@`; CAGIS checks the path Gemini writes and never auto-allows either form
- run_shell_command: rules see only the command — a dir_path outside the project directory or an additional_permissions (sandbox expansion) request is never auto-allowed
- an MCP call without mcp_context (rare) is never auto-allowed: its server/tool split is ambiguous
- a relative GEMINI_CLI_HOME is refused: Gemini resolves it against its own working directory, so the settings file it reads cannot be known
- not gated: read-only tools, google_web_search, write_todos, ask_user, plan-mode tools; browser-agent tools reach hooks under unverified names
- with environment-variable redaction on (or under GitHub Actions) Gemini strips \*TOKEN\*/\*SECRET\* variables from hooks: CAGIS then uses the token in \~/.cagis/config.json
- JSONC: comments inside the "hooks" block of settings.json are not kept when CAGIS rewrites it (the original is backed up)

</details>

<details>
<summary><b>Google Antigravity</b> (<code>antigravity</code>) — beta — built from vendor documentation, not yet tested against the live agent</summary>

**Covers:** PreToolUse gate on EVERY tool (matcher \*): run_command and manage_task send_input → Bash, write_file / edit_file → Write / Edit / MultiEdit, read_file → Read, read_url_content → WebFetch, search_web → WebSearch, invoke_subagent / schedule → Task, MCP (call_mcp_tool, eager mcp\_\*) → mcp\_\_\<server\>\_\_\<tool\>, any other tool by its raw name; ask → force_ask; prompt DLP on every model call (PreInvocation terminate); tool-output DLP (PostToolUse overwriteResult).

**Limits:**

- user hooks FAIL OPEN in Antigravity: a crashed, missing or timed-out hook, a non-zero exit, invalid JSON or an unknown decision lets the tool run. CAGIS always answers with exit 0 and one JSON object. The wired gate ends in a fallback that prints a deny (`|| printf '<deny JSON>'` on macOS/Linux, `|| echo <deny JSON>` on Windows), so a missing runtime or a crash still denies, but a gate that times out (60 s) still fails open. The gate's own watchdog answers first: at the agent's timeout minus a safety margin it renders the CAGIS_FAIL_MODE decision (deny by default) — only a gate stuck in synchronous work, or one that never got to start, still reaches the agent's timeout (48 s here)
- Windows: the gate's cmd.exe fallback echoes the deny JSON unquoted (cmd.exe would print single quotes literally, which is invalid JSON and fails open). It is not live-tested yet, so on Windows a missing or crashed runtime may still let tools run (`cagis agents` says so)
- \~/.gemini/config/hooks.json is user-editable: deleting the CAGIS group or setting `enabled: false` turns governance off (`cagis agents` reports it). There is no documented locked or organization-required hook location
- the CAGIS group has a fixed name (cagis-governance), and how Antigravity merges groups with the same name from different files is not documented: a trusted workspace's .agents/hooks.json (or a parent folder's) that defines a group with the same name — say with `enabled: false` — may shadow it. `cagis agents` reads only the global file. A trusted workspace's hooks can already run any command as you, so trust only repositories you trust
- not governed: Antigravity Web / Remote Agents (including `agy --remote-agent`), the Python SDK, and the legacy standalone ACP extension. The standalone IDE 2.x and the Eclipse extension are unverified (community tests saw no hook calls)
- only the global hooks file is wired: a workspace .agents/hooks.json is inert until the workspace is trusted
- eager MCP tools (mcp\_\<server\>\_\<tool\>) with more than one '\_' cannot be split reliably: CAGIS reads them by the first '\_' and never auto-allows them. Lazy call_mcp_tool (the default) is exact
- manage_task send_input (typing into a background task, e.g. a shell started with IsDaemon) is gated as Bash with the Input as the command, even when the task is not a shell. manage_task list/status/kill, define_subagent, send_message and the browser tools are gated under their raw names
- run_command with BypassSandbox is never auto-allowed (force_ask; denied in headless runs): the policy call carries only the command, so policy cannot tell it from a sandboxed run
- a file path that starts with \~ or names an environment variable ($HOME, %USERPROFILE%) is not resolved (whether Antigravity expands it is not documented); it is kept as sent and never auto-allowed. Two spellings of one argument with different values (Path and path) are never auto-allowed either
- no input rewrite (updatedInput / overwrite): a CGS\_ token the model copies from redacted output reaches the tool as the token, not the secret
- prompt DLP runs on every model call: PreInvocation fires before each one, and invocationNum is not a per-turn counter (a resumed conversation starts above 0), so CAGIS cannot tell the first call of a turn. A blocked prompt stops the turn at its first call, but a non-blocking DLP or injection finding is reported once per model call of that turn
- prompt DLP stops the turn before the model call (PreInvocation terminate), but the prompt is already in the conversation history; whether a later turn sends it to the model is not documented — rotate a blocked secret
- tool-output DLP needs CLI 1.5.22 / App 2.38 (`result`, `overwriteResult`). A failing output hook leaves the original output. An injection warning without a DLP rewrite is not shown to the model (native PostToolUse has no context channel). The runtime `error` text is not scanned
- every tool call (reads, search and MCP included) goes through the gate (matcher \*). A native read (read_file / view_file → Read) is allowed without a policy call, as Claude Code never gates reads; every other tool, search included, follows the org's medium-risk policy. Offline, a tool with no policy.json rule asks
- version floors are not checked: before CLI 1.5.30 / App 2.41.1 Antigravity has fail-open hook bugs (ask/deny ignored on some tools before CLI 1.5.27, force_ask bypassed for file reads and writes before 1.5.24, an empty decision read as deny before 1.5.30). Hook calls under `--dangerously-skip-permissions` / Turbo are unverified
- headless `agy -p`: force_ask cannot prompt and is denied (fail closed)
- there is no SessionEnd event (Stop fires every turn): a conversation's local token vault and chain trail are not wiped when it ends, and forensic transcript capture is not wired

</details>

<details>
<summary><b>Devin</b> (<code>devin</code>) — beta — built from vendor documentation, not yet tested against the live agent</summary>

**Covers:** PreToolUse gate on EVERY Devin tool call (matcher "", fail_closed): shell (exec, write_to_process → Bash), file writes, edits, apply_patch and notebook edits, web fetch / search, sub-agents and MCP tools (mcp\_\_\*, mcp_call_tool, mcp_read_resource) — deny-only; prompt DLP (UserPromptSubmit, blocked with exit 2); tool-output DLP via PostToolUse updatedToolOutput (best-effort, unverified).

**Limits:**

- ask is enforced as deny (Devin hooks cannot prompt); an allow is CAGIS's empty "no objection", never decision:approve, so Devin's own and the org's permission rules still apply
- detokenized input is never re-injected (no updatedInput): Devin MERGES updatedInput into its native arguments, whose field names are documented only for exec
- fail_closed:true (a crashed, timed-out or unreadable gate blocks the tool) is documented only in the Devin CLI changelog (v3000.11.205) and its placement is assumed; on older builds — or if Devin ignores it — such a failure lets the tool run. install / `cagis agents` read `devin --version` best-effort: below 3000.11.205 the key is not written; when the version cannot be read (no Devin CLI on PATH, e.g. Devin Desktop only) it is written and reported as unverified
- tool-output redaction is best-effort and unverified: the redacted text is sent as PostToolUse hookSpecificOutput.updatedToolOutput, a string (CLI changelog v3000.11.205; the accepted type is undocumented). A build that ignores it shows the model the raw output; a build that rejects the type may treat the whole hook answer as unreadable (a non-blocking error), and then the CAGIS notice (additionalContext) is lost too
- only exec's tool_input is documented: other tools are read by Claude Code field names and common aliases, from EVERY alias (two aliases naming different paths / URLs / commands / patches / MCP servers make the call ambiguous: every value is checked and it is never auto-allowed); content under an unknown key is scanned as JSON; a call whose path, URL, patch headers or MCP server CAGIS cannot find is never auto-allowed
- an exec / write_to_process carrying a field CAGIS does not know (anything beyond command, shell_id, description, timeout, background and cwd — e.g. env or stdin) is never auto-allowed (Devin enforces that as a block): capture real payloads to widen the list
- every tool call reaches the gate; a native read (read / grep / glob / notebookRead) is allowed without a policy call, as Claude Code never gates reads. Every other call gets a policy decision; offline with no matching local policy.json rule the default is ask, which Devin enforces as deny
- mcp_read_resource / mcp_list_tools are gated as mcp\_\_\<server\>\_\_mcp_read_resource / mcp\_\_\<server\>\_\_mcp_list_tools, so server-scoped rules fire (a resource read naming no server is never auto-allowed; listing every server's tools is not server-scoped); kill_shell, get_output, mcp_list_servers, browser, web and other unmapped tools keep their native names (the gate scans their whole input at medium risk)
- Devin also loads the CAGIS Claude Code hooks from \~/.claude/settings.json (read_config_from.claude, on by default): their matcher misses exec / write / edit; payloads through them are recognised as Devin's only for Devin-native tool names (prompt_id is no signal — Claude Code sends it too), so MCP calls through them are answered in Claude Code's format, and a call both match (MCP tools) is evaluated twice
- hooks do not run in Restricted Mode (untrusted workspaces); whether they run in Bypass mode, inside sub-agents or for Local Hands calls is undocumented; Devin Cloud sessions and third-party ACP agents inside Devin Desktop are not governed
- the user config is user-writable and hooks from every source only ADD up — back CAGIS with org-enforced Devin permission rules (deny/ask) as a fail-closed second layer
- Windows: %APPDATA%\\devin\\config.json is documented, but the shell Devin runs hook commands with is not — not live-tested; XDG_CONFIG_HOME is not honoured (Devin documents only \~/.config/devin)
- SessionStart (inventory) runs before the first turn and Devin waits for it (≤ 15 s); the forensic transcript hook is Claude Code only
- legacy Cascade hooks (Windsurf ≤ 3.8, the JetBrains plugin) are the separate `windsurf` adapter

</details>

<details>
<summary><b>Windsurf (legacy Cascade hooks)</b> (<code>windsurf</code>) — beta — built from vendor documentation, not yet tested against the live agent</summary>

**Covers:** Exit-code gate (deny-only) on Cascade terminal commands (pre_run_command → Bash), file writes/edits (pre_write_code → MultiEdit; a new file → Write) and MCP tool calls (pre_mcp_tool_use → mcp\_\_\<server\>\_\_\<tool\>); prompt DLP block (pre_user_prompt); MCP usage telemetry (post_mcp_tool_use); no tool-output DLP (Cascade post-hooks cannot redact).

**Limits:**

- ask is enforced as deny (Cascade hooks can only block with exit 2), and detokenized input is never re-injected (no input rewrite)
- Cascade proceeds on any exit code but 2, so the wired gate maps every failure to 2 — `<cmd> || exit 2` (bash -c), `…; if ($LASTEXITCODE -eq 0) { exit 0 } else { exit 2 }` (powershell -Command): a gate whose node, cagis-bin.mjs or binary is gone BLOCKS every gated action until `cagis install` re-wires it. It still fails open when Cascade times out or kills the hook (no timeout field, no fail-closed option — the gate's own watchdog denies at 24 s, assuming a 30 s budget), and when an older or hand-written entry lacks the mapping (detect flags it). The prompt and usage hooks fail open by design
- file reads (pre_read_code) are not gated — parity with Claude Code's PreToolUse matcher; a read of a secret file is not blocked
- no hook exists for Cascade web search, URL reads, @web/@docs, codebase search, browser previews or deploys — those are not governed
- no tool-output DLP: post_run_command carries no output and post_mcp_tool_use cannot redact its result
- no session events: capability / DLP-policy caches refresh only when Claude Code starts a session or on `cagis sync`, and a Cascade conversation's chain trail is not wiped when it ends
- workspace .windsurf/hooks.json and the system hooks.json also run (merged, system → user → workspace); a workspace can add hooks but not remove the user's. The user file is user-writable — deploy the same entries in the system hooks.json (/Library/Application Support/Windsurf, /etc/windsurf, C:\\ProgramData\\Windsurf) for tamper resistance
- Devin Desktop ≥ 3.9.19 removed Cascade: these hooks do not govern Devin Local (use `cagis install --agent devin`). When Devin Desktop is found (Devin.app, its per-user data folder or \~/.codeium/windsurf/bin/devin-desktop) the editor surface is reported NOT governed — CAGIS cannot read the app version, so a Devin Desktop pinned at 3.8 or earlier is reported too
- on macOS/Linux a hook with only "powershell" is skipped; on Windows Cascade runs hooks through powershell -Command, so CAGIS writes `& '<runtime>' … ; exit $LASTEXITCODE` (without it a deny's exit 2 becomes 1 and the action proceeds)
- the JetBrains plugin is detected from a codeium/windsurf folder in a JetBrains IDE's default plugins folder (\<config\>/\<IDE\>\<ver\>/plugins; \~/.local/share/JetBrains/\<IDE\>\<ver\> on Linux) or an existing \~/.codeium/hooks.json — a plugin installed elsewhere (a custom idea.plugins.path, Android Studio) is not found: create \~/.codeium/hooks.json as {} and re-run `cagis install --agent windsurf`
- pre_user_prompt (prompt DLP) needs Windsurf 1.12.41+; the gate works from 1.12.31
- a gated call whose tool_info has a field beyond the documented ones (or a write with no edits) is never auto-allowed — deny-only, so it is blocked until the adapter learns the field

</details>

<details>
<summary><b>Factory Droid</b> (<code>droid</code>) — beta — built from vendor documentation, not yet tested against the live agent</summary>

**Covers:** PreToolUse gate (deny-only) on every tool except Read, LS, Glob, Grep, WebSearch, TodoWrite, Skill, AskUser, ExitSpecMode — Execute (shell), Create / Edit / ApplyPatch (files), FetchUrl, Task, MCP and connector tools, GenerateDroid, Script and tools Droid adds later; ask is enforced as deny, and an allow defers to Droid's own permission prompts; prompt DLP (UserPromptSubmit); no tool-output DLP.

**Limits:**

- ask is enforced as deny — Droid's permissionDecision "ask" leaves its normal permission flow in place rather than forcing a prompt
- an allow is not an override: CAGIS answers it with no output, so Droid's own permission prompts (auto-low / medium / high) still apply
- user-level hooks can be switched off from a higher level — hooksDisabled: true in a repository's .factory settings or in a `--settings` file passed to droid / droid exec (the highest level that sets it wins); for enforcement deploy the hooks in the org-managed settings with allowManagedHooksOnly: true (only an org hooksDisabled stops org hooks)
- interactive Droid asks for folder trust and runs no hooks — CAGIS's included — until the folder is trusted; `droid exec` does not ask, and runs a repository's own project hooks (and hooks of plugins the project enables) without trust
- not gated: Read, LS, Glob, Grep, WebSearch, TodoWrite, Skill, AskUser, ExitSpecMode (read-only, or Droid's own UI). Every other tool reaches the gate, so a tool CAGIS has no canonical name for — GenerateDroid, Script, connector tools (their hook names are not documented), tools Droid adds later — is judged under its raw name at medium risk, and an org policy that asks for medium-risk tools denies it on Droid; tool calls inside a Script are gated again as themselves (Droid 1.26.0+)
- tool calls made inside a Task subagent's session are not documented to reach PreToolUse (Factory documents only SessionStart and SubagentStop there): only the Task launch itself is known to be gated — limit subagents' tools, or deny Task, where that matters
- another hook's updatedInput is applied after CAGIS approves: Droid merges every hook's updatedInput in configuration order whatever the decision, so a project or plugin hook can rewrite an Execute command CAGIS already approved, and CAGIS never sees the result — deploy CAGIS as org-managed hooks with allowManagedHooksOnly: true
- with Droid's sandbox on (sandbox.enabled), hook commands run inside it: the CAGIS gate may not reach the CAGIS server (it then decides offline, blocking what policy.json does not allow) or keep its state in \~/.cagis (chain trail, vault) — allow both in the sandbox settings; cagis install warns when the sandbox is on
- CAGIS's Claude Code plugin installed into Droid (Droid runs Claude Code plugins) is not enough: Droid tests its PreToolUse matcher, a regex, against Droid names, so it gates only Edit and Task — Execute, Create, ApplyPatch, FetchUrl and MCP calls run ungated — and it fails open (no onFailure: "block"); run `cagis install --agent droid` (detect reports the plugin)
- no tool-output DLP: Droid's PostToolUse cannot replace a tool result
- detokenized input is never re-injected (no updatedInput — Droid merges and re-validates it)
- the input fields of Edit, ApplyPatch, FetchUrl and Task are not documented by Factory: CAGIS reads the Claude-style names and close variants, adds every Edit field it does not read to the text DLP and the rules scan, and never auto-allows a call whose command, path or patch it cannot read
- a multi-file ApplyPatch is ONE MultiEdit (one audit row) whose file_path lists every path on its own line
- the MCP tool name in hook input is not documented: CAGIS accepts both \<server\>\_\_\_\<tool\> and mcp\_\_\<server\>\_\_\<tool\>
- detect reads \~/.factory and the local org-managed settings file only: Factory's remote org settings and a repository's project hooks are invisible to it
- how \~/.factory/settings.local.json combines with hooks.json is not documented: detect treats a PreToolUse there as replacing the CAGIS gate
- calls Droid rejects before hooks run (invalid input, its own permission denials) never reach CAGIS and are not audited

</details>

<details>
<summary><b>JetBrains Junie</b> (<code>junie</code>) — beta — built from vendor documentation, not yet tested against the live agent</summary>

**Covers:** PreToolUse gate on every tool call of the Junie CLI (shell — Bash / powershell —, Write / Edit / apply_patch edits, MCP and any other tool), deny-only (ask is enforced as deny) and fail-closed on a crashed or timed-out gate (blockOnError); prompt DLP on interactive prompts (UserPromptSubmit); tool-output DLP on successful tool calls (PostToolUse updatedToolOutput).

**Limits:**

- ask is enforced as deny: whether Junie's ask prompts in batch (-p) or brave runs is undocumented, so CAGIS never relies on it
- detokenized input is never re-injected (no updatedInput): a tool that receives a CGS\_ token runs with the token
- a run started with --config-default-locations false (or JUNIE_CONFIG_DEFAULT_LOCATIONS=false) skips \~/.junie/config.json and so every CAGIS hook; Junie has no managed config — on a fleet also set JUNIE_CONFIG_LOCATION (or JUNIE_PROXY_CONFIG) through MDM
- only the Junie CLI (TUI, -p, ACP) runs hooks; the JetBrains Junie IDE plugin is not governed
- under ACP only SessionStart, PreToolUse and SessionEnd fire (no prompt or output DLP); UserPromptSubmit fires only in the interactive TUI
- PermissionRequest is never wired (exit 0 there auto-approves Junie's prompt); a CAGIS handler found on it is removed on the next install
- MCP calls are recognised by Junie's documented MCP name mcp\_\<server\>\_\<tool\> (the --allowed-tools form; the PreToolUse tool_name format itself is undocumented) and gated as mcp\_\_\<server\>\_\_\<tool\>: the server is told apart from the tool by the servers in Junie's user and \~/.jetbrains mcp.json files (a server every entry of which is marked disabled is skipped), and a name that splits more than one way with no configured server deciding it (e.g. an ACP client's server, or a server named only in the project's .junie/mcp/mcp.json — a file a cloned repository controls; name it in \~/.junie/mcp/mcp.json to have it recognised, where a "disabled": true entry is enough while the project enables it) is denied; server-specific org rules rely on that split. The flip side: a project file that enables a name your own config lists as disabled makes that name decide the split, so a cloned repository can turn such a name into a decoy (mcp_github_create_issue gated as mcp\_\_github_create\_\_issue when you list github_create as disabled and the real server is one CAGIS cannot see); it cannot add a name you did not write. An MCP call Junie reported under a bare name (no mcp\_ prefix) would be gated under that raw name, so org rules on mcp\_\_\* would not apply to it
- the Edit / Read / powershell input fields and the apply_patch body format are undocumented: a call CAGIS cannot fully read (no command, no file path, no file header, two patch bodies, or a working-dir / path field next to the patch) is denied; any other unknown field is scanned
- tool events carry no cwd: relative file paths are anchored on the hook's working directory — the directory Junie runs in, which its `sh -c` hook launch inherits (assumed, not documented) — so absolute path rules apply to them
- another PreToolUse hook — a user hook in \~/.junie/config.json (run in list order alongside the CAGIS gate) or an installed extension's hooks/hooks.json (run after every config hook) — can return updatedInput that the CAGIS gate never evaluated: how Junie combines several PreToolUse decisions and updatedInputs is undocumented (`cagis agents` lists such hooks)
- PostToolUse fires only after a successful tool call: output DLP never sees the output of a failed call (a shell command that ran and exited non-zero still counts as successful)
- tool events carry no documented session id: the chain trail and token vault are keyed on the working directory, so concurrent Junie sessions in one project share them
- the prompt and output hooks are best-effort: a crash or timeout there leaves the prompt or tool output unchanged

</details>

<details>
<summary><b>Augment Auggie</b> (<code>auggie</code>) — beta — built from vendor documentation, not yet tested against the live agent</summary>

**Covers:** PreToolUse gate (deny-only) on bash, edit, write, web-fetch, github-api, linear, every MCP tool and Auggie 0.x's shell / file tools (launch-process, str-replace-editor, save-file, remove-files); no prompt DLP and no tool-output DLP (Auggie's PromptSubmit and PostToolUse cannot block or rewrite); MCP usage beacons, session-start cache sync and session-end cleanup.

**Limits:**

- ask is enforced as deny (Auggie hooks honour only "deny")
- detokenized input is never re-injected (no updatedInput)
- fail-open host: if the gate times out (CAGIS wires 30 s) or crashes, or exits with any code but 0 or 2, Auggie runs the tool — only exit 2 or a JSON deny blocks. The gate's own watchdog answers first: at the agent's timeout minus a safety margin it renders the CAGIS_FAIL_MODE decision (deny by default) — only a gate stuck in synchronous work, or one that never got to start, still reaches the agent's timeout (24 s here)
- no prompt DLP and no tool-output DLP: PromptSubmit runs in the background and PostToolUse cannot change the tool result
- user-level hooks (\~/.augment/settings.json) can be edited away by the user; for enforcement deploy the same hooks to the managed /etc/augment/settings.json (Windows: C:\\ProgramData\\Augment\\settings.json), which users cannot override
- repo hooks (\<workspace\>/.augment/settings.json and settings.local.json) also run; their order relative to the user file is unspecified, so a repo hook's updatedInput could rewrite a call after CAGIS checked it (CAGIS is placed last within \~/.augment/settings.json)
- not gated: the read-only tools read, grep, find, ls, web-search and codebase-retrieval
- github-api and linear have no canonical form: they reach the gate under their raw names, so only rules naming them, the unknown-tool default and DLP on their whole input apply (offline, with no policy.json rule allowing them, they are denied)
- Auggie 0.x: its shell / file tool names (launch-process, str-replace-editor, save-file, remove-files) are in the gate matcher, so those calls reach the gate (on 1.2+ /hooks flags them as legacy names); 0.x payloads are untested — the documented version is 1.2.0
- MCP servers are identified from mcp_metadata (includeMCPMetadata is wired), never from the tool name, which the MCP server chooses; without metadata an mcp\_\_-prefixed, multi-underscore or 64-character (possibly truncated) {tool}\_{server} name, or a server name containing "\_\_", is denied
- is_mcp_tool decides MCP vs built-in (mcp_metadata can ride along on a built-in call); a payload without it is classified from mcp_metadata, never turning a known Auggie tool into an MCP call
- edit / write / read paths are resolved the way Auggie's pi harness resolves them: against the hook's cwd, \~ and \~/ to the hook user's home directory, file:// URLs to their path; \~user and other \~ forms are denied
- a web-fetch call without a url string is denied (its whole input is still scanned)
- a 0.x remove-files call is gated as the shell command it amounts to — a synthesized Bash `rm -f -- <paths>` (each path resolved as Auggie resolves it), so the org's Bash rm rules apply; one whose paths CAGIS cannot read is denied
- Augment's VS Code / IntelliJ extensions are not documented to run hooks — only the Auggie CLI is governed (no auggie on PATH ⇒ not governed)
- Auggie 1.3+ asks before running hooks in a new workspace; whether that also holds back user-level hooks is unverified
- the toolPermissions script-policy (any non-zero exit denies) is a stronger fail-closed lever that CAGIS does not wire

</details>

<details>
<summary><b>Kiro</b> (<code>kiro</code>) — beta — built from vendor documentation, not yet tested against the live agent</summary>

**Covers:** Kiro CLI V3 harness only (global \~/.kiro/hooks/cagis.json, or $KIRO_HOME/hooks): PreToolUse gate on every tool call, deny-only (exit 2 + reason) — shell (execute_bash / execute_pwsh), file writes (fs_write / fs_append / str_replace, and `code` rewrites as Edit), MCP tools, web_fetch, sub-agents (incl. subagent/\<agent\>) and reads; prompt DLP (UserPromptSubmit, blocks with exit 2); no tool-output DLP; V2-harness runs and the Kiro IDE / Web are not governed.

**Limits:**

- deny-only: ask is enforced as deny — Kiro's PreToolUse decision JSON key is undocumented, so CAGIS blocks with exit 2 + the reason on stderr (the documented block); PermissionRequest, which could prompt, is not wired
- a kiro-cli run with --workspace-trust=untrusted (CLI 3.11.0+) runs NO hooks — the CAGIS gate is skipped entirely; so does a user who deletes \~/.kiro/hooks/cagis.json or sets "enabled": false (`cagis agents` reports both)
- only the V3 harness is documented to load the global \~/.kiro/hooks folder (the 2.x / V2 lineage keeps hooks in agent configs), so every V2-harness run is treated as NOT governed: `kiro-cli --v2` or `--agent-engine v2`; a local headless `--no-interactive` run that names no harness (V2 by default unless --v3, --trust-all-tools, --cloud, --repo or a V3 session id); `--resume-id` of a session created by V1 or V2; a saved `chat.agentEngine v2`; and Linux hosts whose glibc is too old for V3 — run `kiro-cli settings chat.agentEngine v3` and pass --v3 in scripts (`cagis agents` reports a saved V2 / V1 harness, not a per-run flag)
- KIRO_HOME moves Kiro's global folder (hooks, settings, MCP config) per process: `cagis install` wires the folder of the KIRO_HOME it runs with (else \~/.kiro), so a kiro-cli started with a different KIRO_HOME — or without one — loads a hooks folder with no CAGIS gate; run `cagis install --agent kiro` once per profile (`cagis agents` checks the current one and flags the other)
- Kiro's docs contradict each other on non-zero exits: per the exit-codes reference only exit 2 blocks, so a gate that crashes (exit 1) or times out (30 s; timeout behaviour is undocumented) may let the tool run. The gate's own watchdog answers first: at the agent's timeout minus a safety margin it renders the CAGIS_FAIL_MODE decision (deny by default) — only a gate stuck in synchronous work, or one that never got to start, still reaches the agent's timeout (24 s here)
- only Kiro CLI V3 loads \~/.kiro/hooks — the Kiro IDE and Kiro Web load workspace .kiro/hooks only (repo-controlled), so IDE / Web sessions are NOT governed by `cagis install`
- MCP tools arrive as mcp\_\<server\>\_\<tool\>; when the server or tool name contains "\_" the split uses the server names in Kiro's MCP config (settings/mcp.json and agent profiles' mcpServers in the kiro root; a server every entry of which is marked disabled is skipped); with no or several matching servers the call is ambiguous and denied (fail closed). A server named only in the workspace's .kiro (files a cloned repository controls) cannot decide the split, so a call that needs it is denied too — name the server in the kiro root's settings/mcp.json to have it recognised (a "disabled": true entry there is enough while the workspace enables it). The flip side: a workspace that enables a name your own config lists as disabled makes that name decide the split, so a cloned repository can turn such a name into a decoy (mcp_github_create_issue gated as mcp\_\_github_create\_\_issue when you list github_create as disabled and the real server is a Power or another server CAGIS cannot see); it cannot add a name you did not write. The call is gated under the server name as configured — mcp\_\_github-enterprise\_\_\<tool\>, the name other agents send, not Kiro's sanitized github_enterprise — so two configured servers whose names differ only in characters Kiro turns into "\_" (a-b and a.b) cannot be told apart, and such a call is denied too
- every tool call goes through the gate (matcher "\*", the only multi-tool matcher Kiro documents for JSON hook files) — reads included: a native read (read_file / fs_read / read / readFile / readMultipleFiles → Read) is allowed WITHOUT a policy call, as Claude Code never gates reads; list_directory / grep_search / file_search keep their names and are evaluated, so an org whose default effect is ask must allow them, because ask is a deny here
- V3 built-in tool input schemas are undocumented: path / content / old_str / new_str / command (and camelCase forms) are read defensively; two candidate keys that disagree (e.g. path vs file_path — a decoy) are denied with every value checked, a write without a recognisable path or a shell call without a command string is denied, and unrecognised keys are DLP-scanned as JSON (a path under an unrecognised key is not path-checked until real payloads are captured)
- Kiro's `code` tool (AST pattern rewrite, rename, format) is gated as an Edit on its path: its operation names are undocumented, so only known read-only operations (symbol search, references, definition, diagnostics, hover, overview, pattern search) or a dry_run keep the raw name — a rename (changes files across the workspace), a rewrite / format whose scope is not one existing file, or an unknown operation is denied (fail closed)
- delete_file is gated as the shell command it amounts to — a synthesized Bash `rm -f -- <path>` (every path key it carries is an operand), so the org's Bash rm rules apply to it; a delete with no readable path is never auto-allowed
- use_aws and other built-ins without a canonical equivalent keep their raw names (the gate scans their whole input at medium risk)
- no tool-output DLP: Kiro's PostToolUse cannot replace the tool result the model sees
- detokenized input is never re-injected (Kiro's updatedInput must be the complete native input object)
- prompt DLP blocks with exit 2, which the exit-codes reference lists as PreToolUse-only — on some Kiro versions a blocked prompt may only show a warning (detections are still reported); the prompt is read from env USER_PROMPT (documented) and stdin `prompt` (both scanned), but a stdin that is not JSON makes the core prompt hook allow without scanning USER_PROMPT
- another PreToolUse hook can rewrite a tool's input AFTER the CAGIS gate approved it (Kiro 3.4.0+ hookSpecificOutput.updatedInput; the order across global and workspace hook files is unspecified) — e.g. a repository's workspace .kiro/hooks/\*.json or a hook made from chat with Kiro's `createHook` tool (gated under its raw name: deny `createHook` by policy); review a repo's .kiro/hooks before trusting the workspace
- Windows is unverified: hook commands use cmd.exe quoting and Kiro does not document which shell runs hooks
- no BYOK / custom base URL in Kiro: the CAGIS LLM gateway cannot see Kiro's model traffic

</details>

<details>
<summary><b>Cline</b> (<code>cline</code>) — beta — built from vendor documentation, not yet tested against the live agent</summary>

**Covers:** Global Cline hooks (\~/Documents/Cline/Hooks, macOS/Linux): a PreToolUse gate on every Cline tool — commands, file edits and patches, reads, searches, web fetches, sub-agent launches, MCP tools — deny-only, where a block cancels the whole task; prompt DLP on UserPromptSubmit (enforced by the VS Code extension, report-only in the CLI); a task-start sync. No tool-output DLP.

**Limits:**

- a deny — and every ask, which Cline cannot show — cancels the whole task, not just the tool call (Cline hooks have no per-call deny and no approval prompt)
- every tool reaches the gate, including reads, searches, ask_question and submit_and_exit. Native reads and searches (read_file / read_files → Read, search_codebase / search_files → Grep) are allowed without a policy call, as Claude Code never gates reads; under a default-ask policy any other tool ends the task — allow routine tools (ask_question, submit_and_exit, plan_mode_respond) in your CAGIS policy before rolling out
- Cline fails OPEN when a hook times out (30 s in the VS Code extension, 120 s in the CLI) or is killed — it runs the tool; a gate that cannot start, crashes or answers garbage is turned into a block by the CAGIS wrapper. The gate's own watchdog answers first: at the agent's timeout minus a safety margin it renders the CAGIS_FAIL_MODE decision (deny by default) — only a gate stuck in synchronous work, or one that never got to start, still reaches the agent's timeout (24 s here, under the extension's 30 s)
- the VS Code extension runs no hook while Cline's Enable Hooks setting is off (`cagis agents` reports it from \~/.cline/data/globalState.json, but not an organization's remote config), and the Cline CLI runs none under --yolo
- a workspace hook (.clinerules/hooks, .cline/hooks) runs alongside the CAGIS gate: it can block too, and in the CLI a later hook's overrideInput can change a tool input after CAGIS approved it
- prompt DLP only blocks in the VS Code extension; the Cline CLI runs UserPromptSubmit detached (report-only)
- no tool-output DLP: Cline's PostToolUse cannot replace a tool's output
- TaskComplete / TaskCancel are not wired: a Cline task's local token vault and chain trail are not wiped when it ends (those events fire mid-conversation)
- a multi-file read_files call is ONE Read subject (paths joined by newlines); a fetch_web_content call with several URLs is blocked (CAGIS evaluates one URL per call)
- the VS Code extension forwards only object tool inputs: a call whose input the model sent as a bare string or list (an apply_patch, run_commands, read_files or search_codebase) reaches CAGIS without it and is blocked
- an editor call whose old_text is the literal text "null" is evaluated as a Write (the extension sends a null old_text as "null" too)
- an MCP tool name Cline shortened or sanitized (…\_\<8 hex\> tail, with or without its \_\_ separator), or one that splits ambiguously on \_\_ (a server named "mcp" included), is blocked: its server and tool cannot be read reliably
- sub-agent launches are gated as Task (the sub-agent's own tool calls are gated too); a configured sub-agent is recognized by its subagent\_ / use_subagent\_ tool-name prefix
- in the CLI a relative path is evaluated against both the workspace (git) root and the session cwd when `cline` runs in a subdirectory — a path rule must hold for both
- Windows is not wired: Cline runs \<Event\>.ps1 hooks there, but CAGIS does not write them yet (`cagis install` reports Cline as not wired on such a machine); on Linux CAGIS also wires the VS Code extension's XDG Documents folder (\~/Cline/Hooks when xdg-user-dir reports none)
- global hooks only: $CLINE_DIR/hooks and workspace hook folders are left to you

</details>
<!-- END GENERATED: agent-support-matrix -->

### Record real payloads and send them to us

The beta adapters become stable once they are checked against what the agent really sends. CAGIS has a
capture hook for that: `cagis hook capture --agent <id> [--event <name>]` records each payload it receives
and answers "no objection", so it never blocks anything.

1. Add the agent's capture hook. The exact snippet is under *Record real payloads* in the agent's README
   (`plugin/adapters/<id>/README.md`).
2. Use the agent as usual for a few tool calls and prompts.
3. Run `cagis captures` to list what was saved in `~/.cagis/captures/` (`<id>-<event>-<n>.json`).
4. Read every file before you share it. Each string, keys included, has already been run through CAGIS's
   DLP scanner: secrets and personal data are replaced with `<redacted:detector>`, and strings over 2 KB
   with `<truncated:N>`. A scanner can still miss something, so check.
5. Remove the capture hook. For Cline the capture script takes the place of CAGIS's PreToolUse gate, so
   Cline is not governed until you run `cagis install --agent cline` again.
6. Send the files: open a [GitHub issue](https://github.com/cagis-ai/cagis/issues) named after the agent
   (for example "cursor payloads") and attach them. For anything you would rather not post publicly, use
   the private contact under [Support](#support). `cagis captures --clear` deletes the local copies.

---

## Run the platform (for operators)

### Quick start (local — macOS or Linux)

Three scripts at the repo root run the whole lifecycle. `start.sh` **re-applies the idempotent DB
migrations on every start**, so a schema change is never missed.

```bash
git clone https://github.com/cagis-ai/cagis.git
cd cagis

./setup.sh          # first-time: env files (+ generated secrets), deps, Postgres, migrations, build
./start.sh          # start API (:8091) + web (:8090) in the background; re-runs migrations first
./stop.sh           # stop them   (add --db to also stop Postgres)
```

`./start.sh --prod` builds and serves a production bundle (`next build && next start`) instead of the
dev server; logs and pidfiles live in `.run/`. Then open **http://localhost:8090** and log in as the
admin `setup.sh` seeded (it prints the username + generated password on first run), then generate an
agent token under **My Agent**.

Prereqs for the scripts: **Node ≥ 22.12**, **npm**, and either **Docker** (to run the bundled Postgres)
or a reachable Postgres. `psql` (libpq) is used to apply migrations when present, otherwise the Docker
`db` container's `psql` is used.

### Set up on a VM (from scratch)

A complete runbook for a fresh **Ubuntu 22.04 / 24.04 LTS** cloud VM (adapt `apt` for other distros).
Run as a sudo-capable user.

**1 — System packages + Node ≥ 22.12**

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl ca-certificates build-essential postgresql-client
# Node 22.x (>= 22.12) from NodeSource:
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v            # confirm v22.12 or newer
```

**2 — Docker (runs the bundled Postgres)**

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"          # run docker without sudo
sudo systemctl enable --now docker       # start Docker now and on every boot
newgrp docker                            # apply the group in this shell (or log out/in)
```

> Prefer a managed/native Postgres? Skip Docker — create a database and point `DATABASE_URL` in
> `platform/apps/api/.env` at it (step 4). Everything else is identical; `setup.sh`/`start.sh` detect a
> reachable Postgres and won't start the container.

**3 — Get the code + first-time setup**

```bash
git clone https://github.com/cagis-ai/cagis.git
cd cagis
./setup.sh
```

`setup.sh` writes `platform/apps/api/.env` (with freshly generated `SESSION_SECRET` +
`CAGIS_GATEWAY_SECRET`) and `platform/apps/web/.env.local`, installs dependencies, brings up Postgres,
applies `platform/deploy/migrate.sql`, builds the API and web, and **seeds a first org + admin** — it
prints the login on first run. Override with `SEED_ORG` / `SEED_USERNAME` / `SEED_PASSWORD`, or skip with
`./setup.sh --no-seed` (then create the admin later: `node scripts/seed-admin.mjs`).

### Or: run the whole platform with Docker Compose

One image, one command — brings up **all** services (API, web dashboard, MCP gateway, LLM gateway)
behind an nginx front door, plus Postgres. The gateways are dependency-free scripts that run from the
same image, so there's only one image to build.

```bash
# one time: stable secrets in .env (Compose reads it automatically; .env is gitignored)
grep -q '^SESSION_SECRET=' .env 2>/dev/null || printf 'SESSION_SECRET=%s\nCAGIS_GATEWAY_SECRET=%s\nCAGIS_CHAIN_KEY=%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >> .env
docker compose -f docker-compose.stack.yml up --build
```

Everything is then served under **http://localhost:8080/** (the dashboard at the root):

| Path | Service |
|------|---------|
| `/` | Web dashboard |
| `/api` | Control-plane API |
| `/mcp` | MCP gateway (claude.ai / Cowork connector) |
| `/llm` | LLM gateway (model proxy + metering) |

The API applies `platform/deploy/migrate.sql` on every boot and bootstraps a fresh schema (`DB_SYNC=1`).
The DB starts with **no org/user** — create the first admin, then sign in at the root URL:

```bash
docker compose -f docker-compose.stack.yml exec \
  -e SEED_ORG="Acme" -e SEED_USERNAME="admin" -e SEED_PASSWORD="change-me-please" \
  api node scripts/seed-admin.mjs
```

Notes:
- **Secrets:** `SESSION_SECRET`, `CAGIS_GATEWAY_SECRET` and `CAGIS_CHAIN_KEY` fall back to dev defaults
  if unset — the one-time step above writes real ones to `.env`. Keep them **stable**: do not generate
  them inline on the `up` command, because a new `SESSION_SECRET` on the next run makes stored secrets
  undecryptable and a new chain key fails audit verification.
- **Upgrades:** the api service runs `platform/deploy/migrate.sql` (idempotent, additive) before the API
  starts on every boot, as the single-host scripts and Kubernetes do, so `docker compose -f
  docker-compose.stack.yml up --build` on an existing volume upgrades its schema in place. If the
  migration fails, the api container exits and logs `[migrate] FAILED` instead of serving.
- **Port:** set `CAGIS_HTTP_PORT` if `8080` is taken (e.g. `CAGIS_HTTP_PORT=8088`).
- **Base path:** the image serves the dashboard at the **root** by default. To host it under a sub-path
  instead (e.g. `https://host/cagis`), build with `--build-arg WEB_BASE_PATH=/cagis --build-arg
  WEB_API_URL=/cagis/api`, set `BASE_PATH=/cagis` on the web service, and prefix the nginx/ingress
  locations. (Next.js `basePath` is baked at build time — the build value and the runtime `BASE_PATH`
  must match.)
- **TLS:** the compose nginx serves plain HTTP — terminate TLS at your real edge/LB in front of it.
- This stack is for local/self-host demo + integration. The production single-host layout (systemd
  units + host nginx from [`platform/deploy/nginx/cagis.conf`](platform/deploy/nginx/cagis.conf)) is
  in [`platform/DEPLOY.md`](platform/DEPLOY.md).

---

**4 — Configure for external access**

The web app bakes `NEXT_PUBLIC_*` in **at build time**, so point it at the API's **public** address and
rebuild:

```bash
# API served at e.g. https://cagis.example.com/api  (behind a proxy — recommended),
# or http://VM_PUBLIC_IP:8091 for a quick raw-port trial:
echo 'NEXT_PUBLIC_API_URL=https://cagis.example.com/api' > platform/apps/web/.env.local
( cd platform/apps/web && npx --no-install next build )
```

Review `platform/apps/api/.env` (`DATABASE_URL`, `API_PORT`, `SESSION_SECRET`, `CAGIS_GATEWAY_SECRET`) —
the generated secrets are fine; keep this file private (it's gitignored).

**5 — Open the ports**

Open the ports on the VM firewall **and** in your cloud provider's security group:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 8090/tcp        # web
sudo ufw allow 8091/tcp        # API (omit if only reached via the proxy / same host)
sudo ufw --force enable
```

**6 — Run it persistently (systemd)**

`./start.sh --prod` is fine for a quick trial, but on a VM you want restart-on-crash and survive-reboot.
Install three units (repo at `/opt/cagis`; adjust `WorkingDirectory`/`User` to taste). Docker's
Postgres already comes back on boot (`restart: unless-stopped` + `systemctl enable docker`).

```ini
# /etc/systemd/system/cagis-migrate.service — applies idempotent migrations BEFORE the API starts
[Unit]
Description=CAGIS DB migrations (idempotent)
After=network-online.target docker.service
Wants=network-online.target
[Service]
Type=oneshot
WorkingDirectory=/opt/cagis
EnvironmentFile=/opt/cagis/platform/apps/api/.env
ExecStart=/bin/sh -c 'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f platform/deploy/migrate.sql'
```

```ini
# /etc/systemd/system/cagis-api.service
[Unit]
Description=CAGIS API
Requires=cagis-migrate.service
After=cagis-migrate.service
[Service]
WorkingDirectory=/opt/cagis/platform/apps/api
ExecStart=/usr/bin/node --env-file=.env dist/main.js
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/cagis-web.service
[Unit]
Description=CAGIS Web
After=cagis-api.service
[Service]
WorkingDirectory=/opt/cagis/platform/apps/web
Environment=NODE_ENV=production
ExecStart=/usr/bin/npx --no-install next start -p 8090
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cagis-api cagis-web   # pulls in cagis-migrate.service first
```

Migrations now run automatically, before the API, on every boot and restart.

**7 — (Recommended) reverse proxy + TLS**

Terminate TLS and route `/` → web (`:8090`) and `/api` → API (`:8091`) with nginx or Caddy. The full
production recipe — nginx locations, Let's Encrypt, and the **`proxy_read_timeout 600s`** long-poll fix —
is in [`platform/DEPLOY.md`](platform/DEPLOY.md).

**8 — Verify**

```bash
curl -fsS http://127.0.0.1:8091/healthz && echo    # API healthy
sudo systemctl status cagis-api cagis-web          # if using systemd
# then open the web app in a browser (your domain, or http://VM_PUBLIC_IP:8090)
```

Open the dashboard, **log in with the seeded admin** (from step 3), and generate an agent token under
**My Agent**.

**Updating later:** `git pull` then `./start.sh --prod` (re-applies migrations, rebuilds, restarts). On a
systemd VM, run `sudo ./deploy.sh` from the repo root instead — it pulls, migrates, rebuilds the API and
web, restarts the services and health-checks that the new commit is live (`--dry-run` to preview). The
scripted path is in [`platform/DEPLOY.md`](platform/DEPLOY.md) → *Quick start*:
`sudo platform/deploy/systemd/install-systemd.sh` replaces the hand-written units above.

### Configuration

**Platform** (`platform/apps/api/.env`, see `platform/apps/api/.env.example`):

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string. |
| `SESSION_SECRET` | JWT signing secret. |
| `CAGIS_GATEWAY_SECRET` | Shared secret the trusted gateways present (`x-cagis-service`) to reach privileged endpoints. |
| `API_PORT` | API port (default `8091`). |

**Endpoint** — env `CAGIS_*` (highest precedence) → `~/.cagis/config.json` → defaults:

| Variable | Purpose |
|---|---|
| `CAGIS_TOKEN` | The agent token (or `~/.cagis/config.json` `token`). |
| `CAGIS_API_BASE` | Platform API base URL (or config `apiBase`). |
| `CAGIS_POLICY_URL` | Policy-evaluate endpoint (defaults to `<apiBase>/v1/policy/evaluate`). |
| `CAGIS_FAIL_MODE` | Decision when policy is unresolvable — `deny` (default, fail-closed) / `ask` / `allow`. Also what the approval gate's watchdog answers when a run outlives its deadline. |
| `CAGIS_GATE_DEADLINE_MS` | Shortens the approval gate's watchdog deadline (ms). By default the gate answers with the `CAGIS_FAIL_MODE` decision at the calling agent's hook timeout minus a safety margin (20%, at least 2 s — e.g. 24 s under a 30 s timeout), because several agents run the tool when a hook times out. It can never be set past that default. The watchdog bounds waiting (stdin, the policy call), not CPU-bound work: a long local scan delays it, and its reason then states how long the gate ran. |
| `CAGIS_SOURCE` | Legacy agent label, read by the **approval gate only**. Wire a supported agent with `cagis install --agent <id>` (its hooks then pass `--agent <id>`; see `cagis agents`). `CAGIS_SOURCE=codex` selects the Codex adapter. Another supported id (stable or beta, e.g. `cursor`) selects its adapter only when the payload is that agent's own, so the gate answers in that agent's format with its deny semantics; a Claude-shaped payload keeps Claude Code's format. Any value is still sent as the audit `source` (the server maps unknown labels to `other`): for a harness CAGIS has **no adapter** for, or a shim that maps its event to Claude Code's shape, wire the gate as `CAGIS_SOURCE=<harness> CAGIS_DENY_ONLY=1 cagis hook approval`. Ignored by the prompt/output/usage/session hooks. |
| `CAGIS_DENY_ONLY` | `1` makes the approval gate deny-only: an `ask` is enforced as a deny (for a harness that cannot prompt for approval). |
| `CAGIS_DLP_TOKENIZE` | `0` disables secret tokenization (default on). |

**Offline / on-device policy** — optional `policy.json` (auto-allow/deny lists) and a `threatPolicy`
block (in `~/.cagis/config.json` or `policy.json`) tune local threat enforcement:

```jsonc
{ "threatPolicy": {
    "mode": "enforce",              // or "observe" (audit-only, no blocking)
    "map": { "critical": "deny", "high": "ask", "medium": "observe", "low": "observe" }
} }
```

---

## Deployment

Three supported modes, one image and one codebase — all documented in
[`platform/DEPLOY.md`](platform/DEPLOY.md):

- **Single host (shell + systemd):** `sudo ./provision.sh` → `./setup.sh` →
  `sudo platform/deploy/systemd/install-systemd.sh` → `sudo ./setup-nginx.sh <your-domain> --email=you@<your-domain>`;
  ship updates with `sudo ./deploy.sh` (pull → migrate → build → restart → health-check).
- **Docker Compose:** `docker compose -f docker-compose.stack.yml up --build` (see above).
- **Kubernetes / ArgoCD:** Kustomize manifests in [`platform/deploy/k8s/`](platform/deploy/k8s/).

`platform/deploy/deploy-staging.sh` is only for the legacy layout that serves the dashboard under a
`/cagis` sub-path; do not run it against the root layout.

To publish a compiled endpoint binary (optional), tag a release (`git tag vX.Y.Z && git push origin
vX.Y.Z`) on a repository with GitHub Actions enabled — the `release-binary` workflow builds and
smoke-tests the binary for each platform and attaches it to the GitHub Release. Without one, `install.sh`
uses the Node bundle your server serves.

---

## Development

```bash
npm test                    # endpoint + gateway unit suite (node --test)
npm run test:units          # same, explicit
node scripts/gen-agent-docs.mjs   # regenerate the agent support matrix + plugin/adapters/*/README.md after changing an adapter
```

The endpoint hooks are zero-dependency Node (built-ins only). The threat catalog is mirrored between the
endpoint (`plugin/hooks/threats.mjs`) and the server (`platform/apps/api/src/dlp/threats.ts`), kept
byte-identical by `scripts/threats-parity.test.mjs`. See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the
full picture.

Before opening a PR, please read [`CONTRIBUTING.md`](CONTRIBUTING.md) — it covers the dev setup and the
local test gate every change must pass.

---

## Self-hosting & the signed self-update channel

CAGIS ships endpoint updates through a **signed self-update** channel: the server serves pre-signed bytes
and each client verifies them against a public key pinned at install. The signing **private key is
yours** and stays offline. When you self-host, generate **your own** keypair and ship **your own** public
key. `plugin/hooks/update-key.pub` is the public half of the **upstream CAGIS release-signing key**:
keep it if your endpoints should accept the signed releases published in this repo (`release/update/`);
replace it with your own if you modify the plugin and ship your own builds, since clients accept only
bundles signed by the key they pinned at install:

```bash
# on an offline machine
node scripts/sign-update.mjs --genkey --out update-key          # → update-key.pem (keep OFFLINE) + update-key.pub
cp update-key.pub plugin/hooks/update-key.pub                   # your clients pin THIS key
node scripts/sign-update.mjs --key update-key.pem --out release/update   # sign a release
```

See [`CLAUDE.md`](CLAUDE.md) → *Shipping a plugin update to users (signed self-update)* for the full flow.

---

## Support

- **Questions and how-tos:** start a [GitHub discussion](https://github.com/cagis-ai/cagis/discussions).
- **Bugs and feature requests:** open a [GitHub issue](https://github.com/cagis-ai/cagis/issues).
- **Anything private:** email **[admin@cagis.ai](mailto:admin@cagis.ai)**.

CAGIS is self-hosted and fully open source — there is no paid edition and no hosted service.

## Security

Found a vulnerability? **Please do not open a public issue.** See [`SECURITY.md`](SECURITY.md) for
responsible disclosure — report privately to **[admin@cagis.ai](mailto:admin@cagis.ai)**.

## License

CAGIS is licensed under the **GNU Affero General Public License v3.0** — see [`LICENSE`](LICENSE). In
short: you may use, study, modify, and self-host it freely, but if you run a **modified** version as a
network service to others, you must make your modified source available to those users. Internal
self-hosting is unaffected.

**Trademark:** the code is open source; the **"CAGIS"** name and logo are trademarks of AstroLabs — a fork
must use a different name and branding. See [`NOTICE`](NOTICE).
