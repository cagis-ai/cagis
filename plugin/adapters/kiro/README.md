# CAGIS adapter: Kiro

> **Beta — built from vendor documentation, not yet tested against the live agent.**
> The adapter (`plugin/hooks/agent-kiro.mjs`) and its hook-payload fixtures
> ([`plugin/hooks/fixtures/agents/kiro/`](../../hooks/fixtures/agents/kiro/README.md)) were written from
> Kiro's published hook documentation, not from payloads captured on a running Kiro. If you use
> Kiro, please [record real payloads](#record-real-payloads) and send them to us.

## Install

```bash
cagis install --agent kiro
cagis agents          # kiro should now show as governed by CAGIS
```

Or with the one-command installer: `curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --agent kiro`
(plus your usual `--url` / `--token`). `--all-agents` wires every supported agent that is installed.

`cagis install` wires Kiro only when it finds Kiro on this machine; otherwise it prints a
"not found — skipped" line and changes nothing. A wired agent is remembered in `~/.cagis/config.json`
(`agents`), so every later `cagis install` — including the one a signed self-update runs — wires it again.

To remove CAGIS from Kiro, run `cagis unwire kiro`: it deletes only CAGIS's entries (your own hooks
stay) and stops updates from wiring it again.

## Details

Everything below is generated from `plugin/hooks/agent-kiro.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | Kiro (`kiro`) |
| **Status** | beta — built from vendor documentation, not yet tested against the live agent |
| **Minimum version** | Kiro CLI 3.0 (V3 harness — global hooks) |
| **Install** | `cagis install --agent kiro` |
| **Adapter** | `plugin/hooks/agent-kiro.mjs` |
| **Hook files (default locations)** | `~/.kiro/hooks/cagis.json` |

### What CAGIS covers

Kiro CLI V3 harness only (global \~/.kiro/hooks/cagis.json, or $KIRO_HOME/hooks): PreToolUse gate on every tool call, deny-only (exit 2 + reason) — shell (execute_bash / execute_pwsh), file writes (fs_write / fs_append / str_replace, and `code` rewrites as Edit), MCP tools, web_fetch, sub-agents (incl. subagent/\<agent\>) and reads; prompt DLP (UserPromptSubmit, blocks with exit 2); no tool-output DLP; V2-harness runs and the Kiro IDE / Web are not governed.

### Limits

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

### Record real payloads

Save as \~/.kiro/hooks/cagis-capture.json (or $KIRO_HOME/hooks/), start a new kiro-cli session, then delete it (capture records stdin only — a prompt Kiro passes in env USER_PROMPT is not captured):

```json
{
  "version": "v1",
  "hooks": [
    {
      "name": "cagis-capture-pre",
      "trigger": "PreToolUse",
      "matcher": "*",
      "action": {
        "type": "command",
        "command": "cagis hook capture --agent kiro --event PreToolUse"
      }
    },
    {
      "name": "cagis-capture-prompt",
      "trigger": "UserPromptSubmit",
      "action": {
        "type": "command",
        "command": "cagis hook capture --agent kiro --event UserPromptSubmit"
      }
    },
    {
      "name": "cagis-capture-post",
      "trigger": "PostToolUse",
      "matcher": "*",
      "action": {
        "type": "command",
        "command": "cagis hook capture --agent kiro --event PostToolUse"
      }
    },
    {
      "name": "cagis-capture-start",
      "trigger": "SessionStart",
      "action": {
        "type": "command",
        "command": "cagis hook capture --agent kiro --event SessionStart"
      }
    },
    {
      "name": "cagis-capture-end",
      "trigger": "SessionEnd",
      "action": {
        "type": "command",
        "command": "cagis hook capture --agent kiro --event SessionEnd"
      }
    }
  ]
}
```

Use Kiro as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
