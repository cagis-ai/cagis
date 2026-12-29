# GitHub Copilot hook payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs — replace with captured payloads.** These payloads were NOT captured from a
running Copilot CLI. They were written by hand from GitHub's hooks documentation and the copilot-cli issue
tracker (links below). Field names, required fields and value types follow those sources; paths, ids and content
are made up. Capture real ones with the snippet in `agent-copilot.mjs` `docs.capture`
(`cagis hook capture --agent copilot --event preToolUse`, then `cagis captures`), and replace each file with a
captured payload under the same name.

## Sources

- **[REF]** Hooks reference — https://docs.github.com/en/copilot/reference/hooks-reference
- **[HOWTO]** Using hooks with Copilot CLI — https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-hooks
- **[CFG]** Hooks configuration — https://docs.github.com/en/copilot/reference/hooks-configuration
- **[TUT]** Copilot CLI hooks tutorial — https://docs.github.com/en/copilot/tutorials/copilot-cli-hooks
- **[CLOUD]** Hooks for the cloud agent — https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-cloud-agent/use-hooks
- **[CLI]** CLI command reference (MCP tool naming) — https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference
- **[CHANGELOG]** https://github.com/github/copilot-cli/blob/main/changelog.md (read through 1.0.129)
- **[#5655]** https://github.com/github/copilot-cli/issues/5655 — MCP names `server-tool` (preToolUse) vs `server/tool` (permissionRequest); `toolArgs` arrives as an object on 1.0.119; `toolCallId`
- **[#5615]** https://github.com/github/copilot-cli/issues/5615 — hook timeouts and bad output fail open
- **[#5756]** https://github.com/github/copilot-cli/issues/5756 — a repository's `disableAllHooks` switches off user hooks
- **[#5614]** https://github.com/github/copilot-cli/issues/5614 — an explicit `allow` overrides the user's own deny rules
- **[#3874]** https://github.com/github/copilot-cli/issues/3874 — a preToolUse deny was not enforced before 1.0.86

## Files

Common camelCase fields on every event: `sessionId` (string), `timestamp` (number, epoch ms), `cwd` (string) —
[REF] (each camelCase event's input lists them; camelCase payloads carry no `hookEventName`).

| File | Event | Fields → source | What it pins |
|---|---|---|---|
| `pre-tool-use-bash.json` | preToolUse | `toolName` [REF]; `toolArgs` object [#5655]; `command` [HOWTO]; `description` [REF] example; `toolCallId` [#5655] | bash → `Bash {command, description}` |
| `pre-tool-use-bash-string-args.json` | preToolUse | `toolArgs` as a JSON-encoded string [TUT], [CLOUD] | string toolArgs are parsed |
| `pre-tool-use-powershell.json` | preToolUse | `powershell` built-in tool name [REF] tool table | powershell → `Bash` |
| `pre-tool-use-create.json` | preToolUse | `create` [REF] tool table; **`path`, `file_text` assumed** (not documented) | create → `Write {file_path, content}` |
| `pre-tool-use-edit.json` | preToolUse | `edit` [REF]; `path` from the SDK example in [CFG]; **`old_str`, `new_str` assumed** | edit → `Edit` |
| `pre-tool-use-str-replace-editor.json` | preToolUse | `str_replace_editor` tool name (CLI tool list, research); **argument names assumed** (Anthropic editor-tool convention) | `command: str_replace` → `Edit` |
| `pre-tool-use-apply-patch.json` | preToolUse | `apply_patch` tool name (research); **`{input: <patch>}` assumed**; patch grammar = the freeform `*** Begin Patch` grammar (Copilot's parser is unpublished, so the adapter reads a superset: a header on any line, `*** Move to:` adds a path) | → `MultiEdit`, every path resolved against `cwd`; an unreadable patch is denied |
| `pre-tool-use-view.json` | preToolUse | `view` [REF]; `path` assumed | view → `Read` (not gated by the wired matcher) |
| `pre-tool-use-web-fetch.json` | preToolUse | `web_fetch` [REF]; `url` assumed, `max_length` illustrative | → `WebFetch {url}` |
| `pre-tool-use-task.json` | preToolUse | `task` [REF]; **`description`, `prompt`, `agent_type` assumed** | → `Task` |
| `pre-tool-use-mcp.json` | preToolUse | `serverName-toolName` naming [CLI], [#5655] | one "-" → `mcp__filesystem__write_file` |
| `pre-tool-use-mcp-github.json` | preToolUse | built-in GitHub MCP server `github-mcp-server-<tool>` [CLI] | → `mcp__github-mcp-server__get_file_contents` |
| `pre-tool-use-mcp-slash.json` | preToolUse | `server/tool` form [#5655] (permissionRequest naming, accepted defensively) | one "/" → `mcp__<server>__<tool>` |
| `pre-tool-use-mcp-ambiguous.json` | preToolUse | a server and tool that both contain "-" [CLI] (invalid characters become "-") | raw name + `problem` (never auto-allowed) |
| `pre-tool-use-unicode.json` | preToolUse | edge case | non-ASCII command and cwd survive |
| `pre-tool-use-garbage-args.json` | preToolUse | edge case: truncated JSON string in `toolArgs` | denied whatever the policy decides (toolArgs unreadable) |
| `pre-tool-use-missing-fields.json` | preToolUse | edge case: no `sessionId`, `cwd`, `timestamp`, `toolArgs` | stable anon session id; `problem` |
| `pre-tool-use-odd-types.json` | preToolUse | edge case: wrong types everywhere | never throws; denied whatever the policy decides |
| `pre-tool-use-pascal.json` | PreToolUse (VS Code-compatible) | `hook_event_name`, `session_id`, ISO `timestamp`, `tool_name` (Claude names), `tool_input` [REF], [CFG] | snake_case read too; sniffed as Copilot (ISO `timestamp` and ONLY the keys Copilot documents for PascalCase events — no `transcript_path` / `permission_mode` / `tool_use_id` / any other agent's key) |
| `post-tool-use-bash.json` | postToolUse | `toolResult {resultType: "success", textResultForLlm}` [REF] | the response text DLP scans |
| `post-tool-use-mcp.json` | postToolUse | MCP name + string `toolArgs` | canonical MCP name on the output hook |
| `post-tool-use-str-replace-editor.json` | postToolUse | `str_replace_editor` `command: view` result (research); argument names assumed | in the output matcher; the file text DLP scans |
| `post-tool-use-pascal.json` | PostToolUse (VS Code-compatible) | `tool_result {result_type, text_result_for_llm}`, ISO `timestamp` [REF] | sniffed as Copilot; snake_case result read |
| `user-prompt-transformed.json` | userPromptTransformed | `prompt`, `transformedPrompt` (string) [REF] | DLP scans `transformedPrompt` |
| `user-prompt-submitted.json` | userPromptSubmitted | `prompt` [REF] | parsed; NOT wired (its command-hook output is dropped) |
| `session-start.json` | sessionStart | `source` (`startup`/`resume`/`new`) [REF] | inventory |
| `session-end.json` | sessionEnd | `reason` (`complete`/`error`/`abort`/`timeout`/`user_exit`) [REF] | vault / trail wipe |

## Vendor facts the adapter relies on

| Fact | Source |
|---|---|
| User hooks: `~/.copilot/hooks/*.json` (`%USERPROFILE%\.copilot\hooks`), or `$COPILOT_HOME/hooks/` | [REF], [HOWTO] |
| File format `{"version": 1, "hooks": {"<event>": [{"type": "command", "bash", "powershell", "timeoutSec", "matcher"}]}}`; `command` is a fallback for both shells; `exec` + `args` shell-free form | [REF] |
| Invalid JSON, a bad `version` or a non-array event list rejects the whole file; a malformed item is dropped, its siblings load | [REF] |
| What an unknown event name does is not documented; `userPromptTransformed` has no version note in [REF] and no [CHANGELOG] entry through 1.0.129 → the gate is wired alone in `hooks/cagis-gate.json`, the best-effort hooks in `hooks/cagis.json` | [REF], [CHANGELOG] (read 2026-12-21) |
| A hook entry may carry `env` ("Environment variables to set"); the first version that honours it is not documented, so CAGIS does not write it | [REF] |
| Inline `hooks` in `~/.copilot/settings.json`: one bad item rejects the whole field; `~/.copilot/config.json` is no longer read for hooks | [REF] |
| `matcher` is compiled as `^(?:PATTERN)$` against `toolName`; an invalid regex skips the entry | [REF] |
| `timeoutSec` default 30; a timeout is fail-open for every event, preToolUse and policy hooks included | [REF], [#5615] |
| preToolUse output: one JSON object; `permissionDecision` `allow`/`deny`/`ask` + `permissionDecisionReason` (required with deny); exit 2 denies whatever stdout says; other non-zero exits / crashes deny; exit 0 with empty or malformed output = no decision | [REF], [TUT], [#5615] |
| An explicit `allow` overrides the user's own `--deny-tool` rules → CAGIS renders allow as `{}` | [#5614] |
| `ask` is interactive only (deny under autopilot / the cloud agent); `modifiedArgs` is ignored with `ask` | [REF], [CHANGELOG] 1.0.97 |
| preToolUse `modifiedArgs` replaces the tool's arguments (honoured since 1.0.24) — CAGIS does not use it: allow renders `{}`, and it would need Copilot's undocumented native argument names | research ([CHANGELOG]) |
| A preToolUse deny is enforced from 1.0.86 → `docs.minVersion` | [#3874], [CHANGELOG] |
| postToolUse fires on success only; `modifiedResult {resultType, textResultForLlm}` replaces what the model sees; `additionalContext` ≤ 10 KB | [REF] |
| userPromptTransformed: `modifiedTransformedPrompt` (string, not empty) replaces the model-facing and persisted prompt; userPromptSubmitted command-hook output is dropped | [REF] |
| sessionEnd: on quit all sessionEnd hooks share 1.5 s; in `-p` mode it fires after every turn | [HOWTO], [REF] |
| `disableAllHooks: true` in a hooks file skips that file; in a repository `.github/copilot/settings.json` it skips every non-policy hook, user hooks included | [REF], [#5756] |
| Policy hooks: `/etc/github-copilot/policy.d/*.json` (Linux/macOS, root-owned, not group/world-writable), `C:\ProgramData\GitHub\Copilot\policy.d\*.json` (Windows); unaffected by `disableAllHooks` | [REF] |
| Managed settings: `/Library/Application Support/GitHubCopilot/managed-settings.json` (macOS), `/etc/github-copilot/managed-settings.json` (Linux), `%ProgramFiles%\GitHubCopilot\managed-settings.json` (Windows); `allowManagedHooksOnly`, `strictPluginOnlyCustomization` | [REF] (research) |
| MDM-managed settings: macOS preference domain `com.github.copilot` (values are strings; forced prefs under `/Library/Managed Preferences/[<user>/]com.github.copilot.plist`), Windows `HKLM\SOFTWARE\Policies\GitHubCopilot`; server-managed settings: `copilot/managed-settings.json` in the enterprise's `.github-private` repo; precedence MDM > server > file > user. detect reads the macOS plist (XML; a binary plist with a hook key is unverified), not the registry or the server | research (managed settings docs) |
| PascalCase (VS Code-compatible) events: Claude field names (`hook_event_name`, `session_id`, `tool_name`, `tool_input`, `tool_result`) with an ISO `timestamp`; their matchers use Claude semantics against Claude tool names (`Bash`, `Write`, `Edit`; `*` / empty = every tool). The deprecated VS Code "Local" harness payload also carries `transcript_path` (not sniffed) | [REF], [CFG] |
| Built-in tool names: `ask_user`, `bash`, `create`, `edit`, `glob`, `grep`, `powershell`, `run_program`, `task`, `view`, `web_fetch` | [REF] tool table |
| More tool names seen in the CLI: `str_replace_editor`, `apply_patch`, `rg`, `web_search`, `update_todo`, `skill`, `read_bash` / `write_bash` / `list_bash` / `stop_bash` (+ PowerShell), `list_agents` / `read_agent` / `write_agent` | research (CLI tool list, [CHANGELOG]) |
| MCP tool names: `serverName-toolName` in preToolUse (invalid characters → "-", ≤ 64 chars, numeric suffix on collision); `server/tool` in permissionRequest; built-in GitHub server `github-mcp-server-<tool>` | [CLI], [#5655] |
| The cloud agent reads only the repository's `.github/hooks` from the default branch | [CLOUD] |

## Not verified

- **`toolArgs` field names for `create`, `edit`, `str_replace_editor`, `apply_patch`, `task`, `write_bash`.**
  GitHub documents only bash `{command}` (and an SDK example reading `.path` for edit). The adapter reads several
  spellings (`path`/`file_path`/`filePath`, `file_text`/`content`, `old_str`/`old_string`, …), and a file call
  without a recognisable path carries a `problem` (never auto-allowed). Replace these fixtures with captures.
- **Whether a hooks file without `version` is accepted.** `cagis install` always writes `"version": 1`.
- **Whether `~/.copilot/hooks` is read by the VS Code Copilot agent / the Copilot app.** CAGIS targets the CLI.
- **The `postToolUseFailure` payload** (`error` field shape) — parsed defensively (`isError`), not wired.
