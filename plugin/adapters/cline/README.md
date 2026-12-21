# CAGIS adapter: Cline

> **Beta — built from vendor documentation, not yet tested against the live agent.**
> The adapter (`plugin/hooks/agent-cline.mjs`) and its hook-payload fixtures
> ([`plugin/hooks/fixtures/agents/cline/`](../../hooks/fixtures/agents/cline/README.md)) were written from
> Cline's published hook documentation, not from payloads captured on a running Cline. If you use
> Cline, please [record real payloads](#record-real-payloads) and send them to us.

## Install

```bash
cagis install --agent cline
cagis agents          # cline should now show as governed by CAGIS
```

Or with the one-command installer: `curl -fsSL https://<your-cagis-host>/install.sh | sh -s -- --agent cline`
(plus your usual `--url` / `--token`). `--all-agents` wires every supported agent that is installed.

`cagis install` wires Cline only when it finds Cline on this machine; otherwise it prints a
"not found — skipped" line and changes nothing. A wired agent is remembered in `~/.cagis/config.json`
(`agents`), so every later `cagis install` — including the one a signed self-update runs — wires it again.

To remove CAGIS from Cline, run `cagis unwire cline`: it deletes only CAGIS's entries (your own hooks
stay) and stops updates from wiring it again.

## Details

Everything below is generated from `plugin/hooks/agent-cline.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | Cline (`cline`) |
| **Status** | beta — built from vendor documentation, not yet tested against the live agent |
| **Minimum version** | 3.36 (hooks; CAGIS wires macOS/Linux) — verified against the Cline v4 VS Code extension and the SDK/CLI source |
| **Install** | `cagis install --agent cline` |
| **Adapter** | `plugin/hooks/agent-cline.mjs` |
| **Hook files (default locations)** | `~/Documents/Cline/Hooks/PreToolUse`, `~/Documents/Cline/Hooks/UserPromptSubmit`, `~/Documents/Cline/Hooks/TaskStart` |

### What CAGIS covers

Global Cline hooks (\~/Documents/Cline/Hooks, macOS/Linux): a PreToolUse gate on every Cline tool — commands, file edits and patches, reads, searches, web fetches, sub-agent launches, MCP tools — deny-only, where a block cancels the whole task; prompt DLP on UserPromptSubmit (enforced by the VS Code extension, report-only in the CLI); a task-start sync. No tool-output DLP.

### Limits

- a deny — and every ask, which Cline cannot show — cancels the whole task, not just the tool call (Cline hooks have no per-call deny and no approval prompt)
- every tool reaches the gate, including reads, searches, ask_question and submit_and_exit. Native reads and searches (read_file / read_files → Read, search_codebase / search_files → Grep) are allowed without a policy call, as Claude Code never gates reads; under a default-ask policy any other tool ends the task — allow routine tools (ask_question, submit_and_exit, plan_mode_respond) in your CAGIS policy before rolling out
- Cline fails OPEN when a hook times out (30 s in the VS Code extension, 120 s in the CLI) or is killed — it runs the tool; a gate that cannot start, crashes or answers garbage is turned into a block by the CAGIS wrapper. The gate's own watchdog answers first: at the agent's timeout minus a safety margin it renders the CAGIS_FAIL_MODE decision (deny by default) — only a gate stuck in synchronous work, or one that never got to start, still reaches the agent's timeout (24 s here, under the extension's 30 s)
- the VS Code extension runs no hook while Cline's Enable Hooks setting is off (`cagis agents` reports it from \~/.cline/data/globalState.json, but not an organization's remote config), and the Cline CLI runs none under --yolo
- a workspace hook (.clinerules/hooks, .cline/hooks) runs alongside the CAGIS gate: it can block too, and in the CLI a later hook's overrideInput can change a tool input after CAGIS approved it
- prompt DLP only blocks in the VS Code extension; the Cline CLI runs UserPromptSubmit detached (report-only)
- no tool-output DLP: Cline's PostToolUse cannot replace a tool's output
- TaskComplete / TaskCancel are not wired: a Cline task's local token vault and chain trail are not wiped when it ends (those events fire mid-conversation)
- a multi-file read_files call is ONE Read subject (paths joined by newlines); a fetch_web_content call with several URLs is blocked (CAGIS evaluates one URL per call)
- the VS Code extension forwards only object tool inputs: a call whose input the model sent as a bare string or list (an apply_patch, run_commands, read_files or search_codebase) reaches CAGIS without it and is blocked
- an editor call whose old_text is the literal text "null" is evaluated as a Write (the extension sends a null old_text as "null" too)
- an MCP tool name Cline shortened or sanitized (…\_\<8 hex\> tail, with or without its \_\_ separator), or one that splits ambiguously on \_\_ (a server named "mcp" included), is blocked: its server and tool cannot be read reliably
- sub-agent launches are gated as Task (the sub-agent's own tool calls are gated too); a configured sub-agent is recognized by its subagent\_ / use_subagent\_ tool-name prefix
- in the CLI a relative path is evaluated against both the workspace (git) root and the session cwd when `cline` runs in a subdirectory — a path rule must hold for both
- Windows is not wired: Cline runs \<Event\>.ps1 hooks there, but CAGIS does not write them yet (`cagis install` reports Cline as not wired on such a machine); on Linux CAGIS also wires the VS Code extension's XDG Documents folder (\~/Cline/Hooks when xdg-user-dir reports none)
- global hooks only: $CLINE_DIR/hooks and workspace hook folders are left to you

### Record real payloads

Create \~/Documents/Cline/Hooks/PreToolUse (chmod 700) containing:

```sh
#!/bin/sh
# cagis-managed: cline PreToolUse
cagis_hook() { cagis hook capture --agent cline --event PreToolUse; }
cagis_hook
```

Use Cline as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
