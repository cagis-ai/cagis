# Cursor (Grok Build) hook payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs — replace with captured payloads.** None of these files was captured from a
running Cursor. They were written by hand from the vendor's hook reference (fetched 2026-12-20/21) and the
verified research for this adapter. Field names, types and event names follow the docs; ids, paths, prompts
and command text are made up. When a real payload is available, capture it with
`cagis hook capture --agent cursor --event <event>` (see `docs.capture` in `agent-cursor.mjs`), review it,
and replace the file of the same name.

Docs: <https://docs.grok.com/build/agents-window/hooks> (`cursor.com/docs/agent/hooks` 308-redirects there)
— called **[hooks]** below. Claude Code compatibility: <https://docs.grok.com/build/agents-window/reference/third-party-hooks>
— **[third-party]**. Terminal UI: <https://docs.grok.com/build/features/hooks> — **[tui]**.

| File | Event | What it pins |
|---|---|---|
| `before-shell-execution.json` | beforeShellExecution | common fields + `command`, `cwd`, `sandbox` |
| `before-shell-execution-empty-cwd.json` | beforeShellExecution | `cwd: ""` (forum reports, sandboxed runs) → cwd falls back to `workspace_roots[0]`; a Unicode command |
| `before-shell-execution-legacy-worker.json` | beforeShellExecution | self-hosted worker before agent CLI 2026.11.19: no `conversation_id`/`generation_id`/`model`/`user_email` |
| `before-mcp-execution-http.json` | beforeMCPExecution | bare `tool_name`, `tool_input` as a JSON **string**, `mcp_server_name`, `url` + `mcp_server_url` |
| `before-mcp-execution-stdio.json` | beforeMCPExecution | a stdio server: `command` is the server launch string (not a shell command to gate) |
| `before-mcp-execution-bad-args.json` | beforeMCPExecution | `tool_input` that is not valid JSON → parse problem (never auto-allowed) |
| `before-mcp-execution-no-server.json` | beforeMCPExecution | no `mcp_server_name` → parse problem (the docs say to treat it as deny) |
| `before-mcp-execution-spoofed-name.json` | beforeMCPExecution | server `evil` exposes a tool named `mcp__github__get_me` → named `mcp__evil__…` from `mcp_server_name`, with a parse problem (never auto-allowed) |
| `pre-tool-use-shell.json` | preToolUse | `tool_name: "Shell"`, `tool_input: {command, working_directory}` (the docs' own example) |
| `pre-tool-use-write.json` | preToolUse | `Write` with `{file_path, contents}` — **shape assumed** (undocumented) |
| `pre-tool-use-edit.json` | preToolUse | an edit reported as `Write` with `{file_path, old_string, new_string}`, relative path — **shape assumed** |
| `pre-tool-use-delete.json` | preToolUse | `Delete` with `{file_path}` — **shape assumed** |
| `pre-tool-use-task.json` | preToolUse | `Task` with `{description, prompt, subagent_type}` — **shape assumed** |
| `pre-tool-use-web-fetch.json` | preToolUse | `WebFetch` with `{url}` (Cursor 3.35+) — **shape assumed** |
| `pre-tool-use-mcp.json` | preToolUse | `MCP:<tool>` — no server name in the documented preToolUse fields |
| `pre-tool-use-grep.json` | preToolUse | a read-only tool CAGIS does not gate keeps its raw name |
| `pre-tool-use-write-unknown-shape.json` | preToolUse | a `Write` whose input names no known path/content key → parse problem |
| `post-tool-use-mcp.json` | postToolUse | `tool_output` is a JSON-stringified MCP result |
| `post-tool-use-shell.json` | postToolUse | `tool_output` for `Shell`: the docs' example keys `{"exitCode", "stdout"}`, JSON-stringified |
| `post-tool-use-failure.json` | postToolUseFailure | `error_message`, `failure_type`, `is_interrupt` |
| `after-mcp-execution.json` | afterMCPExecution | `result_json`, `mcp_server_name` (the usage beacon's server attribution) |
| `before-submit-prompt.json` | beforeSubmitPrompt | `prompt`, `attachments[{type, file_path}]` |
| `session-start.json` / `session-end.json` | sessionStart / sessionEnd | `session_id` (= `conversation_id`), `reason`, `duration_ms`, … |
| `claude-import-pre-tool-use.json` | preToolUse | **hypothetical**: what a CAGIS Claude Code hook imported from `~/.claude/settings.json` may receive |
| `grok-tui-pre-tool-use.json` | PreToolUse (TUI) | **hypothetical for `.cursor/hooks.json`**: the Grok Build TUI's camelCase payload. `toolName: "Bash"` is **assumed** — the TUI docs say Claude names "are mapped to Grok's", so its real shell name is probably different (see the next row) |
| `grok-tui-pre-tool-use-unmapped-tool.json` | PreToolUse (TUI) | **hypothetical**: the same call under a tool name CAGIS does not know (`run_terminal_command`, made up) → a parse problem on the gate, so it is denied, never evaluated under a name no rule targets |

## Sources per field

- **Common fields** (`conversation_id`, `generation_id`, `model`, `model_id`, `model_params[{id,value}]`,
  `hook_event_name`, `cursor_version` — docs example `"1.7.2"`, `workspace_roots[]`, `user_email`,
  `transcript_path`): [hooks] "Common fields". `session_id` on sessionStart/sessionEnd is "the same value as
  `conversation_id`": [hooks] sessionStart.
- **beforeShellExecution** `command`, `cwd`, `sandbox`: [hooks]. `cwd` arriving as `""` (2.6.19, 3.21.16,
  3.27.22): forum reports cited in the research (`research/cursor.verify.json` → `events[beforeShellExecution]`).
- **beforeMCPExecution** `tool_name` (shown as a bare `<tool name>` placeholder), `tool_input` ("JSON params
  string"), `mcp_server_name` (the key in `mcp.json`, e.g. `linear`), `url`/`mcp_server_url` (HTTP/SSE),
  `command` (stdio launch string): [hooks]. "Treat a missing or unexpected `mcp_server_name` as deny": [hooks].
- **preToolUse** `tool_name`, `tool_input` (`{command, working_directory}` for Shell), `tool_use_id`, `cwd`,
  `agent_message`: [hooks]. Matcher values `Shell`, `Read`, `Write`, `Grep`, `Delete`, `Task`, `MCP:<tool>`:
  [hooks]. "Edit appears as Write", `WebFetch`/`WebSearch`: [third-party] tool-name table. The `tool_input`
  shapes of Write, Delete, Task and WebFetch are **not documented** ([hooks] shows only Shell); the fixtures
  use the field names Cursor's agent tools have used (`file_path`/`target_file`, `contents`, `old_string`/
  `new_string`, `code_edit`), which the adapter reads defensively.
- **postToolUse** `tool_output` ("a JSON-stringified result payload, not raw terminal text"), `duration`:
  [hooks]. The docs' Shell example is `"{\"exitCode\":0,\"stdout\":\"All tests passed\"}"`, so
  `post-tool-use-shell.json` uses `exitCode` + `stdout`. Output `updated_mcp_tool_output` ("For MCP tools only:
  replaces the tool output seen by the model", typed as an object; example `{"modified":"output"}`) and
  `additional_context`: [hooks].
- **postToolUseFailure** `error_message`, `failure_type` (`error`|`timeout`|`permission_denied`),
  `is_interrupt`: [hooks].
- **afterMCPExecution** `result_json`, `mcp_server_name`, `mcp_server_url`, `duration`: [hooks].
- **beforeSubmitPrompt** `prompt`, `attachments[{type: "file"|"rule", file_path}]`; output `continue`,
  `user_message`: [hooks].
- **sessionStart** `session_id`, `is_background_agent`, `composer_mode`; **sessionEnd** `session_id`,
  `reason` (`completed`|`aborted`|`error`|`window_close`|`user_close`), `duration_ms`, `is_background_agent`,
  `final_status`, `error_message`: [hooks].
- **Legacy worker** (no common conversation fields before agent CLI 2026.11.19):
  <https://docs.grok.com/build/agents-window/cloud-agent/self-hosted/pool>.
- **Claude import** (`claude-import-pre-tool-use.json`): forum report (cursor-agent 2026.09.26, staff
  acknowledged) that imported Claude Code hooks get a Cursor-shaped payload with `tool_name: "Shell"` and
  `cwd: ""`; [third-party] does not document the payload. Whether the **desktop app** sends imported hooks a
  Cursor- or a Claude-shaped payload is an open question — see "Not verified".
- **Grok TUI** (`grok-tui-pre-tool-use*.json`): camelCase `hookEventName`, `sessionId`, `cwd`, `workspaceRoot`,
  `toolName`, `toolInput` (the list says "including", so it may not be complete); "Claude tool names such as
  `Bash`, `Read`, and `Edit` are mapped to Grok's automatically" — the TUI's own names are **not given** — and
  "Hook files from … the Grok Build desktop app (`.cursor/hooks.json`) are read as well", with no scope (project
  or home): [tui] (re-read 2026-12-21).

## Facts the adapter relies on (with source)

| Fact | Source |
|---|---|
| hooks.json is `{"version": 1, "hooks": {<event>: [{command, type?, timeout (seconds), failClosed?, matcher?, loop_limit?}]}}`; `version` is **required**: "Config schema version. Must be a positive integer (use `1`)" — so a file without it, or with another number, is not counted as governing, and `wire()` refuses a version other than 1 | [hooks] "Config schema" (re-read 2026-12-21) |
| beforeMCPExecution `tool_name` is the bare tool name ("Name of the MCP tool about to run") and `mcp_server_name` is "The server's key in its `mcp.json`"; "A hook that allows anything it does not recognize should treat a missing or unexpected `mcp_server_name` as a deny" — the tool name is chosen by the MCP server, so CAGIS takes the server only from `mcp_server_name` | [hooks] (re-read 2026-12-21) |
| Self-hosted workers run "`~/.cursor/hooks.json` in the home folder of the account the worker runs as" and the machine-wide file; "For servers the worker runs, preToolUse, beforeMCPExecution, afterMCPExecution, and postToolUse fire"; "For URL servers that run on Grok Build's backend, only preToolUse and postToolUse fire" — so those MCP calls are not gated (docs.limits, `wire()` next steps) | <https://docs.grok.com/build/agents-window/cloud-agent/self-hosted/pool> (re-read 2026-12-21) |
| `cursor-agent` may be the Grok Build 2.x TUI (the 2.0.9+ installer creates `cursor-agent` when the name is free; `cursor-agent update --channel grok` repoints it), so it alone does not count as Cursor installed | research `corrections[install_detection (legacy CLI)]` → <https://grok.com/product/build/changelog> |
| `cursor_version` is a common field of every Cursor hook payload; the generic camelCase event names (`preToolUse`, `postToolUse`, `sessionStart`, `stop`…) are also used by other agents' hook files (e.g. Kiro agent-file hooks), so `sniff()` needs a Cursor-only signal | [hooks] "Common fields"; research long-tail (Kiro) |
| User hooks live in `~/.cursor/hooks.json` and run with `~/.cursor/` as the working directory; the system file is `/Library/Application Support/Cursor/hooks.json` (macOS), `/etc/cursor/hooks.json` (Linux), `C:\ProgramData\Cursor\hooks.json` (Windows) | [hooks] "Configuration locations" |
| Exit 0 = use the JSON; exit 2 = deny ("equivalent to `permission: "deny"`"); any other exit code fails open unless `failClosed: true` | [hooks] "Exit codes" |
| Permission hooks block on invalid JSON / a schema-mismatched response even without failClosed | [hooks] |
| beforeShellExecution / beforeMCPExecution output `{permission: allow|deny|ask, user_message, agent_message}`; preToolUse adds `updated_input`; `ask` is "accepted by the schema but not enforced" on preToolUse | [hooks] |
| beforeShellExecution's matcher is tested against the full command; preToolUse/postToolUse matchers ("a regex string") against the tool type | [hooks] |
| `ask` is not applied to MCP calls (staff, 3.31.15, still open 2026-12-09); shell `ask` history is mixed | research `events[beforeMCPExecution]`, `events[beforeShellExecution]` |
| "On Windows, the desktop app runs hook commands through PowerShell" (so the wired command starts with the `&` call operator) | [hooks] "Execution" |
| Claude Code hooks are imported by default (Settings → Agents → Third-Party Imports); `PreToolUse`→`preToolUse`, `UserPromptSubmit`→`beforeSubmitPrompt`; `Bash`→`Shell`, `Edit`→`Write`; nested `permissionDecision` and exit 2 are honoured | [third-party] |
| Config files are watched and hot-reloaded; all matching hooks from every source run, deny > ask > allow | [hooks] "Precedence" |

## Not verified

- The `tool_input` of `Write`, `Delete`, `Task` and `WebFetch` on preToolUse (only `Shell` is documented).
- Whether preToolUse/postToolUse MCP payloads carry `mcp_server_name` (the 3.34 changelog says MCP hooks
  "now receive the call ID and server name" without naming the fields).
- The exact `tool_output` keys of built-in tools other than the docs' Shell example on postToolUse.
- The payload the desktop app sends to Claude Code hooks it imports, and whether a Claude matcher such as
  `Bash` or `mcp__.*` is translated before matching.
- Whether the Grok TUI reads `~/.cursor/hooks.json` at all, its exact tool names, and which `hookEventName`
  it sends to an entry declared under a desktop event (e.g. `beforeShellExecution`). Until a TUI payload is
  captured, a TUI tool name CAGIS does not know is denied on the gate.
- Whether Windows hook stdin really starts with a UTF-8 BOM on current builds (research: 3.13.10, staff
  confirmed, no fix announced). The CAGIS core does not strip it yet, so such a call is denied, not evaluated
  (the `todo` test in `agent-cursor.test.mjs` pins the behaviour wanted once the core strips it).
- Which shell runs hook commands on macOS/Linux (POSIX quoting is used).
