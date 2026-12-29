# CAGIS adapter: Factory Droid

> **Beta — built from vendor documentation, not yet tested against the live agent.**
> The adapter (`plugin/hooks/agent-droid.mjs`) and its hook-payload fixtures
> ([`plugin/hooks/fixtures/agents/droid/`](../../hooks/fixtures/agents/droid/README.md)) were written from
> Factory Droid's published hook documentation, not from payloads captured on a running Factory Droid. If you use
> Factory Droid, please [record real payloads](#record-real-payloads) and send them to us.

## Install

```bash
cagis install --agent droid
cagis agents          # droid should now show as governed by CAGIS
```

Or with the one-command installer: `curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --agent droid`
(plus your usual `--url` / `--token`). `--all-agents` wires every supported agent that is installed.

`cagis install` wires Factory Droid only when it finds Factory Droid on this machine; otherwise it prints a
"not found — skipped" line and changes nothing. A wired agent is remembered in `~/.cagis/config.json`
(`agents`), so every later `cagis install` — including the one a signed self-update runs — wires it again.

To remove CAGIS from Factory Droid, run `cagis unwire droid`: it deletes only CAGIS's entries (your own hooks
stay) and stops updates from wiring it again.

## Details

Everything below is generated from `plugin/hooks/agent-droid.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | Factory Droid (`droid`) |
| **Status** | beta — built from vendor documentation, not yet tested against the live agent |
| **Minimum version** | 1.26.0 |
| **Install** | `cagis install --agent droid` |
| **Adapter** | `plugin/hooks/agent-droid.mjs` |
| **Hook files (default locations)** | `~/.factory/hooks.json` |

### What CAGIS covers

PreToolUse gate (deny-only) on every tool except Read, LS, Glob, Grep, WebSearch, TodoWrite, Skill, AskUser, ExitSpecMode — Execute (shell), Create / Edit / ApplyPatch (files), FetchUrl, Task, MCP and connector tools, GenerateDroid, Script and tools Droid adds later; ask is enforced as deny, and an allow defers to Droid's own permission prompts; prompt DLP (UserPromptSubmit); no tool-output DLP.

### Limits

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

### Record real payloads

Add to \~/.factory/hooks.json (Droid reloads it live):

```json
{
  "PreToolUse": [
    {
      "matcher": "*",
      "hooks": [
        {
          "type": "command",
          "command": "cagis hook capture --agent droid --event PreToolUse"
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
          "command": "cagis hook capture --agent droid --event PostToolUse"
        }
      ]
    }
  ],
  "UserPromptSubmit": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "cagis hook capture --agent droid --event UserPromptSubmit"
        }
      ]
    }
  ],
  "SessionStart": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "cagis hook capture --agent droid --event SessionStart"
        }
      ]
    }
  ]
}
```

Use Factory Droid as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
