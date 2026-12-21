# Cline hook payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs — replace with captured payloads.** None of these files was captured from a
running Cline. They were written by hand from the Cline source (`cline/cline`, `main`, read 2026-12-21) and
the Cline docs. Field names, nesting and event names follow the source; ids, paths, prompts and command text
are made up. When a real payload is available, capture it with `cagis hook capture --agent cline --event <event>`
(see `docs.capture` in `agent-cline.mjs`), review it, and replace the file of the same name.

## Sources

| Tag | Source |
|---|---|
| **[ext-adapter]** | <https://github.com/cline/cline/blob/main/apps/vscode/src/sdk/hooks-adapter.ts> — VS Code extension v4: `completeParams`, `toStringRecord`, the six events it wires |
| **[ext-factory]** | <https://github.com/cline/cline/blob/main/apps/vscode/src/core/hooks/hook-factory.ts> — extension hook discovery (global + `.clinerules/hooks`), exact file name, `X_OK` |
| **[ext-process]** | <https://github.com/cline/cline/blob/main/apps/vscode/src/core/hooks/HookProcess.ts> — stdin write + end, EPIPE tolerated, timeout → SIGTERM, output parsing |
| **[ext-disk]** | <https://github.com/cline/cline/blob/main/apps/vscode/src/core/storage/disk.ts> and <https://github.com/cline/cline/blob/main/apps/vscode/src/core/storage/documents-path.ts> — `<Documents>/Cline/Hooks`; Documents via `xdg-user-dir DOCUMENTS` on Linux |
| **[ext-utils]** | <https://github.com/cline/cline/blob/main/apps/vscode/src/core/hooks/hooks-utils.ts> — `hooksEnabled` defaults to `true` |
| **[cli-payload]** | <https://github.com/cline/cline/blob/main/apps/cli/src/utils/hooks.ts> — CLI `basePayload`, `tool_call` / `tool_result` / `prompt_submit` payloads, `mapParams` |
| **[sdk-hooks]** | <https://github.com/cline/cline/blob/main/sdk/packages/core/src/hooks/hook-file-hooks.ts> — file → event mapping, control parsing (`cancel`, `errorMessage`, `contextModification`, `overrideInput`), merge rules, detached events |
| **[sdk-config]** | <https://github.com/cline/cline/blob/main/sdk/packages/core/src/hooks/hook-file-config.ts> and <https://github.com/cline/cline/blob/main/sdk/packages/shared/src/storage/paths.ts> — hook search paths, allowed extensions, `CLINE_DIR` |
| **[sdk-runner]** | <https://github.com/cline/cline/blob/main/sdk/packages/core/src/hooks/subprocess-runner.ts> — last `HOOK_CONTROL\t` line else the whole trimmed stdout, exit code ignored, 120 s timeout |
| **[sdk-tools]** | <https://github.com/cline/cline/blob/main/sdk/packages/core/src/extensions/tools/schemas.ts> and `constants.ts` beside it — v4 tool names and input schemas |
| **[sdk-mcp]** | <https://github.com/cline/cline/blob/main/sdk/packages/core/src/extensions/mcp/name-transform.ts> and `tools.ts` beside it — MCP tool names `${server}__${tool}`, the sanitize/truncate + `_<sha1-8>` rule, arguments object as input |
| **[sdk-example]** | <https://github.com/cline/cline/blob/main/sdk/examples/hooks/PreToolUse_ClineignoreGuard.sh> — reads both payload shapes, `workspaceRoots[0]` as cwd, prints `{"cancel": false}` on allow |
| **[docs-cli]** | <https://docs.cline.bot/cli/configuration> — `~/.cline/hooks` and `~/Documents/Cline/Hooks`, `CLINE_DIR`, workspace `.cline/hooks` / legacy `.clinerules/hooks` |
| **[docs-tools]** | <https://docs.cline.bot/tools-reference/all-cline-tools.md> — v3 tool names (`execute_command`, `write_to_file`, `replace_in_file`, `use_mcp_tool`, …) |
| **[blog-3.36]** | <https://cline.bot/blog/cline-v3-36-hooks> — hooks introduced in v3.36, "macOS and Linux only" |

## Fields

