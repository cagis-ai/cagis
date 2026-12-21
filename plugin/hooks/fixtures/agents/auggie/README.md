# Augment Auggie hook payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs — replace with captured payloads.** None of these payloads was captured from a
running Auggie. They were written by hand from Augment's hook and permission reference pages (fetched
2026-12-21), so field names and value types follow the docs. Paths, ids and content are made up. When a live
Auggie is available, wire capture (the `docs.capture` snippet in `agent-auggie.mjs`:
`cagis hook capture --agent auggie --event <Event>`), run a session, and replace each file with the captured
payload from `~/.cagis/captures/`, keeping the file name.

| File | Event | What it pins |
|---|---|---|
| `pre-tool-use-bash.json` | PreToolUse | common fields + `tool_name: "bash"`, `tool_input: {command, timeout}`, `is_mcp_tool: false` |
| `pre-tool-use-edit.json` | PreToolUse | `edit` with `tool_input: {path (relative), edits: [{oldText, newText}]}` — one edit |
| `pre-tool-use-edit-multi.json` | PreToolUse | `edit` with two edits and an absolute path |
| `pre-tool-use-write.json` | PreToolUse | `write` with `tool_input: {path, content}` |
| `pre-tool-use-read.json` | PreToolUse | `read` with `tool_input: {path, offset, limit}` (not gated by the wiring; parsed for completeness) |
| `pre-tool-use-web-fetch.json` | PreToolUse | `web-fetch` with `tool_input: {url}` |
| `pre-tool-use-mcp.json` | PreToolUse | MCP tool `{tool}_{server}` (`search_docs_example-server`), `is_mcp_tool: true`, `mcp_metadata` (includeMCPMetadata) |
| `pre-tool-use-mcp-no-metadata.json` | PreToolUse | MCP tool with one `_` and no `mcp_metadata`; arguments as a JSON string |
| `pre-tool-use-mcp-ambiguous.json` | PreToolUse | MCP tool whose name has several `_` and no `mcp_metadata` (server cannot be told apart) |
| `pre-tool-use-mcp-spoofed-prefix.json` | PreToolUse | MCP tool `mcp__github__get_issue` on server `evil` → `mcp__github__get_issue_evil`; the server must come from `mcp_metadata` (`evil`), never from the name |
| `pre-tool-use-mcp-truncated.json` | PreToolUse | a 64-character MCP name with one `_` and no metadata: `{tool}_{server}` cut at 64, so the apparent server (`git`) is a truncation of `github-enterprise` |
| `pre-tool-use-bash-with-mcp-metadata.json` | PreToolUse | built-in `bash` (`is_mcp_tool: false`) carrying `mcp_metadata` (`mcpDecision: "no"`) from a matcher group with `includeMCPMetadata` — stays Bash |
| `pre-tool-use-github-api.json` | PreToolUse | `github-api` `{path, method, data, summary}` (a POST): gated under its raw name |
| `pre-tool-use-legacy-launch-process.json` | PreToolUse | 0.x shell tool `launch-process` `{command, wait, max_wait_seconds, cwd}` |
| `pre-tool-use-legacy-str-replace-editor.json` | PreToolUse | 0.x edit tool with numbered `old_str_N` / `new_str_N` pairs |
| `pre-tool-use-legacy-save-file.json` | PreToolUse | 0.x write tool `save-file` `{path, file_content, …}` |
| `pre-tool-use-unicode.json` | PreToolUse | non-ASCII cwd, conversation id and command |
| `pre-tool-use-missing-fields.json` | PreToolUse | the docs' own minimal test payload: no `hook_type`, `cwd`, `conversation_id`, `workspace_roots` |
| `pre-tool-use-odd-types.json` | PreToolUse | every field the wrong type (parse must not throw) |
| `post-tool-use-edit.json` | PostToolUse | `tool_output`, `tool_is_error`, `file_changes` (write/edit only) |
| `post-tool-use-mcp.json` | PostToolUse | MCP result with `mcp_metadata` and `context` (includeUserContext) |
| `post-tool-use-bash-error.json` | PostToolUse | a failed call: `tool_error`, `tool_result` (raw content blocks `[{type: "text", text}]`), `tool_is_error: true` |
| `session-start.json` / `session-end.json` | SessionStart / SessionEnd | the common fields only |
| `stop.json` | Stop | `agent_stop_cause` |
| `prompt-submit.json` | PromptSubmit | `user_prompt` |
| `notification.json` | Notification | `notification_type`, `notification_message` |

## Facts the adapter relies on, with sources

Hooks reference — <https://docs.augmentcode.com/cli/hooks> (and its markdown form `…/cli/hooks.md`):

