# Google Antigravity hook payloads — synthetic-from-docs — replace with captured payloads

Every `.json` file here is **synthetic**. Each was written by hand from the documented payload shapes below.
None was captured from a real Antigravity run. Replace them with real payloads when you can:

1. Wire the capture group from `agent-antigravity.mjs` → `docs.capture` into `~/.gemini/config/hooks.json`.
2. Use Antigravity (App or `agy`).
3. Run `cagis captures`.
4. Copy the captured payloads here, keeping the file names.

The tests in `agent-antigravity.test.mjs` load these files by name.

Sources (fetched Dec 2026):

- **[H]** https://antigravity.google/docs/hooks — the Hooks reference: the hooks.json schema, events, payloads, responses, matchers and failure behaviour.
- **[C]** https://antigravity.google/docs/changelog.md — the agy CLI and App changelog: version floors, fixed fail-open bugs and renamed tools.
- **[M]** https://antigravity.google/docs/mcp — MCP servers: lazy `call_mcp_tool` versus eager per-tool names.
- **[R]** The CAGIS research notes for this adapter (`antigravity.verify.json` / `antigravity.digest.txt` in the adapter research set). Each claim there was checked against [H] / [C].
- **[E]** https://github.com/entireio/cli/pull/1287 — a third-party Antigravity integration built from captured `agy` payloads (PreInvocation `invocationNum` / `initialNumSteps`, resumed conversations).
- **[G]** https://pkg.go.dev/encoding/json — Go's JSON decoding: `Unmarshal` matches object keys to fields "preferring an exact match but also accepting a case-insensitive match". Which of two duplicate keys wins is not documented.

## Common fields (every event) — [H] "Common input fields"

| Field | Fixture value | Source |
|---|---|---|
| `conversationId` | `7b0c2f6e-…` (a UUID) | [H] |
| `rootConversationId` | the parent conversation for a subagent; equals `conversationId` at the top level | [H], [C] (added with subagents) |
| `workspacePaths` | `["/Users/dev/project"]` | [H] |
| `cwd` | `/Users/dev/project` (empty string when there is no workspace) | [H] |
| `transcriptPath` | `<app_data_dir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl` | [H] |
| `artifactDirectoryPath` | `<app_data_dir>/brain/<conversationId>` | [H] |
| `modelName` | `gemini-3-pro` (any model id) | [H] |
| `lastUserInput` | the user's latest message | [H] |
| `hookEventName` | `PreToolUse` / `PostToolUse` / `PreInvocation` / `SessionStart` / `Stop` | [H] |

`<app_data_dir>` is `~/.gemini/antigravity` (App), `~/.gemini/antigravity-cli` (CLI) or `~/.gemini/antigravity-ide` (IDE) [H], [R].

## Per-event fields

