# Gemini CLI hook payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs — replace with captured payloads.** These payloads were NOT captured from a running
Gemini CLI. They were written by hand from the hook input types and the code that fills them in the
google-gemini/gemini-cli source at tag `v0.74.1`, so field names, optional fields and value types follow the
source. Paths, ids and content are made up. Replace each file with a captured payload
(`cagis hook capture --agent gemini-cli --event <Event>`, wired as in the adapter's `docs.capture`) when one is
available, and keep the file name.

| File | Event | What it pins |
|---|---|---|
| `before-tool-shell.json` | BeforeTool | `run_shell_command` with `{command, description, dir_path, is_background}` → canonical `Bash {command, description, dir_path}` (dir_path = the project dir: no problem) |
| `before-tool-shell-sandbox-expansion.json` | BeforeTool | `run_shell_command` with a `dir_path` outside the project and `additional_permissions` → `Bash` with both kept and a `problem` (never auto-allowed) |
| `before-tool-write-file.json` | BeforeTool | `write_file {file_path, content}` with a RELATIVE path (Gemini resolves it against the project dir) → `Write` |
| `before-tool-write-file-at-path.json` | BeforeTool | `write_file` to `@.github/workflows/ci.yml` — Gemini drops the `@` (unless a literal `@…` path exists) → `Write` to `<cwd>/.github/workflows/ci.yml` + a `problem` |
| `before-tool-replace.json` | BeforeTool | `replace {file_path, instruction, old_string, new_string, allow_multiple}` → `Edit` (`allow_multiple` → `replace_all`) |
| `before-tool-replace-nul-path.json` | BeforeTool | `replace` of `.e\u0000nv` — Gemini removes every NUL → `Edit` of `<cwd>/.env` + a `problem` |
| `before-tool-mcp.json` | BeforeTool | MCP tool `mcp_<server>_<tool>` with `mcp_context` (stdio server: `command`/`args`/`cwd`) → `mcp__github__create_issue` |
| `before-tool-mcp-http.json` | BeforeTool | a server and tool whose names contain `_`: only `mcp_context` tells them apart (HTTP server: `url`) |
| `before-tool-mcp-no-context.json` | BeforeTool | the same name WITHOUT `mcp_context` — the split is ambiguous, so the adapter reports a `problem` |
| `before-tool-web-fetch.json` | BeforeTool | `web_fetch {prompt}`: the URL is inside the prompt (Gemini's `parsePrompt`) → `WebFetch {url, prompt}` |
| `before-tool-web-fetch-multi.json` | BeforeTool | a prompt with two URLs — one `WebFetch` cannot carry both as separate subjects, so a `problem` |
| `before-tool-web-fetch-url-and-prompt.json` | BeforeTool | `url` AND a prompt naming ANOTHER URL — by default Gemini ignores `url` and fetches the prompt's; the adapter lists both and reports a `problem` |
| `before-tool-invoke-agent.json` | BeforeTool | `invoke_agent {agent_name, prompt}` → `Task {description, prompt, subagent_type}` |
| `before-tool-unknown-unicode.json` | BeforeTool | a tool CAGIS does not map (`discovered_tool_*`) keeps its raw name and input; unicode survives |
| `before-tool-odd-types.json` | BeforeTool | wrong value types (numeric `session_id`, null `cwd`, an array `command`) — parse must not throw |
| `before-tool-missing-fields.json` | BeforeTool | only `hook_event_name` — parse must not throw |
| `after-tool-shell.json` | AfterTool | `tool_response {llmContent, returnDisplay}`; shell `llmContent` is the text the model sees (`Output: …`) |
| `after-tool-mcp.json` | AfterTool | MCP `llmContent` is a GenAI `Part[]` (`{text}`, `{inlineData}`) — what the model sees, not the raw MCP result |
| `after-tool-error.json` | AfterTool | `tool_response.error {message, type}` marks a failed tool |
| `after-tool-read-background-output.json` | AfterTool | `read_background_output {pid, lines}` — a background command's log reaches the model here, so output DLP covers it |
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
| `web_fetch` URLs: by default `execute()` IGNORES `url` and fetches every whitespace-separated `http(s)://` token of `prompt` (normalised `url.href`); only when `config.getDirectWebFetch()` is on does it fetch `url` instead (`executeExperimental`). The hook cannot see the mode, so the adapter takes the union. (`getConfirmationDetails` prefers `url` — what the user is SHOWN, not what runs.) A `github.com/…/blob/…` URL becomes `raw.githubusercontent.com/…` in direct mode and in the default mode's fallback (`convertGithubUrlToRaw`) | `packages/core/src/tools/web-fetch.ts` (`execute`, `executeExperimental`, `parsePrompt`, `validateToolParamValues`) |
| `write_file` / `replace` resolve `file_path` with `resolveDefensiveToolPath(filePath, targetDir)`: every NUL is removed; if the literal path does not exist, a leading `@` and the slashes after it are dropped (`@/x` and `@\x` without a disk check; other `@…` unless a literal `@<first segment>` exists); the result is `path.resolve(targetDir, …)` | `packages/core/src/utils/paths.ts` (`resolveDefensiveToolPath`), `packages/core/src/tools/write-file.ts`, `packages/core/src/tools/edit.ts` |
| `run_shell_command {command, description?, dir_path?, is_background?, delay_ms?, additional_permissions?}`; the command runs in `path.resolve(targetDir, dir_path)` (any workspace root, `validatePathAccess`); any `additional_permissions` value makes the confirmation a `sandbox_expansion` request (`PARAM_ADDITIONAL_PERMISSIONS = 'additional_permissions'`) | `packages/core/src/tools/shell.ts` (`ShellToolParams`, `executeInternal`, `getConfirmationDetails`), `packages/core/src/tools/definitions/base-declarations.ts` |
| Background shells: `read_background_output {pid, lines?, delay_ms?}` returns the process log as `llmContent`; `list_background_processes` returns `[PID n] STATUS: \`command\`` lines | `packages/core/src/tools/shellBackgroundTools.ts` |
| The payload `cwd` is `config.getWorkingDir()`; tools resolve against `config.getTargetDir()` — the same directory in the CLI (assumed, not observed) | `packages/core/src/hooks/hookEventHandler.ts` (`createBaseInput`), `packages/core/src/config/config.ts` |
| `ToolErrorType` values (`file_not_found`, `mcp_tool_error`, …) | `packages/core/src/tools/tool-error.ts` |

What the adapter relies on beyond the payload shape (response contract, config file) is listed with its source
in the header of `plugin/hooks/agent-gemini-cli.mjs`. The facts behind the wiring and `detect()` checks:

| Fact | Source |
|---|---|
| Hook output: stdout (else stderr) is parsed as JSON first and an object wins over the exit code; only a top-level `decision` of `deny`/`block` blocks (`permissionDecision` is never read); plain text blocks only with an exit code other than 0/1 | `packages/core/src/hooks/hookRunner.ts` (`convertPlainTextToHookOutput`), `packages/core/src/hooks/types.ts` (`isBlockingDecision`), `packages/core/src/hooks/hookAggregator.ts` |
| Windows hooks always run in PowerShell (`pwsh`/`powershell -NoProfile -NonInteractive -Command <cmd>; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`), Unix hooks in `bash -c` | `packages/core/src/utils/shell-utils.ts` (`getShellConfiguration`), `packages/core/src/hooks/hookRunner.ts` |
| `GEMINI_CLI_HOME` is used verbatim when non-empty (`if (envHome) return envHome;`), so a relative value depends on Gemini's cwd | `packages/core/src/utils/paths.ts` (`homedir`), `packages/core/src/config/storage.ts` |
| Settings strings (hook commands included) expand `$VAR`, `${VAR}`, `${VAR:-default}` at load time; an unset variable stays as written | `packages/cli/src/utils/envVarResolver.ts` |
| Hooks on by default and MCP tools named `mcp_<server>_<tool>` only from v0.33.0 (`minVersion`) | `gemini-cli.verify.json` corrections (`hooks_min_version`), the v0.28.0 / v0.32.0 / v0.33.0 sources |

## Not verified

- No payload here was captured from a running Gemini CLI.
- `returnDisplay` can also be an `AnsiOutput` object (shell, interactive mode); only the string form is pinned.
- Whether a sub-agent's own tool calls reach BeforeTool exactly like top-level calls (they go through the same
  `Scheduler` in the source; not observed).
- Browser-agent tools: the research suggests they reach hooks under their bare chrome-devtools names with no
  `mcp_context`; no fixture pins that.
