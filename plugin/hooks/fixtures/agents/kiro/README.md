# Kiro hook fixtures — synthetic-from-docs (replace with captured payloads)

Every file here is **synthetic-from-docs — replace with captured payloads**. Kiro publishes the stdin field
names of its hook events but not the input schema of its V3 built-in tools, so several `tool_input` shapes below
are educated guesses (marked "guess"). Capture real payloads from Kiro CLI V3 with the snippet in
`agent-kiro.mjs` → `docs.capture` (it writes `~/.cagis/captures/kiro-<event>-<n>.json`, redacted), then replace
these files and re-run `node --test plugin/hooks/agent-kiro.test.mjs`. Capture records stdin only: a prompt that
Kiro passes in env `USER_PROMPT` is not in the capture — note it by hand.

Docs read on 2026-12-21 (and the verified research of 2026-12-20,
`research/long-tail.verify.json`).

## Event payload fields

| Field | Fixtures | Source |
|---|---|---|
| `hook_event_name`, `cwd`, `session_id`, `tool_name`, `tool_input` (PreToolUse) | `pre-tool-use-*.json` | Hook types page, MCP PreToolUse example — https://kiro.dev/docs/hooks/types/ |
| `hook_event_name` = `"PreToolUse"` (V3, PascalCase) vs `"preToolUse"` (CLI 2.x) | `pre-tool-use-legacy-v2.json`, `pre-tool-use-fs-read-operations.json`, `pre-tool-use-mcp-display-name.json` | https://kiro.dev/docs/hooks/types/ ; trigger mapping https://kiro.dev/docs/cli/v3/hooks-migration/ |
| `tool_tags` (V2 harness only; V1 and V3 do not send it) | `pre-tool-use-legacy-v2.json`, `pre-tool-use-mcp-tool-tags.json` (tag values are a guess) | https://kiro.dev/docs/cli/v3/hooks-migration/ |
| MCP `tool_name` = sanitized internal id `mcp_<server>_<tool>` (e.g. `mcp_postgres_query`, `sql` argument) | `pre-tool-use-mcp*.json` | https://kiro.dev/docs/hooks/types/ |
| MCP `tool_name` = `@<server>/<tool>` (CLI 2.x / Amazon Q CLI display form) | `pre-tool-use-mcp-display-name.json` | https://kiro.dev/docs/hooks/types/ (display name), Amazon Q Developer CLI hooks docs (lineage of Kiro CLI 2.x) |
| MCP arguments sent as a JSON string | `pre-tool-use-mcp-string-args.json` | defensive (seen on other agents, not documented for Kiro) |
| `UserPromptSubmit` trigger; prompt in env `USER_PROMPT` for command actions | `user-prompt-submit-env.json` | https://kiro.dev/docs/hooks/types/ ; https://kiro.dev/docs/cli/v3/hooks-migration/ |
| `prompt` on stdin (CLI 2.x `userPromptSubmit` lineage) | `user-prompt-submit.json` | Amazon Q Developer CLI hooks docs (guess for V3) |
| `PostToolUse` with `tool_response` `{success, result}` | `post-tool-use*.json` | Amazon Q Developer CLI hooks docs (guess for V3; Kiro documents only the PostToolUse *output*) |
| `SessionStart` / `SessionEnd`: `hook_event_name`, `cwd`, `session_id`, no tool context | `session-start.json`, `session-end.json` | https://kiro.dev/docs/hooks/types/ |

## Tool names and inputs

