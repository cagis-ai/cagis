# Devin hook payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs — replace with captured payloads.** These payloads were NOT captured from a
running Devin CLI or Devin Local (Devin Desktop). They were written by hand from Cognition's documentation
and changelog (fetched 2026-12-20/21). Ids, paths and content are made up. When a live capture is available
(`cagis hook capture --agent devin --event <Event>`, wired with the snippet in `agent-devin.mjs`
`docs.capture`), replace each file with the captured payload and keep the file name.

Devin = Devin CLI (`devin`) and Devin Local, the same agent harness bundled in Devin Desktop (formerly
Windsurf). The legacy Cascade agent (Windsurf ≤ 3.8, JetBrains plugin) uses a different contract and is the
`windsurf` adapter.

| File | Event | What it pins |
|---|---|---|
| `pre-tool-use-exec.json` | PreToolUse | shell tool `exec` with `tool_input: { command, shell_id }` (the one documented `tool_input`) |
| `pre-tool-use-exec-unicode.json` | PreToolUse | non-ASCII command text survives parsing |
| `pre-tool-use-write-to-process.json` | PreToolUse | `write_to_process` (stdin to a running shell) — gated as Bash |
| `pre-tool-use-write.json` | PreToolUse | `write` → canonical Write (**input field names assumed**) |
| `pre-tool-use-edit.json` | PreToolUse | `edit` with a RELATIVE path → canonical Edit, path resolved against the project dir (**field names assumed**) |
| `pre-tool-use-apply-patch.json` | PreToolUse | `apply_patch` in the OpenAI patch grammar → canonical MultiEdit (**field name `patch` assumed**) |
| `pre-tool-use-read.json` | PreToolUse | `read` → canonical Read (read-only tools reach PreToolUse only) |
| `pre-tool-use-webfetch.json` | PreToolUse | `webfetch` → canonical WebFetch (**field names assumed**) |
| `pre-tool-use-mcp.json` | PreToolUse | MCP tool `mcp__<server>__<tool>` plus a `tool_provenance` object (**its shape is assumed**) |
| `pre-tool-use-mcp-call-tool.json` | PreToolUse | generic `mcp_call_tool` → `mcp__<server>__<tool>` (**field names assumed**) |
| `pre-tool-use-mcp-read-resource.json` | PreToolUse | `mcp_read_resource` → server-scoped `mcp__<server>__mcp_read_resource` (**field names assumed**) |
| `pre-tool-use-run-subagent.json` | PreToolUse | `run_subagent` → canonical Task (**field names assumed**) |
| `pre-tool-use-unknown-tool.json` | PreToolUse | an unmapped tool (`browser`) keeps its native name |
| `pre-tool-use-missing-fields.json` | PreToolUse | `exec` with no `tool_input` and no `session_id` (edge case) |
| `pre-tool-use-odd-types.json` | PreToolUse | wrong value types everywhere (edge case: parse must not throw) |
| `post-tool-use-exec.json` | PostToolUse | `tool_response: { success, output, error }` |
| `post-tool-use-exec-error.json` | PostToolUse | a failed tool: `success:false` with an `error` string |
| `post-tool-use-mcp.json` | PostToolUse | an MCP result in the same `{ success, output, error }` envelope (**assumed for MCP**) |
| `user-prompt-submit.json` | UserPromptSubmit | `prompt`, `session_id`, `prompt_id` |
| `session-start.json` | SessionStart | `source` (`startup`/`resume`), `session_id`, NO `prompt_id` (none before the first prompt) |
| `session-end.json` | SessionEnd | `reason` in Claude Code's vocabulary |

## Sources — one per field or behaviour relied on

