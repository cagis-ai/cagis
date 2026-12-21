# Factory Droid hook payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs — replace with captured payloads.** None of these files was captured from a
running Droid. They were written by hand from Factory's hook documentation (read 2026-12-21, Droid CLI 1.38.0
docs) and the verified CAGIS research (`research/long-tail.verify.json`). Field names and value types follow
the docs where the docs give them; everything marked "inferred" or "unverified" below is a guess. Ids, paths
and content are made up. To replace a file, wire capture (see `agent-droid.mjs` `docs.capture`), run Droid,
and copy the redacted file from `~/.cagis/captures/droid-<event>-<n>.json` over the fixture with the same name.

## Files

| File | Event | What it pins |
|---|---|---|
| `pre-tool-use-execute.json` | PreToolUse | the shell tool reaches hooks as `tool_name: "Execute"` (never `Bash`), `tool_input.command` |
| `pre-tool-use-create.json` | PreToolUse | `Create` (Claude `Write`) with `file_path` + `content` — the docs' own example |
| `pre-tool-use-edit.json` | PreToolUse | `Edit` with `old_str` / `new_str` (field names **unverified**) |
| `pre-tool-use-edit-claude-fields.json` | PreToolUse | `Edit` with Claude-style `old_string` / `new_string` (field names **unverified**) |
| `pre-tool-use-apply-patch.json` | PreToolUse | `ApplyPatch` with the patch text in `input` (field name **unverified**; grammar assumed to be the `*** Begin Patch` format) |
| `pre-tool-use-fetch-url.json` | PreToolUse | `FetchUrl` (Claude `WebFetch`) with `url` (field name **unverified**) |
| `pre-tool-use-task.json` | PreToolUse | `Task` (Claude `Agent`) with `subagent_type`, `description`, `prompt` (field names **unverified**) |
| `pre-tool-use-mcp.json` | PreToolUse | an MCP call reported under its Droid name `<server>___<tool>` (**unverified** for hook input) |
| `pre-tool-use-mcp-claude-name.json` | PreToolUse | an MCP call reported as `mcp__<server>__<tool>` (the matcher form; kept in case hook input uses it) |
| `pre-tool-use-mcp-string-args.json` | PreToolUse | MCP arguments arriving as a JSON string (defensive; **unverified**) |
| `pre-tool-use-read.json` | PreToolUse | `Read` with `file_path` (not gated by CAGIS; parse only) |
| `pre-tool-use-unknown-tool.json` | PreToolUse | `LS` — a tool CAGIS has no canonical name for keeps its raw name |
| `pre-tool-use-generate-droid.json` | PreToolUse | `GenerateDroid` (writes a droid `.md`) — not on the read-only list, so it reaches the gate under its raw name; `location` from the docs, `description` field name **inferred** |
| `post-tool-use-execute.json` | PostToolUse | `tool_response` for Execute as a string (shape **unverified** — the docs say it "depends on the tool") |
| `user-prompt-submit.json` | UserPromptSubmit | `prompt`, `has_images`, `session_title` |
| `session-start.json` | SessionStart | `source: "startup"` |
| `session-end.json` | SessionEnd | `reason`, `session_duration_ms`, `message_count` |
| `edge-missing-fields.json` | PreToolUse | no session id, cwd, transcript or `tool_input` |
| `edge-odd-types.json` | PreToolUse | wrong types everywhere; an `Execute` whose `command` is an array |
| `edge-unicode.json` | PreToolUse | non-ASCII command, path and cwd |

## Sources, per field

- **Common fields** `session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`, optional
  `message_id`: Droid hooks reference, "Hook input" —
  <https://docs.factory.com/reference/hooks-reference.md>
- **`permission_mode` values** `off | spec | auto-low | auto-medium | auto-high` (Droid-only values; the
  adapter's sniff relies on them): CAGIS research `long-tail.verify.json` → `events[Factory Droid: PreToolUse].stdin_fields`,
  citing the hooks reference above.
- **Sniffing a `server___tool` MCP name** — the name alone is not Droid's (any agent's tool may contain `___`), so
  it identifies Droid only next to `message_id` or a `~/.factory` transcript path (a Droid `permission_mode` or a
  Droid-only tool name is enough by itself).
- **`tool_name` always carries the Droid name** (`Execute`, not `Bash`; `Create`, not `Write`; `FetchUrl`, not
  `WebFetch`; `Task`, not `Agent`; `ApplyPatch` is not aliased to `Edit`): hooks reference, "Matchers" /
  "Claude Code tool names" — <https://docs.factory.com/reference/hooks-reference.md>
