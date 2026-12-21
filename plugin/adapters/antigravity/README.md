# CAGIS adapter: Google Antigravity

> **Beta — built from vendor documentation, not yet tested against the live agent.**
> The adapter (`plugin/hooks/agent-antigravity.mjs`) and its hook-payload fixtures
> ([`plugin/hooks/fixtures/agents/antigravity/`](../../hooks/fixtures/agents/antigravity/README.md)) were written from
> Google Antigravity's published hook documentation, not from payloads captured on a running Google Antigravity. If you use
> Google Antigravity, please [record real payloads](#record-real-payloads) and send them to us.

## Install

```bash
cagis install --agent antigravity
cagis agents          # antigravity should now show as governed by CAGIS
```

Or with the one-command installer: `curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --agent antigravity`
(plus your usual `--url` / `--token`). `--all-agents` wires every supported agent that is installed.

`cagis install` wires Google Antigravity only when it finds Google Antigravity on this machine; otherwise it prints a
"not found — skipped" line and changes nothing. A wired agent is remembered in `~/.cagis/config.json`
(`agents`), so every later `cagis install` — including the one a signed self-update runs — wires it again.

To remove CAGIS from Google Antigravity, run `cagis unwire antigravity`: it deletes only CAGIS's entries (your own hooks
stay) and stops updates from wiring it again.

## Details

Everything below is generated from `plugin/hooks/agent-antigravity.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | Google Antigravity (`antigravity`) |
| **Status** | beta — built from vendor documentation, not yet tested against the live agent |
| **Minimum version** | agy CLI 1.5.30 / Antigravity App 2.41.1 (hooks exist earlier, but older builds have fail-open hook bugs; quoted Windows hook commands need CLI 1.5.8 / App 2.33.0) |
| **Install** | `cagis install --agent antigravity` |
| **Adapter** | `plugin/hooks/agent-antigravity.mjs` |
| **Hook files (default locations)** | `~/.gemini/config/hooks.json` |

### What CAGIS covers

PreToolUse gate on EVERY tool (matcher \*): run_command and manage_task send_input → Bash, write_file / edit_file → Write / Edit / MultiEdit, read_file → Read, read_url_content → WebFetch, search_web → WebSearch, invoke_subagent / schedule → Task, MCP (call_mcp_tool, eager mcp\_\*) → mcp\_\_\<server\>\_\_\<tool\>, any other tool by its raw name; ask → force_ask; prompt DLP on every model call (PreInvocation terminate); tool-output DLP (PostToolUse overwriteResult).

### Limits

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

### Record real payloads

Add this group to \~/.gemini/config/hooks.json (keep your other groups; re-running `cagis install` removes it), restart Antigravity, use it, then run `cagis captures`:

```json
{
  "cagis-capture": {
    "enabled": true,
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent antigravity --event PreToolUse"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent antigravity --event PostToolUse"
          }
        ]
      }
    ],
    "PreInvocation": [
      {
        "type": "command",
        "command": "cagis hook capture --agent antigravity --event PreInvocation"
      }
    ],
    "SessionStart": [
      {
        "type": "command",
        "command": "cagis hook capture --agent antigravity --event SessionStart"
      }
    ],
    "Stop": [
      {
        "type": "command",
        "command": "cagis hook capture --agent antigravity --event Stop"
      }
    ]
  }
}
```

Use Google Antigravity as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