| Fact | Source |
|---|---|
| Hook config locations: user `~/.config/devin/config.json` (`%APPDATA%\devin\config.json` on Windows) under a `"hooks"` key; project `.devin/hooks.v1.json`, `.devin/config.json`, `.devin/config.local.json`; Claude-format hooks also loaded from `.claude/settings*.json`, `~/.claude.json`, `~/.claude/settings*.json` when `read_config_from.claude` is on (the default) | https://docs.devin.ai/cli/extensibility/hooks/overview |
| Hook entry shape `{ "matcher": "<regex>", "hooks": [{ "type": "command", "command": "…", "timeout": <seconds> }] }`; `""` or an omitted matcher matches every tool | https://docs.devin.ai/cli/extensibility/hooks/overview |
| Exit codes: 0 success (stdout JSON parsed), 2 block, anything else = logged error that does NOT block (timeouts and unreadable output count as errors) | https://docs.devin.ai/cli/extensibility/hooks/overview |
| Stdout JSON: top-level `decision` (`"approve"` / `"block"`) + `reason`; `hookSpecificOutput.updatedInput` is MERGED into the tool arguments; `hookSpecificOutput.additionalContext` for UserPromptSubmit / SessionStart / PostToolUse | https://docs.devin.ai/cli/extensibility/hooks/overview |
| Every payload carries `session_id`; `prompt_id` is present after the first prompt; stdin fields include `hook_event_name`, `tool_name`, `tool_input` | https://docs.devin.ai/cli/extensibility/hooks/overview and https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks |
| Devin's lifecycle-hooks page lists no `cwd`, `transcript_path`, `permission_mode`, `tool_use_id`, `effort` or `scratchpad_dir` stdin field (re-checked 2026-12-21) | https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks |
| **Claude Code ALSO sends `prompt_id`** ("UUID for the user prompt currently being processed … absent until the first user input"), plus `transcript_path`, `cwd`, `permission_mode`, `effort`, `scratchpad_dir` and, on tool events, `tool_use_id` — so `prompt_id` alone never means Devin; `sniff()` claims only a Devin-native lowercase tool name (or `tool_provenance`) on a payload with none of those Claude Code fields | https://code.claude.com/docs/en/hooks ("Common input fields", fetched 2026-12-21) |
| PreToolUse: `tool_name`, `tool_input` (example `{ "command": "rm -rf /", "shell_id": "main" }`) | https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks |
| PostToolUse: `tool_response` is `{ success, output, error }` | https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks |
| UserPromptSubmit: `prompt`; SessionStart: `source` (`startup`/`resume`); SessionEnd: `reason`; Stop: `stop_hook_active` | https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks |
| Tool names: `read`, `write`, `edit`, `apply_patch`, `notebook_read`, `notebook_edit`, `grep`, `glob`, `exec`, `get_output`, `write_to_process`, `kill_shell`, `webfetch`, `ask_user_question`, `todo_write`, `exit_plan_mode`, `skill`, `run_subagent`, `read_subagent`, `request_scope`, `mcp_list_servers`, `mcp_list_tools`, `mcp_call_tool`, `mcp_read_resource` ("MCP management" tools — their inputs are NOT documented); MCP server tools appear as `mcp__<server>__<tool>` | https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks |
| More Devin CLI tool names: `web_search`, `web`, `browser`, `MultiEdit`, `code_search`, `find_code_context`, `find_file_by_name`, `skill_invoke`, `skill_list`, `skill_search` | https://docs.devin.ai/desktop/accounts/api-reference/get-tools (via the verified research) |
| `DEVIN_PROJECT_DIR` is set to the project root for every hook (no `cwd` field is documented) | https://docs.devin.ai/cli/extensibility/hooks/overview |
| Claude-format hooks get `session_id` and a per-turn `prompt_id` (Windsurf-format hooks get `trajectory_id` / `execution_id`) — v3000.2.17 | https://docs.devin.ai/cli/changelog/stable |
| Claude-format hooks that block by exiting 2 take their block reason from stderr — v3000.3.22 | https://docs.devin.ai/cli/changelog/stable |
| `fail_closed: true` blocks the action a hook guards when the hook itself fails to run; PostToolUse `hookSpecificOutput.updatedToolOutput` replaces a tool result before the model reads it; list-of-strings matchers — v3000.11.205 (changelog only; placement of `fail_closed` not documented) | https://docs.devin.ai/cli/changelog/stable |
| `PreToolUse` hooks receive a `tool_provenance` object identifying the skill or MCP server behind the call — v3000.10.21 (its fields are not documented) | https://docs.devin.ai/cli/changelog/stable |
| `UserPromptSubmit` (pre-user-prompt) hooks that exit 2 block the prompt — v2026.5.26-0 | https://docs.devin.ai/cli/changelog/stable |
| A malformed entry in a hooks file no longer hides the other hooks in that file — v3000.13.4; a hooks file declaring Claude Code's Notification / SubagentStop events no longer loses all its hooks — v3000.11.92; a single invalid config.json value no longer discards all user settings — v3000.5.20 (so an OLDER build may drop a whole hooks file over a key it does not know: `fail_closed` is not written when `devin --version` reports < 3000.11.205, and `detect()` reports an unreadable version) | https://docs.devin.ai/cli/changelog/stable (as cited by the adapter review; not re-fetched) |
| Read-only tool calls (reads, grep, glob) never show a permission prompt, so PreToolUse is their only gate — v2026.4.9-0 | https://docs.devin.ai/cli/changelog/stable |
| `.devin/hooks.v1.json` uses "the same format as Claude Code hooks" — v2026.4.1-0 / v2026.4.9-0 | https://docs.devin.ai/cli/changelog/stable |
| User config files allow JavaScript-style `//` and `/* */` comments | https://docs.devin.ai/cli/reference/configuration/config-file |
| Devin Desktop (formerly Windsurf) runs Devin Local on the Devin CLI harness and reads `~/.config/devin/config.json`; Restricted Mode disables hooks | https://docs.devin.ai/desktop/devin-local/customizations |
| Install locations used by `detect()`: `devin` binary (`~/.local/bin/devin`; Windows `%LOCALAPPDATA%\devin\bin\devin.exe`), Devin Desktop per-user data (`~/Library/Application Support/Devin`, `~/.config/Devin`, `%APPDATA%\Devin`), Desktop extensions `~/.devin/extensions` | https://docs.devin.ai/desktop/devin-desktop-faq (via the verified research) |

