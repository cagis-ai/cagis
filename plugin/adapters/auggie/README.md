# CAGIS adapter: Augment Auggie

> **Beta — built from vendor documentation, not yet tested against the live agent.**
> The adapter (`plugin/hooks/agent-auggie.mjs`) and its hook-payload fixtures
> ([`plugin/hooks/fixtures/agents/auggie/`](../../hooks/fixtures/agents/auggie/README.md)) were written from
> Augment Auggie's published hook documentation, not from payloads captured on a running Augment Auggie. If you use
> Augment Auggie, please [record real payloads](#record-real-payloads) and send them to us.

## Install

```bash
cagis install --agent auggie
cagis agents          # auggie should now show as governed by CAGIS
```

Or with the one-command installer: `curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --agent auggie`
(plus your usual `--url` / `--token`). `--all-agents` wires every supported agent that is installed.

`cagis install` wires Augment Auggie only when it finds Augment Auggie on this machine; otherwise it prints a
"not found — skipped" line and changes nothing. A wired agent is remembered in `~/.cagis/config.json`
(`agents`), so every later `cagis install` — including the one a signed self-update runs — wires it again.

To remove CAGIS from Augment Auggie, run `cagis unwire auggie`: it deletes only CAGIS's entries (your own hooks
stay) and stops updates from wiring it again.

## Details

Everything below is generated from `plugin/hooks/agent-auggie.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | Augment Auggie (`auggie`) |
| **Status** | beta — built from vendor documentation, not yet tested against the live agent |
| **Minimum version** | 1.2.0 |
| **Install** | `cagis install --agent auggie` |
| **Adapter** | `plugin/hooks/agent-auggie.mjs` |
| **Hook files (default locations)** | `~/.augment/settings.json` |

### What CAGIS covers

PreToolUse gate (deny-only) on bash, edit, write, web-fetch, github-api, linear, every MCP tool and Auggie 0.x's shell / file tools (launch-process, str-replace-editor, save-file, remove-files); no prompt DLP and no tool-output DLP (Auggie's PromptSubmit and PostToolUse cannot block or rewrite); MCP usage beacons, session-start cache sync and session-end cleanup.

### Limits

- ask is enforced as deny (Auggie hooks honour only "deny")
- detokenized input is never re-injected (no updatedInput)
- fail-open host: if the gate times out (CAGIS wires 30 s) or crashes, or exits with any code but 0 or 2, Auggie runs the tool — only exit 2 or a JSON deny blocks. The gate's own watchdog answers first: at the agent's timeout minus a safety margin it renders the CAGIS_FAIL_MODE decision (deny by default) — only a gate stuck in synchronous work, or one that never got to start, still reaches the agent's timeout (24 s here)
- no prompt DLP and no tool-output DLP: PromptSubmit runs in the background and PostToolUse cannot change the tool result
- user-level hooks (\~/.augment/settings.json) can be edited away by the user; for enforcement deploy the same hooks to the managed /etc/augment/settings.json (Windows: C:\\ProgramData\\Augment\\settings.json), which users cannot override
- repo hooks (\<workspace\>/.augment/settings.json and settings.local.json) also run; their order relative to the user file is unspecified, so a repo hook's updatedInput could rewrite a call after CAGIS checked it (CAGIS is placed last within \~/.augment/settings.json)
- not gated: the read-only tools read, grep, find, ls, web-search and codebase-retrieval
- github-api and linear have no canonical form: they reach the gate under their raw names, so only rules naming them, the unknown-tool default and DLP on their whole input apply (offline, with no policy.json rule allowing them, they are denied)
- Auggie 0.x: its shell / file tool names (launch-process, str-replace-editor, save-file, remove-files) are in the gate matcher, so those calls reach the gate (on 1.2+ /hooks flags them as legacy names); 0.x payloads are untested — the documented version is 1.2.0
- MCP servers are identified from mcp_metadata (includeMCPMetadata is wired), never from the tool name, which the MCP server chooses; without metadata an mcp\_\_-prefixed, multi-underscore or 64-character (possibly truncated) {tool}\_{server} name, or a server name containing "\_\_", is denied
- is_mcp_tool decides MCP vs built-in (mcp_metadata can ride along on a built-in call); a payload without it is classified from mcp_metadata, never turning a known Auggie tool into an MCP call
- edit / write / read paths are resolved the way Auggie's pi harness resolves them: against the hook's cwd, \~ and \~/ to the hook user's home directory, file:// URLs to their path; \~user and other \~ forms are denied
- a web-fetch call without a url string is denied (its whole input is still scanned)
- a 0.x remove-files call is gated as the shell command it amounts to — a synthesized Bash `rm -f -- <paths>` (each path resolved as Auggie resolves it), so the org's Bash rm rules apply; one whose paths CAGIS cannot read is denied
- Augment's VS Code / IntelliJ extensions are not documented to run hooks — only the Auggie CLI is governed (no auggie on PATH ⇒ not governed)
- Auggie 1.3+ asks before running hooks in a new workspace; whether that also holds back user-level hooks is unverified
- the toolPermissions script-policy (any non-zero exit denies) is a stronger fail-closed lever that CAGIS does not wire

### Record real payloads

Add to \~/.augment/settings.json, then start a new Auggie session:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": ".*",
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent auggie --event PreToolUse",
            "timeout": 30000
          }
        ],
        "metadata": {
          "includeMCPMetadata": true
        }
      }
    ],
    "PostToolUse": [
      {
        "matcher": ".*",
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent auggie --event PostToolUse",
            "timeout": 30000
          }
        ],
        "metadata": {
          "includeMCPMetadata": true
        }
      }
    ]
  }
}
```

Use Augment Auggie as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
