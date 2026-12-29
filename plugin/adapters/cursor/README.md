# CAGIS adapter: Cursor

> **Beta — built from vendor documentation, not yet tested against the live agent.**
> The adapter (`plugin/hooks/agent-cursor.mjs`) and its hook-payload fixtures
> ([`plugin/hooks/fixtures/agents/cursor/`](../../hooks/fixtures/agents/cursor/README.md)) were written from
> Cursor's published hook documentation, not from payloads captured on a running Cursor. If you use
> Cursor, please [record real payloads](#record-real-payloads) and send them to us.

## Install

```bash
cagis install --agent cursor
cagis agents          # cursor should now show as governed by CAGIS
```

Or with the one-command installer: `curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --agent cursor`
(plus your usual `--url` / `--token`). `--all-agents` wires every supported agent that is installed.

`cagis install` wires Cursor only when it finds Cursor on this machine; otherwise it prints a
"not found — skipped" line and changes nothing. A wired agent is remembered in `~/.cagis/config.json`
(`agents`), so every later `cagis install` — including the one a signed self-update runs — wires it again.

To remove CAGIS from Cursor, run `cagis unwire cursor`: it deletes only CAGIS's entries (your own hooks
stay) and stops updates from wiring it again.

## Details

Everything below is generated from `plugin/hooks/agent-cursor.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | Cursor (`cursor`) |
| **Status** | beta — built from vendor documentation, not yet tested against the live agent |
| **Minimum version** | 3.24 |
| **Install** | `cagis install --agent cursor` |
| **Adapter** | `plugin/hooks/agent-cursor.mjs` |
| **Hook files (default locations)** | `~/.cursor/hooks.json` |

### What CAGIS covers

Native \~/.cursor/hooks.json gate, deny-only and failClosed: agent shell commands (beforeShellExecution), MCP tool calls (beforeMCPExecution, as mcp\_\_\<server\>\_\_\<tool\>), file writes/edits, deletes, sub-agent launches and web fetches (preToolUse); prompt DLP that can block (beforeSubmitPrompt); output DLP for MCP results only (postToolUse); Cursor-shaped payloads reaching CAGIS's imported Claude Code hooks are recognised and answered in Cursor's format.

### Limits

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

### Record real payloads

Add to \~/.cursor/hooks.json (merge into "hooks"; one entry per event you need), use Cursor, run `cagis captures`, then remove it:

```json
{
  "version": 1,
  "hooks": {
    "beforeShellExecution": [
      {
        "command": "cagis hook capture --agent cursor --event beforeShellExecution"
      }
    ]
  }
}
```

Use Cursor as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
