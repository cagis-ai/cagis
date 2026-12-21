# Gemini CLI hook payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs — replace with captured payloads.** These payloads were NOT captured from a running
Gemini CLI. They were written by hand from the hook input types and the code that fills them in the
google-gemini/gemini-cli source at tag `v0.74.1`, so field names, optional fields and value types follow the
source. Paths, ids and content are made up. Replace each file with a captured payload
(`cagis hook capture --agent gemini-cli --event <Event>`, wired as in the adapter's `docs.capture`) when one is
available, and keep the file name.

| File | Event | What it pins |
|---|---|---|
| `before-tool-shell.json` | BeforeTool | `run_shell_command` with `{command, description, dir_path, is_background}` → canonical `Bash {command, description}` |
| `before-tool-write-file.json` | BeforeTool | `write_file {file_path, content}` with a RELATIVE path (Gemini resolves it against the project dir) → `Write` |
| `before-tool-replace.json` | BeforeTool | `replace {file_path, instruction, old_string, new_string, allow_multiple}` → `Edit` (`allow_multiple` → `replace_all`) |
| `before-tool-mcp.json` | BeforeTool | MCP tool `mcp_<server>_<tool>` with `mcp_context` (stdio server: `command`/`args`/`cwd`) → `mcp__github__create_issue` |
| `before-tool-mcp-http.json` | BeforeTool | a server and tool whose names contain `_`: only `mcp_context` tells them apart (HTTP server: `url`) |
| `before-tool-mcp-no-context.json` | BeforeTool | the same name WITHOUT `mcp_context` — the split is ambiguous, so the adapter reports a `problem` |
| `before-tool-web-fetch.json` | BeforeTool | `web_fetch {prompt}`: the URL is inside the prompt (Gemini's `parsePrompt`) → `WebFetch {url, prompt}` |
| `before-tool-web-fetch-multi.json` | BeforeTool | a prompt with two URLs — one `WebFetch` cannot carry both as separate subjects, so a `problem` |
| `before-tool-invoke-agent.json` | BeforeTool | `invoke_agent {agent_name, prompt}` → `Task {description, prompt, subagent_type}` |
| `before-tool-unknown-unicode.json` | BeforeTool | a tool CAGIS does not map (`discovered_tool_*`) keeps its raw name and input; unicode survives |
| `before-tool-odd-types.json` | BeforeTool | wrong value types (numeric `session_id`, null `cwd`, an array `command`) — parse must not throw |
| `before-tool-missing-fields.json` | BeforeTool | only `hook_event_name` — parse must not throw |
| `after-tool-shell.json` | AfterTool | `tool_response {llmContent, returnDisplay}`; shell `llmContent` is the text the model sees (`Output: …`) |
| `after-tool-mcp.json` | AfterTool | MCP `llmContent` is a GenAI `Part[]` (`{text}`, `{inlineData}`) — what the model sees, not the raw MCP result |
| `after-tool-error.json` | AfterTool | `tool_response.error {message, type}` marks a failed tool |
| `after-tool-activate-skill.json` | AfterTool | `activate_skill {name}` → canonical `Skill {skill}` (asset usage) |
| `before-agent.json` | BeforeAgent | `prompt`, no tool fields |
| `session-start.json` | SessionStart | `source` is `startup` / `resume` / `clear` |
| `session-end.json` | SessionEnd | `reason` is `exit` / `clear` / `logout` / `prompt_input_exit` / `other` |

## Sources (google-gemini/gemini-cli, `v0.74.1`)

Base: `https://github.com/google-gemini/gemini-cli/blob/v0.74.1/`

| Field / fact | Source |
|---|---|
| `session_id`, `transcript_path` (may be `""`), `cwd` (= the working dir), `hook_event_name`, `timestamp` on every event | `packages/core/src/hooks/hookEventHandler.ts` (`createBaseInput`) |
| BeforeTool `tool_name`, `tool_input`, optional `mcp_context`, optional `original_request_name` | `packages/core/src/hooks/hookEventHandler.ts` (`fireBeforeToolEvent`), `packages/core/src/hooks/types.ts` (`BeforeToolInput`) |
| `mcp_context {server_name, tool_name, command?, args?, cwd?, url?, tcp?}`, sent only for MCP tools whose server config is found | `packages/core/src/hooks/types.ts` (`McpToolContext`), `packages/core/src/core/coreToolHookTriggers.ts` (`extractMcpContext`) |
| AfterTool `tool_response {llmContent, returnDisplay, error}`; `tool_input` is the args actually run | `packages/core/src/core/coreToolHookTriggers.ts`, `packages/core/src/hooks/hookEventHandler.ts` (`fireAfterToolEvent`) |
| BeforeAgent `prompt`; SessionStart `source`; SessionEnd `reason` | `packages/core/src/hooks/types.ts` (`SessionStartSource`, `SessionEndReason`) |
| Tool names and parameters (`run_shell_command`, `write_file`, `replace`, `read_file`, `glob`, `grep_search`, `list_directory`, `web_fetch`, `google_web_search`, `activate_skill`) | `packages/core/src/tools/definitions/base-declarations.ts`, `packages/core/src/tools/tool-names.ts` |
| `invoke_agent {agent_name, prompt}` | `packages/core/src/agents/agent-tool.ts` |
| MCP tool name `mcp_<server>_<tool>` (sanitized by `generateValidName`; `_` separator since v0.33.0, `server__tool` or the bare tool name before) | `packages/core/src/tools/mcp-tool.ts` |
| MCP `llmContent` = `Part[]` (`{text}` wrapped as untrusted, image/audio → a `{text}` label + `{inlineData}`) | `packages/core/src/tools/mcp-tool.ts` (`transformMcpContentToParts`) |
| Shell `llmContent` = `Output: …` plus optional `Error:` / `Exit Code:` / `Signal:` / `Process Group PGID:` lines | `packages/core/src/tools/shell.ts` |
| `web_fetch` URLs: the `url` parameter when set, else every whitespace-separated `http(s)://` token of `prompt` | `packages/core/src/tools/web-fetch.ts` (`parsePrompt`) |
| `write_file` / `replace` resolve a relative `file_path` against the target (project) dir | `packages/core/src/tools/write-file.ts`, `packages/core/src/tools/edit.ts` |
| `ToolErrorType` values (`file_not_found`, `mcp_tool_error`, …) | `packages/core/src/tools/tool-error.ts` |

What the adapter relies on beyond the payload shape (response contract, config file) is listed with its source
in the header of `plugin/hooks/agent-gemini-cli.mjs`.

## Not verified

- No payload here was captured from a running Gemini CLI.
- `returnDisplay` can also be an `AnsiOutput` object (shell, interactive mode); only the string form is pinned.
- Whether a sub-agent's own tool calls reach BeforeTool exactly like top-level calls (they go through the same
  `Scheduler` in the source; not observed).
- Browser-agent tools: the research suggests they reach hooks under their bare chrome-devtools names with no
  `mcp_context`; no fixture pins that.
