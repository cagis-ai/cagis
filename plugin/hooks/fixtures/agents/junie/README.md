# JetBrains Junie CLI hook payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs — replace with captured payloads.** These payloads were NOT captured from a
running Junie CLI. They were written by hand from the official Junie CLI documentation (pages dated
2026-12-15, re-read 2026-12-21). Paths, ids and content are made up. When a real payload is available,
capture it (`cagis hook capture --agent junie --event <Event>`, see `docs.capture` in `agent-junie.mjs`)
and replace the file, keeping its name.

| File | Event | What it pins | Source |
|---|---|---|---|
| `pre-tool-use-bash.json` | PreToolUse | `hook_event_name`, `tool_name: "Bash"`, `tool_input: { command, run_in_background, timeout }` | [hooks, PreToolUse input example][hooks] |
| `pre-tool-use-powershell.json` | PreToolUse | the Windows shell tool is `powershell` (its `tool_input.command` is ASSUMED to mirror Bash) | [hooks, tool names][hooks] |
| `pre-tool-use-write.json` | PreToolUse | `Write` with `tool_input: { file_path, content }` | [hooks, tool inputs][hooks] |
| `pre-tool-use-edit.json` | PreToolUse | `Edit` with `file_path` (documented); `old_string` / `new_string` are ASSUMED (Claude-compatible names, not documented) | [hooks, tool inputs][hooks] |
| `pre-tool-use-apply-patch.json` | PreToolUse | `apply_patch` reported under its own name with `tool_input: { patch }` (documented); the `*** Begin Patch` body format is ASSUMED | [hooks, "Edit\|Write does not match apply_patch"][hooks] |
| `pre-tool-use-apply-patch-unified.json` | PreToolUse | the same tool with a git unified diff body — the other format the adapter accepts, in case Junie uses it | assumption (format undocumented) |
| `pre-tool-use-read.json` | PreToolUse | `Read` with `file_path` (input field ASSUMED) | [hooks, tool names][hooks] |
| `pre-tool-use-glob.json` | PreToolUse | `Glob` keeps its name (input fields ASSUMED) | [hooks, tool names][hooks] |
| `pre-tool-use-mcp.json` | PreToolUse | an MCP call named `mcp__<server>__<tool>` — ASSUMED: the docs give no MCP name format for PreToolUse | [research corrections: MCP name format undocumented][hooks] |
| `pre-tool-use-mcp-string-args.json` | PreToolUse | MCP arguments as a JSON string (defensive; not documented) | assumption |
| `pre-tool-use-mcp-bare-name.json` | PreToolUse | an MCP call matched "on the tool name, e.g. `github`" — the only MCP naming the docs show (PermissionRequest) | [hooks, PermissionRequest][hooks] |
| `pre-tool-use-unicode.json` | PreToolUse | non-ASCII command text survives parsing | edge case |
| `pre-tool-use-with-session.json` | PreToolUse | `session_id` / `cwd` / `project_path` on a tool event — not shown in the examples, but the docs say inputs are "illustrative" and "more fields may be present"; a relative `file_path` | [hooks, input note][hooks] |
| `pre-tool-use-missing-fields.json` | PreToolUse | no tool fields at all | edge case |
| `pre-tool-use-odd-types.json` | PreToolUse | wrong value types (`command: 42`, object session id, numeric cwd) | edge case |
| `post-tool-use-bash.json` | PostToolUse | `tool_response: { stdout, stderr, interrupted, isImage, exit_code }`, `tool_use_id`, `duration_ms` | [hooks, PostToolUse input][hooks] |
| `post-tool-use-write.json` | PostToolUse | `tool_response: { output, filePath }` for Write/Edit | [hooks, PostToolUse input][hooks] |
| `user-prompt-submit.json` | UserPromptSubmit | `session_id`, `cwd`, `project_path`, `prompt` | [hooks, UserPromptSubmit input][hooks] |
| `session-start.json` | SessionStart | `session_id`, `cwd`, `project_path`, `source` (`startup`/`resume`/`clear`/`compact`) | [hooks, SessionStart input][hooks] |
| `session-end.json` | SessionEnd | only `reason` (`prompt_input_exit`/`other`/`logout`) — no session id or cwd | [hooks, SessionEnd input][hooks] |

