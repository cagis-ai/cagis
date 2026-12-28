# CAGIS adapter: JetBrains Junie

> **Beta — built from vendor documentation, not yet tested against the live agent.**
> The adapter (`plugin/hooks/agent-junie.mjs`) and its hook-payload fixtures
> ([`plugin/hooks/fixtures/agents/junie/`](../../hooks/fixtures/agents/junie/README.md)) were written from
> JetBrains Junie's published hook documentation, not from payloads captured on a running JetBrains Junie. If you use
> JetBrains Junie, please [record real payloads](#record-real-payloads) and send them to us.

## Install

```bash
cagis install --agent junie
cagis agents          # junie should now show as governed by CAGIS
```

Or with the one-command installer: `curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --agent junie`
(plus your usual `--url` / `--token`). `--all-agents` wires every supported agent that is installed.

`cagis install` wires JetBrains Junie only when it finds JetBrains Junie on this machine; otherwise it prints a
"not found — skipped" line and changes nothing. A wired agent is remembered in `~/.cagis/config.json`
(`agents`), so every later `cagis install` — including the one a signed self-update runs — wires it again.

To remove CAGIS from JetBrains Junie, run `cagis unwire junie`: it deletes only CAGIS's entries (your own hooks
stay) and stops updates from wiring it again.

## Details

Everything below is generated from `plugin/hooks/agent-junie.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | JetBrains Junie (`junie`) |
| **Status** | beta — built from vendor documentation, not yet tested against the live agent |
| **Minimum version** | a Junie CLI with hooks (hooks docs dated 2026-12-15; no minimum version is published) |
| **Install** | `cagis install --agent junie` |
| **Adapter** | `plugin/hooks/agent-junie.mjs` |
| **Hook files (default locations)** | `~/.junie/config.json` |

### What CAGIS covers

PreToolUse gate on every tool call of the Junie CLI (shell — Bash / powershell —, Write / Edit / apply_patch edits, MCP and any other tool), deny-only (ask is enforced as deny) and fail-closed on a crashed or timed-out gate (blockOnError); prompt DLP on interactive prompts (UserPromptSubmit); tool-output DLP on successful tool calls (PostToolUse updatedToolOutput).

### Limits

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

### Record real payloads

Add to \~/.junie/config.json:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent junie --event PreToolUse"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent junie --event PostToolUse"
          }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent junie --event SessionEnd"
          }
        ]
      }
    ]
  }
}
```

Use JetBrains Junie as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