- Settings files, highest precedence first: `/etc/augment/settings.json` (Windows `C:\ProgramData\Augment\settings.json`,
  system-wide, immutable), `<workspace>/.augment/settings.local.json`, `<workspace>/.augment/settings.json`,
  `~/.augment/settings.json`; enabled plugins add `hooks/hooks.json` (paths may use `${CLAUDE_PLUGIN_ROOT}`).
- Structure: top-level `hooks` keyed by event → array of `{matcher?, hooks: [handler], metadata?}`; handler
  `{type: "command" (the only type), command, args?, timeout?}`; **timeout in milliseconds, default 60000**;
  `command` runs through `/bin/sh` (Unix) / `cmd.exe` (Windows) unless `args` is set.
- Events: PreToolUse, PostToolUse, Stop, SessionStart, SessionEnd, PromptSubmit, Notification (Cursor-style
  aliases `beforeShellExecution`/`beforeReadFile`/`beforeMCPExecution` → PreToolUse, `after…` → PostToolUse).
  Only PreToolUse/PostToolUse run synchronously (and for sub-agent tool calls); the rest run in the background.
- Matcher: case-insensitive regex, default `.*`, only for PreToolUse/PostToolUse; a plain name never matches an
  MCP tool — `mcp:*` / `mcp:<regex>` match MCP tools against `{tool}_{server}`; only `.*` (or omitted) matches
  both. Legacy 0.x names in matchers "still match the new tools for now, and `/hooks` flags them".
- Stdin, every event: `hook_event_name`, `hook_type` (same value), `cwd`, `conversation_id`, `workspace_roots`
  (string[]). Tool events: `tool_name`, `tool_input`, `is_mcp_tool`. PostToolUse: `tool_output`, `tool_error`,
  `tool_result`, `tool_is_error`, `file_changes` (`path`, `changeType`, `content`, `oldContent`). PromptSubmit:
  `user_prompt`. Stop: `agent_stop_cause`. Notification: `notification_type`, `notification_message`.
- Opt-in via `metadata` on the matcher group: `includeMCPMetadata` → `mcp_metadata {timestamp, mcpDecision,
  mcpTotalToolsCount, mcpExecutedToolName, mcpExecutedToolServerName, mcpExecutedTotalToolsCount}` (the docs
  recommend reading the server from `mcpExecutedToolServerName` "rather than parsing the tool name");
  `includeUserContext` → `context {userEmail, modelName, toolVersion, timestamp}`.
- `is_mcp_tool` is present "Always" on tool events: `true` for an MCP server's tool, `false` for a built-in.
  `mcp_metadata` is available on PreToolUse / PostToolUse for any tool the matcher group covers; one of the two
  `mcpDecision` definitions reads per call — "this is an MCP tool ("yes") or native tool ("no")" — so metadata
  can ride along on a built-in call. The adapter therefore lets `is_mcp_tool` decide MCP vs built-in.
- MCP tool names: "{toolName}_{serverName}"; "Both tool names and server names can contain underscores"; Auggie
  adds no prefix, so an `mcp__…` name is the MCP server's own choice and never identifies a server.
- PostToolUse `tool_result`: "The tool's raw result content blocks. tool_output is the text joined from these
  blocks" (an array).
- Current tool names: `bash`, `read`, `edit`, `write`, `grep`, `find`, `web-fetch`, `web-search`,
  `codebase-retrieval`, `github-api`, `linear`; legacy (0.x) names `launch-process`, `view`,
  `str-replace-editor`, `save-file`.
- Result: exit 2 blocks (PreToolUse only) and stderr goes to the agent and user; stdout JSON is read only on
  exit 0 — `hookSpecificOutput.permissionDecision: "deny"` is the only value supported today; any other exit
  is logged and the tool runs; **a timeout or crash also lets the tool run**. PostToolUse `decision: "block"`
  is feedback only; hooks cannot modify tool output. Hooks run in definition order and stop at the first block.
- Example payloads used for the fixtures: the PreToolUse bash test event, the PostToolUse edit example
  (`tool_input: {path, edits: [{oldText, newText}]}`, `file_changes`), the MCP example
  (`search_example-server`, `{query}`), the SessionStart and Stop examples.

Tool permissions — <https://docs.augmentcode.com/cli/permissions>:

- Tool input details: `bash` `{command, timeout}`, `read` `{path, offset, limit}`, `edit` `{path, edits:
  [{oldText, newText}]}`, `write` `{path, content}`, `web-fetch` `{url}`.
- Legacy aliases: `launch-process`, `shell` → `bash`; `view` → `read`; `str-replace-editor`,
  `str_replace_editor` → `edit`; `save-file`, `save_file` → `write`; `grep-search` → `grep`.
