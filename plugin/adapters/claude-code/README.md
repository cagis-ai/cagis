# CAGIS adapter: Claude Code

Claude Code is CAGIS's reference agent: the canonical tool contract every other adapter maps onto is
Claude Code's own hook contract. The adapter is `plugin/hooks/agent-claude.mjs`; the hooks CAGIS wires are listed in
`plugin/.claude-plugin/plugin.json` and in `buildHooksConfig()` in `plugin/hooks/cagis.mjs` (a parity test keeps
them in sync). See [`plugin/README.md`](../../README.md) for what each hook does.

## Install

```bash
cagis install         # always wires Claude Code
cagis agents          # claude-code should show as governed by CAGIS
```

`cagis install` writes the hooks into `~/.claude/settings.json`, so they run in the CLI and in the desktop
app (plugin-provided hooks do not run in the desktop app). `cagis unwire claude-code` removes them; Claude
Code is then not governed, and any later `cagis install` (or auto-enroll) wires it again.

## Details

Everything below is generated from `plugin/hooks/agent-claude.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | Claude Code (`claude-code`) |
| **Status** | stable |
| **Minimum version** | 2.1.121 (tool-output rewrite) |
| **Install** | `cagis install` (always wired) |
| **Adapter** | `plugin/hooks/agent-claude.mjs` |
| **Hook files (default locations)** | `~/.claude/settings.json` |

### What CAGIS covers

PreToolUse gate (Bash, Write, Edit, MultiEdit, NotebookEdit, WebFetch, Task, MCP) with ask + input rewrite; prompt and output DLP; inventory; forensic capture.

### Limits

- plugin-provided hooks do not run in the desktop app — `cagis install` wires \~/.claude/settings.json instead

### Record real payloads

Add to \~/.claude/settings.json:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent claude-code --event PreToolUse"
          }
        ]
      }
    ]
  }
}
```

Use Claude Code as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