- **Droid tool list** `Execute, Read, Edit, Create, ApplyPatch, LS, Glob, Grep, Task, FetchUrl, WebSearch`:
  hooks reference (matcher examples) and research `tool_coverage`.
- **`Execute` → `tool_input.command`**: hooks guide quickstart (`jq -r '.tool_input.command'`) —
  <https://docs.factory.com/cli/configuration/hooks-guide.md>
- **`Execute` → `tool_input.riskLevel`** (inferred): the hooks reference says a rewritten Execute command drops
  "the model's riskLevel" unless `preserveRiskLevel: true`, so the model supplies one with the call.
- **`Create` → `file_path`, `content`**: hooks guide, PreToolUse stdin example for a `Create` call.
- **`Edit`, `ApplyPatch`, `FetchUrl`, `Task` inputs**: NOT documented ("the exact shape of tool_input …
  depends on the tool"). The adapter accepts several spellings (see `agent-droid.mjs`), keeps every unknown
  byte visible to DLP, and flags a call it cannot read (`problem`) so the gate never auto-allows it.
- **MCP names**: "use the exact name `mcp__<server>__<tool>` for one MCP tool"; "a regular expression is
  tested against the Droid name of an MCP tool, `<server>___<tool>`"; "Hook input always reports the Droid
  tool name" — hooks reference. The changelog notes MCP tool names changed in CLI 1.32.0 and hooks accept the
  older name again in 1.32.1 — <https://docs.factory.com/changelog/cli-updates>. Which form `tool_name` carries
  in hook INPUT is not stated, so both are covered.
- **PostToolUse** `tool_name`, `tool_input` (after any `updatedInput` rewrite), `tool_response`: hooks reference.
- **UserPromptSubmit** `prompt` (as typed), `has_images`, `session_title` (only when set by hand): hooks reference.
- **SessionStart** `source` (`startup | resume | clear | compact`), plus `previous_session_id` /
  `calling_session_id` when present: hooks reference.
- **SessionEnd** `reason` (`clear | logout | prompt_input_exit | other`), `session_duration_ms`,
  `message_count`: hooks reference.
- **Transcript location** `~/.factory/sessions/<sanitized-repo-path>/<session-id>.jsonl` (inferred): third-party
  Droid integration docs (entireio `factoryaidroid` package) — <https://pkg.go.dev/github.com/entireio/cli@v0.6.0/cmd/entire/cli/agent/factoryaidroid>

## Facts the adapter relies on (and where they come from)

| Fact | Source |
|---|---|
| User hooks: `~/.factory/hooks.json` keyed by event; `settings.json` / `settings.local.json` wrap the same map in `hooks` | hooks reference, "Configuration" |
| In one directory, a `hooks.json` event **replaces** the same event from `settings.json`; `settings.local.json` is highest precedence | hooks reference |
| `/hooks` saves to the `hooks.json` of the chosen level; legacy `hooks/hooks.json` is read only while `hooks.json` is absent | hooks reference, hooks guide |
| JSONC comments and a UTF-8 BOM are accepted; a JSON syntax error stops the whole file's hooks from loading | hooks reference, validation table |
| Matchers: `*`/empty/omitted = all; names of `[A-Za-z0-9_\- \|,]` are exact (Claude names accepted); anything else is an unanchored, case-sensitive JS regex tested against the Droid name only | hooks reference, "Matchers" |
| Exit 2 blocks (reason from stderr unless the JSON gives one); other non-zero exits are non-blocking; `permissionDecision` deny/allow/ask; `ask` does NOT force a prompt | hooks reference; research correction (ask) |
| An explicit `allow` skips Droid's permission prompt (so CAGIS renders allow as "no objection" instead) | hooks reference, PreToolUse decision control |
| `onFailure: "block"` makes a failed / timed-out / unparseable PreToolUse hook deny the call | hooks reference, "onFailure" |
| UserPromptSubmit `decision: "block"` blocks the prompt (CLI ≥ 0.234.0) | hooks reference; changelog 0.234.0 |
| PostToolUse cannot replace a tool's result (block / additionalContext only) — no output DLP | hooks reference |
| `hooksDisabled` (top level of `hooks.json`, or under `hooks` in settings); the highest level that sets it wins; a project `true` beats the user level; only an org `true` stops org hooks | hooks reference; research correction |
| Org settings (`/Library/Application Support/Factory/settings.json`, `/etc/factory/settings.json`, `C:\Program Files\Factory\settings.json`, or remote) with `allowManagedHooksOnly: true` drop user hooks | research `enterprise_managed_settings`, citing <https://docs.factory.com/enterprise/hierarchical-settings-and-org-control> |
| Hooks reload live; the TUI asks for folder trust before entering a folder and runs no hooks (user-level ones included, as the sentence reads) until it is trusted; `droid exec` does not ask and runs project hooks — and hooks of plugins the project enables — without trust | hooks reference, "Folder trust" (whether user-level hooks run in an untrusted folder is not stated explicitly) |
| Levels org > runtime (`--settings`) > folder > project > user; the highest level that sets `hooksDisabled` decides, so a `--settings` file or a project can switch user-level hooks off | hooks reference, "Disable hooks" / precedence |
| A matcher group may carry `commandRegex` (group-level): the group then runs only for `Execute` calls whose command matches; an empty string filters nothing | hooks reference, matcher-group fields |
| Handler fields: `type` (only `"command"`), `command`, `timeout` (1–2147483 s, default 60), `preserveRiskLevel`, `onFailure` (`"continue"` default, or `"block"`); `args` / `shell` only in plugin hook files | hooks reference, handler fields |
| Trailing commas are not mentioned (only comments and a BOM are) — CAGIS treats them as a syntax error, so it refuses to rewrite such a file and detect reports it as not loaded | hooks reference (silence) — **unverified** |
| User/project/org hook commands run under `cmd.exe` on Windows | hooks reference |
| Droid installs Claude Code plugins and expands `${CLAUDE_PLUGIN_ROOT}` (so CAGIS's Claude plugin hooks can fire inside Droid without `--agent`) | <https://docs.factory.ai/cli/configuration/plugins>; hooks reference, "Plugin hooks" / "Manifest hooks" (`.claude-plugin/plugin.json` hooks load) |
| …but that plugin's PreToolUse matcher `Bash\|Write\|…\|mcp__.*` contains `.` and `*`, so Droid reads it as a regex tested against the **Droid** name only: it reaches `Edit` and `Task` alone, and it has no `onFailure: "block"` — detect reports an enabled `cagis@<marketplace>` plugin and never counts it as governance | hooks reference, "Matchers" ("A regular expression is tested against the Droid name only"); the plugin manifest in this repo |
| Plugins are enabled per level with `enabledPlugins: { "<plugin>@<marketplace>": true \| false }` (org, project, user; merged additively) | <https://docs.factory.com/enterprise/hierarchical-settings-and-org-control> ("Plugins and marketplaces") |
| The PreToolUse matcher field lists tool names "such as" Execute, Read, Edit, Create, ApplyPatch, LS, Glob, Grep, Task, FetchUrl, WebSearch — not an exhaustive list, so the gate matcher fails closed (everything except the known read-only / UI tools) | hooks reference, "Matchers" |
| Other Droid tools: `GenerateDroid` drafts and saves a droid `.md` (project `.factory/droids/` or `~/.factory/droids/`); `TodoWrite` and `Skill` are always available; `ExitSpecMode`; `AskUser` (questions to the user) | <https://docs.factory.com/harness/subagents> |
| Connectors are a separate Factory-managed mechanism (unified with MCP in the UI from CLI 1.33.0); their tool names in hook input and whether PreToolUse fires for them are **not documented** | <https://docs.factory.com/harness/connectors/index>; changelog 1.33.0 |
| Office/PDF creation and editing arrived in CLI 1.32.0 / 1.33.0 — new tools appear without notice | <https://docs.factory.com/changelog/cli-updates> |
| PreToolUse fires for tool calls made inside the `Script` tool (they are gated as themselves) from CLI 1.26.0 | hooks reference, "PreToolUse control" / "Control by event" |
| In a Task subagent's session the docs cover SessionStart, UserPromptSubmit (does not run), Stop / SubagentStop — **not** PreToolUse; only the Task launch is known to be gated | hooks reference, "Task subagents"; research correction (`fires_when`) |
| Multiple hooks: unless the batch blocks, every hook's `updatedInput` applies in configuration order, whatever the decision — another hook can rewrite a call CAGIS allowed | hooks reference, "Multiple hooks" |
| With per-command sandboxing on, Droid wraps hook commands in the sandbox like Execute commands (`sandbox: { enabled, mode: "per-command" \| "whole-process" }`) | hooks reference, "How hooks run"; <https://docs.factory.com/cli/configuration/settings> (`sandbox`) |
| A handler defined in more than one file or level runs once; an explicit `"Stop": []` in hooks.json clears settings.json's Stop | hooks reference, "How sources combine" |
| Droid exports `CLAUDE_PROJECT_DIR` to hooks — never sniff the agent from env | hooks reference, "Environment variables" |