| Field | Shape | Source |
|---|---|---|
| `clineVersion` | extension: the extension version; CLI: `$CLINE_VERSION` or `""` | [ext-adapter], [cli-payload] |
| `hookName` | extension: the event file name (`PreToolUse`, …); CLI: the SDK event (`tool_call`, `tool_result`, `prompt_submit`, `agent_start`, …) | [ext-adapter], [cli-payload] |
| `timestamp` | extension: epoch-ms **string**; CLI: ISO-8601 | [ext-adapter], [cli-payload] |
| `workspaceRoots` | `string[]` — CAGIS takes `[0]` as cwd (an `{path}` entry is read too, defensively) | [ext-adapter], [cli-payload], [sdk-example] |
| `userId` | extension: account id; CLI: `$CLINE_USER_ID` / `$USER` | [ext-adapter], [cli-payload] |
| `taskId` | extension: the task id; CLI: the conversation id | [ext-adapter], [cli-payload] |
| `sessionContext.rootSessionId` | CLI only, optional — the root session shared by sub-agents (CAGIS's session id when present) | [cli-payload] |
| `model.{provider,slug}` | extension only | [ext-adapter] |
| `agent_id`, `parent_agent_id`, `iteration` | CLI only | [cli-payload] |
| `tool_call.{id,name,input}` | CLI only — `input` is the model's **raw** input (any JSON) | [cli-payload], [sdk-hooks] |
| `preToolUse.{toolName,parameters}` | both; extension `parameters` = `toStringRecord(input)` (strings kept, everything else JSON-stringified, a non-object input becomes `{}`); CLI = `mapParams(input)` | [ext-adapter], [cli-payload] |
| `postToolUse.{toolName,parameters,result,success,executionTimeMs}` | both; `result` is a string | [ext-adapter], [cli-payload] |
| `tool_result.{id,name,input,output,error,durationMs,startedAt,endedAt}` | CLI only | [cli-payload] |
| `userPromptSubmit.{prompt,attachments}` | both | [ext-adapter], [cli-payload] |
| `taskStart.taskMetadata.{taskId,ulid,initialTask}` | extension (`{}` in the CLI) | [ext-adapter] |

## Files

| File | Shape | What it pins |
|---|---|---|
| `pre-tool-use-run-commands-sdk.json` | CLI | `run_commands {commands: [..]}` → Bash, one command per line; `rootSessionId` as the session |
| `pre-tool-use-run-commands-extension.json` | extension | the same tool with `commands` JSON-stringified by `toStringRecord` |
| `pre-tool-use-run-commands-structured.json` | CLI | `{commands: [{command, args}]}` → POSIX-quoted args |
| `pre-tool-use-string-input-sdk.json` | CLI | a bare-string input: raw in `tool_call.input`, `{}` in `preToolUse.parameters` |
| `pre-tool-use-string-input-extension.json` | extension | the same call after `toStringRecord` dropped it → parse problem |
| `pre-tool-use-editor-replace.json` | extension | `editor {path, old_text, new_text}` → Edit, path resolved on the workspace root |
| `pre-tool-use-editor-create.json` | CLI | `editor` without `old_text`/`insert_line` (creates the file) → Write |
| `pre-tool-use-editor-insert.json` | extension | `insert_line` (stringified) → Edit with an empty `old_string` |
| `pre-tool-use-unicode.json` | extension | Unicode path and content survive unchanged |
| `pre-tool-use-apply-patch.json` | CLI | `apply_patch {input}` with Add / Update + Move / Delete → MultiEdit, every path on its own line |
| `pre-tool-use-read-files.json` | CLI | `read_files {files: [{path, start_line?, end_line?}]}` → Read |
| `pre-tool-use-search-codebase.json` | extension | `search_codebase {queries}` → Grep |
| `pre-tool-use-fetch-web-content.json` | CLI | `fetch_web_content {requests: [{url, prompt}]}` → WebFetch |
| `pre-tool-use-fetch-web-content-multi.json` | CLI | two URLs in one call → parse problem (one URL per evaluated call) |
| `pre-tool-use-mcp.json` | CLI | MCP tool `github__create_issue` → `mcp__github__create_issue` |
| `pre-tool-use-mcp-hashed.json` | CLI | a transformed MCP name (`…_<8 hex>`) → parse problem |
| `pre-tool-use-skills.json` | extension | `skills {skill, args}` → Skill |
| `pre-tool-use-unknown-tool.json` | CLI | `ask_question` keeps its raw name and input |
| `pre-tool-use-name-mismatch.json` | CLI | `tool_call.name` ≠ `preToolUse.toolName` → parse problem (the raw `tool_call` is mapped) |
| `pre-tool-use-legacy-execute-command.json` | extension v3 | `execute_command {command, requires_approval}` → Bash |
| `pre-tool-use-legacy-write-to-file.json` | extension v3 | `write_to_file {path, content}` → Write |
| `pre-tool-use-legacy-replace-in-file.json` | extension v3 | `replace_in_file {path, diff}` → Edit |
| `pre-tool-use-legacy-use-mcp-tool.json` | extension v3 | `use_mcp_tool {server_name, tool_name, arguments: "<JSON>"}` → `mcp__<server>__<tool>` |
| `pre-tool-use-missing-fields.json` | — | only `hookName` → tool `unknown` + parse problem, anon session |
| `pre-tool-use-odd-types.json` | — | non-string tool name, string parameters, object `taskId`, string `workspaceRoots` |
| `user-prompt-submit.json` | extension | `userPromptSubmit.prompt` |
| `user-prompt-submit-sdk.json` | CLI | `hookName: "prompt_submit"` |
| `task-start.json` | extension | `taskStart.taskMetadata` |
| `post-tool-use.json` | extension | `postToolUse.result` / `success: true` |
| `post-tool-use-failure.json` | extension | `success: false` → `isError` |

## Vendor facts the adapter relies on

| Fact | Source |
|---|---|
| A hook is an executable file named exactly after its event in a hooks folder (extension, Unix: extensionless, regular file, `X_OK`, launched through a shell — needs a shebang) | [ext-factory] |
| CLI: hook file → event by base name; allowed extensions `""`, `.sh .bash .zsh .js .mjs .cjs .ts .mts .cts .py .ps1`; a shebang picks the interpreter | [sdk-config], [sdk-hooks] |
| Global hooks: extension `<Documents>/Cline/Hooks` (macOS `~/Documents`; Linux `xdg-user-dir DOCUMENTS` when that tool exists — bare `$HOME` when unconfigured — else `~/Documents`; Windows MyDocuments); CLI `~/Documents/Cline/Hooks` **and** `${CLINE_DIR:-~/.cline}/hooks` | [ext-disk], [sdk-config], [docs-cli] |
| Workspace hooks: extension `.clinerules/hooks`; CLI `.clinerules/hooks` and `.cline/hooks` | [ext-factory], [sdk-config], [docs-cli] |
| Answer: JSON `{cancel: boolean, contextModification?: string, errorMessage?: string}`, validated by hand; a wrong type is invalid | [ext-process], [sdk-hooks] |
| `cancel: true` stops the whole run/task — no per-call deny, no approval prompt | [ext-adapter], [sdk-hooks] |
| Fail open: timeout (extension 30 s, CLI 120 s), crash, non-zero exit without JSON, invalid JSON | [ext-process], [sdk-runner] |
| Extension: whole stdout parsed as JSON (scan from the end as a fallback), honoured whatever the exit code; CLI: last `HOOK_CONTROL\t` line, else the whole trimmed stdout; exit code ignored | [ext-process], [sdk-runner] |
| Several hooks for one event are merged: any cancel wins, contexts concatenate, the last `overrideInput` wins (CLI) | [sdk-hooks] |
| Extension wires TaskStart, UserPromptSubmit, PreToolUse, PostToolUse, TaskComplete, TaskCancel; CLI: `tool_call` / `tool_result` blocking, `agent_start` / `agent_resume` detached unless `blockingRunStartHooks`, `prompt_submit` and the end events detached | [ext-adapter], [sdk-hooks] |
| A hook may exit without reading stdin (the extension logs the EPIPE and carries on) | [ext-process] |
| Hooks on by default (`hooksEnabled ?? true`); the CLI installs no hooks under `--yolo` | [ext-utils], [docs-cli] |
| v4 tool names/inputs: `run_commands`, `editor {path, old_text?, new_text, insert_line?}`, `apply_patch {input}`, `read_files`, `search_codebase`, `fetch_web_content {requests}`, `skills {skill, args?}`, `ask_question`, `submit_and_exit` | [sdk-tools] |
| MCP tool name `${server}__${tool}`; if not `[A-Za-z0-9_-]{1,64}` it is sanitized, truncated and suffixed `_<first 8 hex of sha1>`; the input is the arguments object | [sdk-mcp] |
| Hooks first shipped in Cline v3.36, documented for macOS and Linux | [blog-3.36] |
| VS Code-family extension id `saoudrizwan.claude-dev` (its `globalStorage` folder marks an install) | <https://marketplace.visualstudio.com/items?itemName=saoudrizwan.claude-dev> |