## Facts the adapter relies on (and where they come from)

Junie CLI hooks — <https://junie.jetbrains.com/docs/junie-cli-hooks.html> (dated 2026-12-15):

- Hooks live under the top-level `hooks` key of `~/.junie/config.json` (or a file passed with
  `--config-location`); each event maps to a list of entries `{ matcher?, when?, hooks: [...], id? }`, and a
  handler is `{ type: "command", command, timeout? (seconds), async?, blockOnError?, strictJsonOutput? }`.
  An entry without `matcher` runs for every value. `UserPromptSubmit` and `Stop` take no matcher.
- Commands run through `sh -c` (macOS/Linux) or `cmd /c` (Windows).
- PreToolUse response: exit 2 blocks the tool regardless of stdout; on exit 0 the TOP-LEVEL `decision`
  (`allow`/omitted, `ask`, `block`/`deny`) with `reason` and `updatedInput` is read. `hookSpecificOutput`
  is not a PreToolUse field, so a Claude-format deny is silently ignored (research `long-tail.verify.json`).
- Any other non-zero exit, a timeout or a launch error lets the tool run unless `blockOnError: true` (sync
  PreToolUse and Stop only); non-JSON stdout on exit 0 is treated as context unless `strictJsonOutput: true`.
- PostToolUse: `hookSpecificOutput.updatedToolOutput` / `updatedMCPToolOutput` replace what the agent sees
  ("a non-string value is sent as JSON text"; last hook wins); `additionalContext` is appended.
- UserPromptSubmit: `decision: "block"` blocks the prompt. It fires only in the interactive TUI.
- Hosts: TUI fires every event; batch (`-p`) fires SessionStart, PreToolUse, PostToolUse, Stop, StopFailure,
  SessionEnd; ACP fires only SessionStart, PreToolUse and SessionEnd.
- PermissionRequest: exit 0 without a decision AUTO-APPROVES — CAGIS never wires it.
- Default timeouts (seconds): PreToolUse / UserPromptSubmit / SessionStart 10, PostToolUse 600,
  SessionEnd 2 (10 s budget).

Junie CLI configuration — <https://junie.jetbrains.com/docs/junie-cli-configuration.html>:

- `config.json` also holds `model`, `effort`, `provider`, `brave`, `flags`, `byok`, `proxies`, … (so a wire
  must keep every other key, and the file can hold BYOK API keys — written 0600).
- `hooks` from `<project>/.junie/config.json` are ignored; `--config-default-locations false` /
  `JUNIE_CONFIG_DEFAULT_LOCATIONS=false` stops `~/.junie/config.json` loading at all.

Junie environment variables — <https://junie.jetbrains.com/docs/environment-variables.html>:

- `JUNIE_HOME` relocates `~/.junie`; `JUNIE_DATA` is the managed launcher's data dir (default
  `~/.local/share/junie`); `JUNIE_CONFIG_LOCATION` adds config files; `JUNIE_PROXY_CONFIG` is inline JSON.

## Not verified (replace with captures)

- Whether PreToolUse / PostToolUse carry `session_id` / `cwd` (the examples show neither). Without them the
  adapter keys the session on the hook's working directory.
- The `Edit`, `Read`, `Glob`, `Grep` and `powershell` input field names.
- The `apply_patch` body format (`*** Begin Patch` vs. a unified diff) — the adapter reads both and flags a
  patch with no file header as a problem (the gate then never auto-allows it).
- The MCP tool name format on tool events.
- Whether `ask` prompts in batch (`-p`) or brave mode — the adapter is deny-only for that reason.

[hooks]: https://junie.jetbrains.com/docs/junie-cli-hooks.html
