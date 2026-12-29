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
| `UserPromptSubmit` trigger; prompt in env `USER_PROMPT` for command actions (the only documented source) | `user-prompt-submit-env.json` | https://kiro.dev/docs/hooks/types/ ; https://kiro.dev/docs/cli/v3/hooks-migration/ |
| `prompt` on stdin (CLI 2.x `userPromptSubmit` lineage) — when it and `USER_PROMPT` differ, both are scanned | `user-prompt-submit.json` | Amazon Q Developer CLI hooks docs (guess for V3) |
| `PostToolUse` with `tool_response` `{success, result}` | `post-tool-use*.json` | Amazon Q Developer CLI hooks docs (guess for V3; Kiro documents only the PostToolUse *output*) |
| `SessionStart` / `SessionEnd`: `hook_event_name`, `cwd`, `session_id`, no tool context | `session-start.json`, `session-end.json` | https://kiro.dev/docs/hooks/types/ |

## Tool names and inputs

| Tool | Fixture | Input shape | Source |
|---|---|---|---|
| `execute_bash` (`execute_pwsh` on Windows) `{command, summary}` | `pre-tool-use-execute-bash.json`, `-execute-pwsh.json`, `-unicode.json`, `-legacy-v2.json` | `command` + `summary` | names: https://kiro.dev/docs/tools/ ; shape: Amazon Q CLI `tool_index.json` (`execute_bash` requires `command`) — https://github.com/aws/amazon-q-developer-cli/blob/main/crates/chat-cli/src/cli/chat/tools/tool_index.json |
| `fs_write` 2.x `{command: create\|str_replace\|insert\|append, path, file_text, old_str, new_str, insert_line}` | `pre-tool-use-fs-write-create.json`, `-str-replace.json`, `-append.json` | Amazon Q CLI `tool_index.json` | same tool_index.json |
| `fs_write` V3 "creates or overwrites a file" | `pre-tool-use-fs-write-v3.json` | `{path, content}` — **guess** | https://kiro.dev/docs/tools/ (no schema published) |
| `fs_append`, `str_replace`, `delete_file` (V3 write group) | `pre-tool-use-fs-append.json`, `-str-replace.json`, `-delete-file.json` | `{path, content}` / `{path, old_str, new_str}` / `{path}` — **guess**. `delete_file` is gated as the shell command it amounts to: a synthesized `Bash {command: "rm -f -- <path>"}`, so an org's Bash `rm` rules apply | https://kiro.dev/docs/tools/ |
| `read_file` (V3), `fs_read` 2.x `{operations:[{mode, path, …}]}` | `pre-tool-use-read-file.json`, `-fs-read-operations.json` | `{path}` **guess** / tool_index.json. Both → `Read {file_path}` (Claude's shape; several paths one per line) | https://kiro.dev/docs/tools/ ; tool_index.json |
| `web_fetch` `{url, mode, search_terms}` | `pre-tool-use-web-fetch.json` | `url` + fetch mode | https://kiro.dev/docs/reference/built-in-tools/ |
| `use_subagent` 2.x `{command, content:{subagents:[{agent_name, query, relevant_context}]}}` | `pre-tool-use-use-subagent.json` | guess from the 2.x tool | https://kiro.dev/docs/cli/v3/hooks-migration/ (subagent group) |
| `use_aws` `{service_name, operation_name, parameters, region, label}` | `pre-tool-use-use-aws.json` | tool_index.json | tool_index.json; https://kiro.dev/docs/reference/built-in-tools/ |
| `job_cancel` (V3 3.9.0+, no canonical) | `pre-tool-use-unknown-tool.json` | `{job_id}` — guess | https://kiro.dev/docs/tools/ |
| `subagent/<agent>` (V3 per-agent dispatch tools, "displayed as `subagent/<agent>`") → Task | `pre-tool-use-subagent-dispatch.json` | `{query}` — **guess** (the hook `tool_name` form is undocumented; `subagent_<agent>` is accepted too) | https://kiro.dev/docs/tools/ |
| `code` (CLI) — in BOTH the `read` and the `write` tag groups; AST pattern search / rewrite, symbol search, references, definition, diagnostics, hover, LSP rename, format | `pre-tool-use-code-rewrite.json`, `pre-tool-use-code-search.json` | `{operation, path, pattern, replacement, language}` — **guess**: only `pattern`, `replacement`, `language` and a `dry_run` preview appear in the docs; operation names are undocumented | write group: https://kiro.dev/docs/tools/ ("write: fs_write, fs_append, str_replace, delete_file, code") and https://kiro.dev/docs/cli/v3/hooks-migration/ ("write: fs_write, code"); operations that change files (pattern rewrite, rename across files, format): https://kiro.dev/docs/tools/code-intelligence/ |
| `read_code` (IDE only: AST analysis and semantic rename) | — | as `code` | https://kiro.dev/docs/tools/ |
| `createHook` (session tool: "Create agent hooks from chat") | — | kept as raw name | https://kiro.dev/docs/tools/ |
| decoy keys — `fs_write` with both `path` and `file_path` | `pre-tool-use-decoy-keys.json` | adversarial edge case (not from any doc) | — |

## Kiro config the adapter reads (`config/`, not payloads)

| File | Fixture | What CAGIS reads | Source |
|---|---|---|---|
| `<kiro root>/settings/mcp.json`, `<workspace>/.kiro/settings/mcp.json`, agent profile `mcpServers` (`<kiro root>/agents/*.json`, `<workspace>/.kiro/agents/*.json`) | `config/mcp.json` | the `mcpServers` object's keys (server names), to split `mcp_<server>_<tool>` when a name contains `_`; precedence is agent config > workspace > global, names from all are merged | https://kiro.dev/docs/mcp/configuration/ (locations, precedence, `mcpServers` shape). The `[^A-Za-z0-9_]` → `_` sanitising of a server name inside the internal id is a **guess** — the docs only say the id is "sanitized" (https://kiro.dev/docs/hooks/types/) |
| `<kiro root>/settings/cli.json` `chat.agentEngine` (`v3` / `v2` / `v1`) | `config/cli-agent-engine-v2.json` | the saved harness. Unset → interactive chat starts V3, a local headless `--no-interactive` run that names no harness starts V2 (exceptions: `--trust-all-tools`, `--cloud`, `--repo`, a V3 session id); `--v3` / `--v2` / `--agent-engine` override per run; `--resume-id` of a V1/V2 session selects V2; Linux with an older glibc defaults to V2; the setting is global only | https://kiro.dev/docs/reference/settings/ ; https://kiro.dev/docs/cli/agent-harness/ ; https://kiro.dev/docs/cli/headless/ . The file's key form (`"chat.agentEngine"` flat, or nested `chat.agentEngine`) is a **guess** — both are read |

- **KIRO_HOME** — "In V3, it overrides the global Kiro directory for configuration, sign-ins, sessions, and agent
  state"; "A filesystem root, your home directory, one of its ancestors, or a relative path falls back to `~/.kiro`" —
  https://kiro.dev/docs/reference/settings/ . CAGIS wires, unwires (both folders) and detects in that root.
- **Global hooks load in V3 only** — "Kiro CLI V3 also loads global Hooks from `~/.kiro/hooks/`"
  (https://kiro.dev/docs/hooks/); 2.x "hooks were embedded directly in the agent configuration file rather than in
  standalone files" (https://kiro.dev/docs/cli/2x-reference/). Whether Kiro 3.x's V2 harness reads `~/.kiro/hooks` is
  **undocumented** (not stated on the hooks, harness, headless, migration or 2.x pages) and could not be captured here
  (no Kiro install) — CAGIS treats V2 runs as NOT governed (fail closed). Replace with a capture: run
  `kiro-cli --v2 --no-interactive` with the capture snippet wired and check whether a `PreToolUse` capture appears.
- **Hook file schema** — `version` (required, `"v1"`), `hooks[].name` (required), `trigger` (required), `matcher`
  (optional, default always-match), `action.type` + `action.command`, `timeout` (optional, seconds, default 60, `0`
  disables; what a timeout does is undocumented), `enabled` (default true) — https://kiro.dev/docs/hooks/ . detect
  requires `version`, a non-empty `name` and a gate timeout that is absent, `0` or ≥ 10 s (the gate's own server
  evaluation may take 6 s before its offline fallback).
- **updatedInput / ordering** — a PreToolUse command hook may return `hookSpecificOutput.updatedInput` that replaces
  "the tool's complete input object"; global and workspace hooks "run alongside each other" with no documented order
  — https://kiro.dev/docs/hooks/types/ , https://kiro.dev/docs/hooks/ .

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
