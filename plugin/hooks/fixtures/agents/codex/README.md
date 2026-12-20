# Codex hook payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs.** These payloads were NOT captured from a running Codex. They were written
by hand from the hook input structs in the openai/codex source at tag `rust-v0.179.0`, so field names,
required fields and value types follow the source. Paths, ids and content are made up. Replace each file
with a captured payload (`cagis hook capture --agent codex`, once capture lands) when one is available,
and keep the file name.

| File | Event | What it pins |
|---|---|---|
| `pre-tool-use-bash.json` | PreToolUse | shell tools reach hooks as `tool_name: "Bash"`, `tool_input: { command }` (also for `exec_command`) |
| `pre-tool-use-apply-patch.json` | PreToolUse | `apply_patch` with `tool_input: { command: <patch text> }`: one Add, one Update with Move, one Delete |
| `pre-tool-use-mcp.json` | PreToolUse | MCP tool `mcp__<server>__<tool>` with the JSON arguments object, `tool_target_is_remote: true` |
| `pre-tool-use-mcp-string-args.json` | PreToolUse | MCP arguments that are not valid JSON arrive as a raw string |
| `user-prompt-submit.json` | UserPromptSubmit | `prompt`, no tool fields |
| `post-tool-use-bash.json` | PostToolUse | `tool_response` for a shell tool is the output text (a string) — read from source, not captured (see "Not verified") |
| `post-tool-use-mcp.json` | PostToolUse | `tool_response` for an MCP tool is the call result object |
| `session-start.json` | SessionStart | no `turn_id`; `transcript_path` may be `null`; `source` is `startup`/`resume`/`clear`/`compact`/`fork` |

## Sources (openai/codex, `rust-v0.179.0`)

- Input structs, all `deny_unknown_fields`: `codex-rs/hooks/src/schema.rs`
  - `PreToolUseCommandInput`: session_id, turn_id, agent_id?, agent_type?, transcript_path (string or null),
    workspace_roots?, cwd, hook_event_name, model, permission_mode, tool_name, tool_input, tool_use_id,
    parent_tool_use_id?, workspace_cwd?, tool_target_is_remote?, review_only? (sent only when true)
  - `PostToolUseCommandInput`: the same fields plus `tool_response` (no `review_only`)
  - `UserPromptSubmitCommandInput`: session_id, turn_id, agent_id?, agent_type?, transcript_path, cwd,
    hook_event_name, model, permission_mode, prompt
  - `SessionStartCommandInput`: session_id, transcript_path, cwd, hook_event_name, model, permission_mode, source
  - `permission_mode` is one of `default`, `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions`
- Tool names and inputs:
  - shell / `exec_command`: `codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs`
  - `apply_patch`: `codex-rs/core/src/tools/handlers/apply_patch.rs`
  - MCP: `codex-rs/core/src/tools/handlers/mcp.rs`
  - the `tool_response` values: `codex-rs/core/src/tools/context.rs`

## Not verified

- **The shape of a shell tool's `tool_response` (research open question).** At `rust-v0.179.0` the source
  returns the output TEXT as a JSON string (`codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs`,
  `post_tool_use_response`; `ExecCommandToolOutput` in `codex-rs/core/src/tools/context.rs`). No running Codex
  has been captured, so other versions or surfaces may differ. The output hook handles both a string and a
  structured `{stdout, stderr, exit_code}` value (`hook-agents.test.mjs`, "STRUCTURED Bash tool_response").
- The exact `tool_response` of an MCP call, beyond "the call result as JSON".
- Whether the IDE extension and the desktop app send the same payloads as the CLI.