| Tool | Fixture | Input shape | Source |
|---|---|---|---|
| `execute_bash` (`execute_pwsh` on Windows) `{command, summary}` | `pre-tool-use-execute-bash.json`, `-execute-pwsh.json`, `-unicode.json`, `-legacy-v2.json` | `command` + `summary` | names: https://kiro.dev/docs/tools/ ; shape: Amazon Q CLI `tool_index.json` (`execute_bash` requires `command`) — https://github.com/aws/amazon-q-developer-cli/blob/main/crates/chat-cli/src/cli/chat/tools/tool_index.json |
| `fs_write` 2.x `{command: create\|str_replace\|insert\|append, path, file_text, old_str, new_str, insert_line}` | `pre-tool-use-fs-write-create.json`, `-str-replace.json`, `-append.json` | Amazon Q CLI `tool_index.json` | same tool_index.json |
| `fs_write` V3 "creates or overwrites a file" | `pre-tool-use-fs-write-v3.json` | `{path, content}` — **guess** | https://kiro.dev/docs/tools/ (no schema published) |
| `fs_append`, `str_replace`, `delete_file` (V3 write group) | `pre-tool-use-fs-append.json`, `-str-replace.json`, `-delete-file.json` | `{path, content}` / `{path, old_str, new_str}` / `{path}` — **guess** | https://kiro.dev/docs/tools/ |
| `read_file` (V3), `fs_read` 2.x `{operations:[{mode, path, …}]}` | `pre-tool-use-read-file.json`, `-fs-read-operations.json` | `{path}` **guess** / tool_index.json | https://kiro.dev/docs/tools/ ; tool_index.json |
| `web_fetch` `{url, mode, search_terms}` | `pre-tool-use-web-fetch.json` | `url` + fetch mode | https://kiro.dev/docs/reference/built-in-tools/ |
| `use_subagent` 2.x `{command, content:{subagents:[{agent_name, query, relevant_context}]}}` | `pre-tool-use-use-subagent.json` | guess from the 2.x tool | https://kiro.dev/docs/cli/v3/hooks-migration/ (subagent group) |
| `use_aws` `{service_name, operation_name, parameters, region, label}` | `pre-tool-use-use-aws.json` | tool_index.json | tool_index.json; https://kiro.dev/docs/reference/built-in-tools/ |
| `job_cancel` (V3 3.9.0+, no canonical) | `pre-tool-use-unknown-tool.json` | `{job_id}` — guess | https://kiro.dev/docs/tools/ |

## Edge cases (not from any doc)

- `pre-tool-use-missing-fields.json` — no `cwd`, `session_id` or `tool_input`.
- `pre-tool-use-odd-types.json` — a numeric tool name, a string tool input, an object session id, a numeric cwd.
- `pre-tool-use-unicode.json` — non-ASCII and astral-plane characters in a shell command.

## Response contract the adapter relies on

- PreToolUse: exit 2 blocks the tool and returns stderr to the model — https://kiro.dev/docs/reference/exit-codes/
  (updated 2026-11-26). The Hook actions page (https://kiro.dev/docs/hooks/actions/, updated 2026-12-08) says any
  non-zero exit blocks Pre Tool Use and Prompt Submit — the two pages contradict each other on exit 1.
- The JSON key of the PreToolUse allow/ask/deny decision (CLI 3.4.0+) is undocumented; the hook types page only
  says `permissionDecision`/`permissionDecisionReason` are Pre Tool Use fields that are not valid for
  PermissionRequest. CAGIS denies with exit 2 + stderr and also prints the Claude-style JSON deny on stdout.
- `hookSpecificOutput.updatedInput` (CLI 3.4.0+) must be the COMPLETE native input object — not used by CAGIS.
- Hook files: `{"version":"v1","hooks":[{name, description, trigger, matcher, action:{type:"command", command},
  timeout, enabled}]}`; any `.json` name; workspace `.kiro/hooks/` (IDE + CLI) and global `~/.kiro/hooks/` (Kiro CLI
  V3 only); default timeout 60 s, `0` disables — https://kiro.dev/docs/hooks/
- `*` and `?` wildcards are accepted in JSON-file matchers — https://kiro.dev/docs/hooks/types/
- `--workspace-trust=untrusted` (CLI 3.11.0+) runs NO hooks — https://kiro.dev/changelog/cli/3-11/
