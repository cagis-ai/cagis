# CAGIS adapter: Windsurf (legacy Cascade hooks)

> **Beta — built from vendor documentation, not yet tested against the live agent.**
> The adapter (`plugin/hooks/agent-windsurf.mjs`) and its hook-payload fixtures
> ([`plugin/hooks/fixtures/agents/windsurf/`](../../hooks/fixtures/agents/windsurf/README.md)) were written from
> Windsurf (legacy Cascade hooks)'s published hook documentation, not from payloads captured on a running Windsurf (legacy Cascade hooks). If you use
> Windsurf (legacy Cascade hooks), please [record real payloads](#record-real-payloads) and send them to us.

## Install

```bash
cagis install --agent windsurf
cagis agents          # windsurf should now show as governed by CAGIS
```

Or with the one-command installer: `curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --agent windsurf`
(plus your usual `--url` / `--token`). `--all-agents` wires every supported agent that is installed.

`cagis install` wires Windsurf (legacy Cascade hooks) only when it finds Windsurf (legacy Cascade hooks) on this machine; otherwise it prints a
"not found — skipped" line and changes nothing. A wired agent is remembered in `~/.cagis/config.json`
(`agents`), so every later `cagis install` — including the one a signed self-update runs — wires it again.

To remove CAGIS from Windsurf (legacy Cascade hooks), run `cagis unwire windsurf`: it deletes only CAGIS's entries (your own hooks
stay) and stops updates from wiring it again.

## Details

Everything below is generated from `plugin/hooks/agent-windsurf.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | Windsurf (legacy Cascade hooks) (`windsurf`) |
| **Status** | beta — built from vendor documentation, not yet tested against the live agent |
| **Minimum version** | 1.12.41 |
| **Install** | `cagis install --agent windsurf` |
| **Adapter** | `plugin/hooks/agent-windsurf.mjs` |
| **Hook files (default locations)** | `~/.codeium/windsurf/hooks.json`, `~/.codeium/hooks.json` |

### What CAGIS covers

Exit-code gate (deny-only) on Cascade terminal commands (pre_run_command → Bash), file writes/edits (pre_write_code → MultiEdit; a new file → Write) and MCP tool calls (pre_mcp_tool_use → mcp\_\_\<server\>\_\_\<tool\>); prompt DLP block (pre_user_prompt); MCP usage telemetry (post_mcp_tool_use); no tool-output DLP (Cascade post-hooks cannot redact).

### Limits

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

### Record real payloads

Add to \~/.codeium/windsurf/hooks.json (JetBrains plugin: \~/.codeium/hooks.json), then restart Windsurf:

```json
{
  "hooks": {
    "pre_run_command": [
      {
        "command": "cagis hook capture --agent windsurf --event pre_run_command",
        "show_output": false
      }
    ],
    "pre_write_code": [
      {
        "command": "cagis hook capture --agent windsurf --event pre_write_code",
        "show_output": false
      }
    ],
    "pre_mcp_tool_use": [
      {
        "command": "cagis hook capture --agent windsurf --event pre_mcp_tool_use",
        "show_output": false
      }
    ],
    "pre_user_prompt": [
      {
        "command": "cagis hook capture --agent windsurf --event pre_user_prompt",
        "show_output": false
      }
    ],
    "post_mcp_tool_use": [
      {
        "command": "cagis hook capture --agent windsurf --event post_mcp_tool_use",
        "show_output": false
      }
    ]
  }
}
```

Use Windsurf (legacy Cascade hooks) as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
