# CAGIS adapter: GitHub Copilot

> **Beta — built from vendor documentation, not yet tested against the live agent.**
> The adapter (`plugin/hooks/agent-copilot.mjs`) and its hook-payload fixtures
> ([`plugin/hooks/fixtures/agents/copilot/`](../../hooks/fixtures/agents/copilot/README.md)) were written from
> GitHub Copilot's published hook documentation, not from payloads captured on a running GitHub Copilot. If you use
> GitHub Copilot, please [record real payloads](#record-real-payloads) and send them to us.

## Install

```bash
cagis install --agent copilot
cagis agents          # copilot should now show as governed by CAGIS
```

Or with the one-command installer: `curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --agent copilot`
(plus your usual `--url` / `--token`). `--all-agents` wires every supported agent that is installed.

`cagis install` wires GitHub Copilot only when it finds GitHub Copilot on this machine; otherwise it prints a
"not found — skipped" line and changes nothing. A wired agent is remembered in `~/.cagis/config.json`
(`agents`), so every later `cagis install` — including the one a signed self-update runs — wires it again.

To remove CAGIS from GitHub Copilot, run `cagis unwire copilot`: it deletes only CAGIS's entries (your own hooks
stay) and stops updates from wiring it again.

## Details

Everything below is generated from `plugin/hooks/agent-copilot.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | GitHub Copilot (`copilot`) |
| **Status** | beta — built from vendor documentation, not yet tested against the live agent |
| **Minimum version** | 1.0.86 |
| **Install** | `cagis install --agent copilot` |
| **Adapter** | `plugin/hooks/agent-copilot.mjs` |
| **Hook files (default locations)** | `~/.copilot/hooks/cagis-gate.json`, `~/.copilot/hooks/cagis.json` |

### What CAGIS covers

Copilot CLI preToolUse gate (ask supported interactively) on bash / powershell commands and text typed into a running shell, file create / edit / str_replace_editor / apply_patch, web_fetch, task sub-agents, run_program and MCP tools; prompt DLP via userPromptTransformed (a blocked prompt is replaced by a notice before the model sees it); tool-output DLP via postToolUse modifiedResult (the model reads the redacted text).

### Limits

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

### Record real payloads

Save as \~/.copilot/hooks/cagis-capture.json, then restart Copilot:

```json
{
  "version": 1,
  "hooks": {
    "preToolUse": [
      {
        "type": "command",
        "bash": "cagis hook capture --agent copilot --event preToolUse",
        "powershell": "cagis hook capture --agent copilot --event preToolUse"
      }
    ]
  }
}
```

Use GitHub Copilot as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
