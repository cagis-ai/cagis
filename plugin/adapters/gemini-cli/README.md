# CAGIS adapter: Gemini CLI

> **Beta — built from vendor documentation, not yet tested against the live agent.**
> The adapter (`plugin/hooks/agent-gemini-cli.mjs`) and its hook-payload fixtures
> ([`plugin/hooks/fixtures/agents/gemini-cli/`](../../hooks/fixtures/agents/gemini-cli/README.md)) were written from
> Gemini CLI's published hook documentation, not from payloads captured on a running Gemini CLI. If you use
> Gemini CLI, please [record real payloads](#record-real-payloads) and send them to us.

## Install

```bash
cagis install --agent gemini-cli
cagis agents          # gemini-cli should now show as governed by CAGIS
```

Or with the one-command installer: `curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --agent gemini-cli`
(plus your usual `--url` / `--token`). `--all-agents` wires every supported agent that is installed.

`cagis install` wires Gemini CLI only when it finds Gemini CLI on this machine; otherwise it prints a
"not found — skipped" line and changes nothing. A wired agent is remembered in `~/.cagis/config.json`
(`agents`), so every later `cagis install` — including the one a signed self-update runs — wires it again.

To remove CAGIS from Gemini CLI, run `cagis unwire gemini-cli`: it deletes only CAGIS's entries (your own hooks
stay) and stops updates from wiring it again.

## Details

Everything below is generated from `plugin/hooks/agent-gemini-cli.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | Gemini CLI (`gemini-cli`) |
| **Status** | beta — built from vendor documentation, not yet tested against the live agent |
| **Minimum version** | 0.33.0 |
| **Install** | `cagis install --agent gemini-cli` |
| **Adapter** | `plugin/hooks/agent-gemini-cli.mjs` |
| **Hook files (default locations)** | `~/.gemini/settings.json` |

### What CAGIS covers

BeforeTool gate on run_shell_command, write_file / replace, web_fetch, invoke_agent (sub-agents), discovered tools and MCP tools (deny-only); prompt DLP (BeforeAgent); tool-output DLP on shell (background output too: read_background_output), file-read, directory, search, web and MCP results (AfterTool — the model receives the notice and the redacted text instead of the result); asset usage (skills, sub-agents, MCP); SessionStart sync and SessionEnd cleanup.

### Limits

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

### Record real payloads

Add to \~/.gemini/settings.json:

```json
{
  "hooks": {
    "BeforeTool": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent gemini-cli --event BeforeTool",
            "timeout": 30000
          }
        ]
      }
    ]
  }
}
```

Use Gemini CLI as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