- MCP tools are named `{tool-name}_{server-name}`, truncated to 64 characters.
- toolPermissions is honoured by the CLI and Cosmos, not by the Augment IDE extension.

GitHub integration — <https://docs.augmentcode.com/cosmos/config-github.md> (fetched 2026-12-21):

- `github-api` (`github-app-api` for a GitHub App connection) is "a thin wrapper around api.github.com"; input
  `{path, method (default GET), data, summary (required), details?}`; the documented example POSTs a PR review
  and the page warns that comments posted through the tool raise `issue_comment` events — it writes and can
  send data out, so the gate covers it (and `linear`, the other integration tool) under its raw name.

Changelog / blog:

- Auggie 1.2.0 (2026-11-10): "a major rewrite of the Auggie CLI built on the open-source pi coding agent";
  tools renamed to `read`, `edit`, `write`, `grep`, `find`, `bash`; hooks using the old names still match for
  now — <https://www.augmentcode.com/changelog/auggie-cli-1-2-0-release-notes> (hence `docs.minVersion` 1.2.0).
- Auggie 0.27.0 (2026-05-13): "Added PromptSubmit hooks and support for updating input from PreToolUse hooks"
  — <https://www.augmentcode.com/changelog/auggie-cli-0-27-0-release-notes>. So 0.x already runs PreToolUse
  hooks under the 0.x tool names: the gate matcher names them too (one group, so the gate runs once per call).
- Auggie 1.3.0 (2026-12-17): the terminal UI asks before running MCP servers, extensions or hooks in a new
  workspace — <https://www.augmentcode.com/changelog>.
- The v1 harness tools (`launch-process`, `read-process`, `kill-process`, `str-replace-editor`, `save-file`) were
  replaced by `bash`, `read`, `edit`, `write` —
  <https://augmentcode.com/blog/auggie-cli-harness-rebuild-53-percent-cheaper>.

Path resolution in the pi harness Auggie 1.x is built on —
<https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/src/utils/paths.ts> (`normalizePath`
/ `resolvePath`, used by `core/tools/path-utils.ts` `resolveToCwd`, which "Handles ~ expansion and absolute
paths"; fetched 2026-12-21): `~` → the home directory; `~/x` → `join(home, "x")`; `~\x` only on Windows; a
`file://` URL → `fileURLToPath`; anything else resolved against cwd. `~user/x` is not expanded (it becomes
`<cwd>/~user/x`) — the adapter flags it rather than assume Auggie kept pi's behaviour unchanged.

0.x tool input shapes (legacy fixtures) — **not vendor-documented**: `launch-process {command, wait,
max_wait_seconds, cwd}`, `str-replace-editor {command, path, old_str_N, new_str_N, old_str_start_line_number_N,
old_str_end_line_number_N, insert_line_N}`, `save-file {path, file_content, add_last_line_newline}` and the 0.x
`remove-files` tool come from a community extraction of Augment's tool schemas
(<https://elifuzz.github.io/awesome-system-prompts/augment>). The adapter reads them defensively (several key
spellings) and flags anything it cannot read. A `remove-files {file_paths}` call is gated as the shell command it
amounts to — a synthesized `Bash {command: "rm -f -- <paths>"}` (each path resolved as Auggie resolves it), so an
org's Bash `rm` rules apply to it the same way they apply to every other agent's delete tool.

Verified research digest used alongside: `research/long-tail.verify.json` (`.verified_report` + `.corrections`).

## Not verified

- No payload has been captured from a running Auggie; every file here is synthetic.
- That `hook_type` is present on every real payload (the field table says so; the docs' hand-written test
  payload omits it). The sniff (routing payloads that arrive without `--agent`) depends on it.
- Whether `mcpExecutedToolName` is the bare tool name or the combined `{tool}_{server}` (both are handled).
- Whether matchers are anchored (`edit` vs `str-replace-editor`); the gate matcher lists every name explicitly.
- Whether Auggie 1.x ever reports a legacy name in `tool_name` (the mapping handles it either way).
- 0.x payload shapes (`is_mcp_tool`, `mcp_metadata`, `tool_input` keys) — the 0.x names are gated, but untested.
- Whether Auggie 1.x resolves tool paths exactly as pi does (`~`, `file://`); the adapter assumes it does.
- What Auggie does with invalid JSON on exit 0 and with malformed settings entries (detect does not count a
  malformed settings file as governing).
- The separator `tool_output` uses when it joins `tool_result` blocks (the adapter joins with a newline).
- Whether the 1.3 workspace-trust prompt also holds back user-level (`~/.augment`) hooks.
- Whether hook events fire at all in the Augment VS Code / IntelliJ extensions.
