# CAGIS adapter: Devin

> **Beta — built from vendor documentation, not yet tested against the live agent.**
> The adapter (`plugin/hooks/agent-devin.mjs`) and its hook-payload fixtures
> ([`plugin/hooks/fixtures/agents/devin/`](../../hooks/fixtures/agents/devin/README.md)) were written from
> Devin's published hook documentation, not from payloads captured on a running Devin. If you use
> Devin, please [record real payloads](#record-real-payloads) and send them to us.

## Install

```bash
cagis install --agent devin
cagis agents          # devin should now show as governed by CAGIS
```

Or with the one-command installer: `curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --agent devin`
(plus your usual `--url` / `--token`). `--all-agents` wires every supported agent that is installed.

`cagis install` wires Devin only when it finds Devin on this machine; otherwise it prints a
"not found — skipped" line and changes nothing. A wired agent is remembered in `~/.cagis/config.json`
(`agents`), so every later `cagis install` — including the one a signed self-update runs — wires it again.

To remove CAGIS from Devin, run `cagis unwire devin`: it deletes only CAGIS's entries (your own hooks
stay) and stops updates from wiring it again.

## Details

Everything below is generated from `plugin/hooks/agent-devin.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | Devin (`devin`) |
| **Status** | beta — built from vendor documentation, not yet tested against the live agent |
| **Minimum version** | 3000.11.205 |
| **Install** | `cagis install --agent devin` |
| **Adapter** | `plugin/hooks/agent-devin.mjs` |
| **Hook files (default locations)** | `~/.config/devin/config.json` |

### What CAGIS covers

PreToolUse gate on EVERY Devin tool call (matcher "", fail_closed): shell (exec, write_to_process → Bash), file writes, edits, apply_patch and notebook edits, web fetch / search, sub-agents and MCP tools (mcp\_\_\*, mcp_call_tool, mcp_read_resource) — deny-only; prompt DLP (UserPromptSubmit, blocked with exit 2); tool-output DLP via PostToolUse updatedToolOutput (best-effort, unverified).

### Limits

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

### Record real payloads

Add to \~/.config/devin/config.json (re-running `cagis install` removes it):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent devin --event PreToolUse",
            "timeout": 10
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent devin --event PostToolUse",
            "timeout": 10
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent devin --event UserPromptSubmit",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

Use Devin as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