| Fixture | Fields used | Source |
|---|---|---|
| `pre-tool-use-*.json` | `stepIdx`, `toolCall {id, name, args}` | [H] PreToolUse |
| `pre-tool-use-run-command.json` | `run_command` args `CommandLine`, `WaitMsBeforeAsync`, `IsDaemon`, `BypassSandbox`, `NotificationTimeoutSeconds`, `toolSummary` | [H] tool reference |
| `pre-tool-use-write-file.json` | `write_file` args `Path`, `Content`, `Overwrite`, `Append` | [H] tool reference |
| `pre-tool-use-edit-file.json` | `edit_file` args `Path`, `Target`, `Replacement` | [H] tool reference |
| `pre-tool-use-edit-file-multi.json` | `edit_file` with an `Edits` list (atomic multi-edit) | [C] CLI 1.5.22 adds atomic multi-edit — **argument shape guessed**, see below |
| `pre-tool-use-read-file.json` | `read_file` args `Path`, `StartLine`, `EndLine` | [H] tool reference |
| `pre-tool-use-read-url-content.json` | `read_url_content` args `Url` | [R] — **not in the [H] hook tool list**, see below |
| `pre-tool-use-call-mcp-tool.json` | `call_mcp_tool` args `ServerName`, `ToolName`, `Arguments` (object) | [H], [M] lazy MCP |
| `pre-tool-use-call-mcp-tool-string-args.json` | the same, with `Arguments` as a JSON string | edge case (defensive; [H] does not fix the type) |
| `pre-tool-use-mcp-eager.json` | eager tool name `mcp_<server>_<tool>` (`mcp_sqlite_query`) | [M] eager MCP |
| `pre-tool-use-mcp-eager-ambiguous.json` | `mcp_github_create_issue`: the server/tool split is ambiguous | [M] + [R] |
| `pre-tool-use-legacy-write-to-file.json` | retired name `write_to_file` with `TargetFile`, `CodeContent`, `EmptyFile` | [C] (renamed to `write_file`) — **legacy arg keys unverified** |
| `pre-tool-use-search-web.json` | `search_web` args `query`, `domain` → WebSearch `{query, domain}` (the query under any key spelling becomes `query`; other args kept) | [H] tool list — arg keys illustrative |
| `pre-tool-use-run-command-daemon-unsandboxed.json` | `run_command` with `IsDaemon: true`, `BypassSandbox: true` (a background shell outside the sandbox) | [H] tool reference — `BypassSandbox` is listed as optional; its effect is not described |
| `pre-tool-use-manage-task-send-input.json` | `manage_task` args `Action: "send_input"`, `TaskId`, `Input` (typing into a background task) | [H] tool reference: `Action` ('list', 'kill', 'status', 'send_input'), `TaskId`, `Input` |
| `pre-tool-use-invoke-subagent.json` | `invoke_subagent` args `Subagents[]` of `{Prompt, Role, TypeName, Workspace}` | [H] tool reference |
| `pre-tool-use-schedule.json` | `schedule` args `CronExpression`, `MaxIterations`, `Prompt` | [H] tool reference: `DurationSeconds`, `CronExpression`, `MaxIterations`, `TimerCondition`, `Prompt`, `IsDaemon`, `ExactTiming` |
| `pre-tool-use-unicode.json` | `run_command` with non-ASCII text and paths | edge case |
| `pre-tool-use-subagent.json` | a subagent call: `conversationId` ≠ `rootConversationId` | [H], [C] |
| `pre-tool-use-missing-fields.json` | only `hookEventName` | edge case |
| `pre-tool-use-odd-types.json` | wrong types everywhere (`toolCall.name` a number, `args` a non-JSON string, …) | edge case |
| `post-tool-use-run-command.json` | `toolCall`, `stepIdx`, `result` (text), `error` (empty on success) | [H] PostToolUse; `result` since CLI 1.5.22 / App 2.38 [C] |
| `post-tool-use-error.json` | `result` empty, `error` set | [H] PostToolUse |
| `pre-invocation-first.json` | `invocationNum: 0`, `initialNumSteps` | [H] PreInvocation |
| `pre-invocation-later.json` | `invocationNum: 3` (a later model call in the same turn) | [H] PreInvocation |
| `pre-invocation-resumed.json` | `invocationNum: 7` with a NEW `lastUserInput` (a resumed conversation's first call) | [E] — resumes (`agy --conversation`) are handled there by a TurnStart at `invocationNum > 0` |
| `session-start.json` | common fields only | [H] SessionStart |
| `stop.json` | `executionNum`, `terminationReason`, `error`, `fullyIdle`, `continuationActive` | [H] Stop ([C] spells the last one `continuation_active`) |

## Responses the adapter emits — [H] "Hook output"

- **PreToolUse.** Exit 0 and one JSON object: `{"decision":"allow"}`, `{"decision":"deny","reason":"…"}` or `{"decision":"force_ask","reason":"…"}`.
  - The wired gate ends in a fallback that prints the deny if the gate cannot run. Hook commands run under `sh` on macOS/Linux and `cmd.exe` on Windows [H]. Under `sh` the fallback is `|| printf '%s\n' '<deny JSON>'`. cmd.exe does not treat single quotes as quoting, so a single-quoted payload prints as invalid JSON and fails open; on Windows the fallback is `|| echo <deny JSON>` with the JSON unquoted [R] (research correction on failure semantics). The deny JSON contains no `'` and none of cmd.exe's `% ! ^ & | < > ( )` (tested).
  - A non-zero exit (2 included), a timeout, invalid JSON or an unknown decision is an execution failure. For user hooks it **fails open** [H].
  - An omitted decision means allow from CLI 1.5.30 / App 2.41.1, and deny before that [C]. That is why allow is always explicit.
- **PostToolUse.** `{}` leaves the output unchanged. `{"overwriteResult":"…"}` replaces it [H].
- **PreInvocation.** `{"injectSteps":[{"errorMessage":{"userMessage":"…"}}],"terminationBehavior":"terminate"}` stops the turn [H].
  - Before CLI 1.5.29, a terminate response with string-map `metadata` panicked and failed open [C]. The adapter sends no metadata.
  - PreInvocation runs before every model call. CAGIS sends its session beacon (gate-coverage attestation) only for a PreInvocation that carries `lastUserInput`; one without it is not a prompt and gets only the `{}` answer.
- **hooks.json.** Top-level keys are group names. PreToolUse/PostToolUse take `{matcher, hooks[]}` wrappers; the other events take flat handler lists. A handler has `type: "command"`, `command` and `timeout` (seconds, default 30). `enabled: false` turns off a group. Matchers are regexes on the tool name, and `""` / `"*"` match everything [H].
  - The App (2.6.0+) rejects never-runnable configs, and `agy acp` rejects the whole file [C].
  - A UTF-8 BOM made the file ignored before CLI 1.5.8 / App 2.33.0 [C].

## Not verified (assumptions the adapter handles defensively)

- **Atomic multi-edit argument shape.** [C] says `edit_file` gained atomic multi-edits in CLI 1.5.22, but the argument shape is not documented. The adapter accepts `Edits` / `edits` / `ReplacementChunks` / `Chunks` / `Replacements` lists of `{Target|TargetContent, Replacement|ReplacementContent}`. Anything else is flagged (`parseProblem`, never auto-allowed) and its raw JSON is scanned.
- **`read_url_content` argument key.** It is assumed to be `Url`; `url` / `URL` are also accepted. The tool, like the browser tools, is not in the documented hook tool list, so it may not fire PreToolUse at all.
- **Legacy argument keys** for the retired `write_to_file` / `replace_file_content` / `view_file` (`TargetFile`, `CodeContent`, `TargetContent`, `ReplacementContent`, `AbsolutePath`). These are taken from memory of older builds, not from current docs.
- **`invocationNum` per turn.** [H] only says it is "the 0-indexed sequence number of the current model invocation", and [E] handles resumed conversations (`agy --conversation`) whose first call is above 0. So the adapter does NOT use it to pick out the first call of a turn: it scans `lastUserInput` on every PreInvocation. A blocked prompt stops the turn at its first call; a non-blocking finding is reported once per model call (deduplicating needs per-session state, which a pure `parse` cannot keep).
- **Case-insensitive argument keys.** Antigravity's backend is assumed to decode tool arguments with Go's `encoding/json` (its changelog reports Go panics), which accepts any letter case for a key [G]. So the adapter matches argument keys case-insensitively, and flags two spellings of one argument with different values: which one the tool uses is not documented.
- **Paths with `~` or environment variables.** [H] does not say whether a tool expands `~`, `$VAR` or `%VAR%` in `Path`. The adapter keeps such a path as sent and flags it, instead of joining it onto `cwd`.
- **`manage_task send_input`.** [H] lists the action but not what the task is. The adapter assumes the worst case — a shell started with `run_command IsDaemon` — and gates the `Input` as a Bash command.
- **`BypassSandbox`.** [H] lists the argument without describing it. The adapter reads it as "run outside the sandbox" and never auto-allows such a call.
- **Windows fallback.** The cmd.exe `|| echo <deny JSON>` fallback follows [R] but has not been run under a real Antigravity on Windows. `detect` reports it as not live-tested.
- **Same-named groups across files.** How a workspace `.agents/hooks.json` group with the same name as the global `cagis-governance` group is merged is not documented ([R], precedence_and_merge). It may shadow the global group once the workspace is trusted.
- **Eager MCP naming.** It is assumed to be `mcp_<server>_<tool>` with single underscores, as in the [M] examples. A server or tool name containing `_` makes the split ambiguous, and the adapter flags it.
- **Matcher anchoring.** It is not documented whether a matcher must match the whole tool name. CAGIS wires `*` and treats a partial match as not covering a tool in `detect` (the stricter reading).
- **Empty stdout.** It is not documented how an empty stdout from a hook is treated; it is not JSON, which the docs count as an execution failure. So CAGIS never sends one: every best-effort hook (usage, inventory, a prompt/output hook with nothing to do, an unreadable payload, DLP and gate both off) answers `{}`, the adapter's `render(hook, {})`. CAGIS assumes `{}` is read as "nothing to say" on every event, as it is for PreInvocation and PostToolUse.