## Not verified (assumptions the fixtures and adapter make)

- **`tool_input` field names for every tool except `exec`.** Only `exec { command, shell_id }` is documented.
  The adapter reads the Claude Code names (`file_path`, `content`, `old_string`, `new_string`, `url`,
  `prompt`, …) plus common aliases, scans the whole input when it cannot find the content, and does not
  auto-allow a call when it cannot find the path / URL / patch headers / MCP server it needs.
- **`apply_patch` input** — assumed to be the OpenAI patch grammar (`*** Begin Patch` / `*** Add|Update|Delete
  File:` / `*** Move to:`) under a `patch` (or `input`) field, or a unified diff.
- **`mcp_call_tool` input** — assumed `{ server_name | server, tool_name | tool, arguments }`. With no
  argument field every other field is the arguments; two argument fields (or one beside unknown fields) are
  all kept and the call is never auto-allowed.
- **The `tool_provenance` shape** — only its existence is documented.
- **Whether PostToolUse for MCP tools uses the same `{ success, output, error }` envelope.**
- **The format of `updatedToolOutput`** (string vs object, e.g. the `{ success, output, error }` envelope) —
  CAGIS sends the redacted output as a string and does NOT claim a rewrite (`caps.output.rewrite: false`). If
  Devin rejects that type it may discard the whole hook answer, the `additionalContext` notice included.
  Mirroring the envelope would need the original response in `render` (the core passes only
  `{ redactedText, notice }`).
- **`exec` fields beyond `command` / `shell_id`** — `description`, `timeout*`, `run_in_background` /
  `background`, `cwd` / `workdir` are assumed harmless; any OTHER field (e.g. `env`, `stdin`) makes the call
  unreadable (never auto-allowed) and its text is appended to the gated command.
- **`mcp_read_resource` / `mcp_list_tools` input** — assumed to name the server under the same keys as
  `mcp_call_tool` (`server_name` / `server` / …).
- **`devin --version` output** — assumed to contain a dotted version (`3000.17.16`, `2026.5.26-0`); Devin
  Desktop's bundled Devin Local has no CLI on PATH, so its version is reported as unreadable.
- **Where `fail_closed` goes** — CAGIS puts it on the handler object, as in the verified research example.
- **Whether `cwd` / `transcript_path` are sent** — not documented; the adapter uses them when present and
  otherwise falls back to `DEVIN_PROJECT_DIR`. With neither, relative tool paths are anchored on the hook's own
  working directory (ASSUMED to be the session's, as for Junie and Cline) so an anchored path rule still applies;
  the event's `cwd` stays unset.
