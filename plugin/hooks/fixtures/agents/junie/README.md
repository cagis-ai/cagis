# JetBrains Junie CLI hook payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs — replace with captured payloads.** These payloads were NOT captured from a
running Junie CLI. They were written by hand from the official Junie CLI documentation (pages dated
2026-12-15, re-read 2026-12-21). Paths, ids and content are made up. When a real payload is available,
capture it (`cagis hook capture --agent junie --event <Event>`, see `docs.capture` in `agent-junie.mjs`)
and replace the file, keeping its name.

| File | Event | What it pins | Source |
|---|---|---|---|
| `pre-tool-use-bash.json` | PreToolUse | exactly the documented fields: `hook_event_name`, `tool_name: "Bash"`, `tool_input: { command, run_in_background, timeout: 30 }` (no `session_id` / `cwd`) | [hooks, PreToolUse input example][hooks] |
| `pre-tool-use-powershell.json` | PreToolUse | the Windows shell tool is `powershell` (its `tool_input.command` is ASSUMED to mirror Bash) | [hooks, tool names][hooks] |
| `pre-tool-use-write.json` | PreToolUse | `Write` with `tool_input: { file_path, content }` | [hooks, PostToolUse input example (same `tool_input`)][hooks] |
| `pre-tool-use-edit.json` | PreToolUse | `Edit` with `file_path` (documented); `old_string` / `new_string` are ASSUMED (Claude-compatible names, not documented) | [hooks, tool inputs][hooks] |
| `pre-tool-use-apply-patch.json` | PreToolUse | `apply_patch` reported under its own name with `tool_input: { patch }` (documented: "the raw `patch` input"); the `*** Begin Patch` body format is ASSUMED; relative paths and no `cwd` (as documented) | [hooks, "Edit\|Write does not match apply_patch"][hooks] |
| `pre-tool-use-apply-patch-unified.json` | PreToolUse | the same tool with a git unified diff body — the other format the adapter accepts, in case Junie uses it | assumption (format undocumented) |
| `pre-tool-use-read.json` | PreToolUse | `Read` with `file_path` (input field ASSUMED) | [hooks, tool names][hooks] |
| `pre-tool-use-glob.json` | PreToolUse | `Glob` keeps its name (input fields ASSUMED) | [hooks, tool names][hooks] |
| `pre-tool-use-mcp-junie-name.json` | PreToolUse | an MCP call named `mcp_<server>_<tool>` — the MCP tool name Junie documents for `--allowed-tools`; that PreToolUse uses the same name is ASSUMED | [parameters, `--allowed-tools`][params] |
| `pre-tool-use-mcp.json` | PreToolUse | Claude's `mcp__<server>__<tool>` form — passes through in case Junie reports that one (ASSUMED) | [research corrections: MCP name format undocumented][hooks] |
| `pre-tool-use-mcp-string-args.json` | PreToolUse | MCP arguments as a JSON string (defensive; not documented) | assumption |
| `pre-tool-use-mcp-bare-name.json` | PreToolUse | a call matched "on the tool name, e.g. `github`" — the PermissionRequest wording; a name with no `mcp_` prefix is gated under its raw name | [hooks, PermissionRequest][hooks] |
| `pre-tool-use-unicode.json` | PreToolUse | non-ASCII command text survives parsing | edge case |
| `pre-tool-use-with-session.json` | PreToolUse | `session_id` / `cwd` / `project_path` on a tool event — not shown in the examples, but the docs say inputs are "illustrative" and "more fields may be present"; a relative `file_path` | [hooks, input note][hooks] |
| `pre-tool-use-missing-fields.json` | PreToolUse | no tool fields at all | edge case |
| `pre-tool-use-odd-types.json` | PreToolUse | wrong value types (`command: 42`, object session id, numeric cwd) | edge case |
| `post-tool-use-bash.json` | PostToolUse | `tool_response: { output, stdout, stderr: "", interrupted, isImage, exit_code }` — `output` always (when the tool returned text); `stdout`/`stderr`/`interrupted`/`isImage` are the documented Claude Code-compatible keys for `Bash` (`stderr` always empty: Junie merges the streams); `exit_code` when the command finished; `tool_use_id`, `duration_ms` | [hooks, PostToolUse input / `tool_response`][hooks] |
| `post-tool-use-write.json` | PostToolUse | `tool_response: { output, filePath }` for Write/Edit (the doc's own example) | [hooks, PostToolUse input][hooks] |
| `user-prompt-submit.json` | UserPromptSubmit | `session_id`, `cwd`, `project_path`, `prompt` | [hooks, UserPromptSubmit input][hooks] |
| `session-start.json` | SessionStart | `session_id`, `cwd`, `project_path`, `source` (`startup`/`resume`/`clear`/`compact`) | [hooks, SessionStart input][hooks] |
| `session-end.json` | SessionEnd | only `reason` (`prompt_input_exit`/`other`/`logout`) — no session id or cwd | [hooks, SessionEnd input][hooks] |

## Facts the adapter relies on (and where they come from)

Junie CLI hooks — <https://junie.jetbrains.com/docs/junie-cli-hooks.html> (dated 2026-12-15):

- Hooks live under the top-level `hooks` key of `~/.junie/config.json` (or a file passed with
  `--config-location`); each event maps to a list of entries `{ matcher?, when?, hooks: [...], id? }`, and a
  handler is `{ type, command, timeout? (seconds), async?, blockOnError?, strictJsonOutput? }`. `type` is
  `command` (every event) or `model` (ModelResolve only). An unsupported `type`, an invalid `matcher` or a
  non-positive `timeout` is a configuration error (shown in the TUI).
- Matchers: "A regular expression matched against the event-specific value"; "If omitted, the entry runs for
  every value". Anchoring and an empty-string matcher are not documented — `detect` counts only an omitted
  matcher as every tool. `UserPromptSubmit` and `Stop` take no matcher.
- Commands run through `sh -c` (macOS/Linux) or `cmd /c` (Windows). The hook's working directory is not
  documented.
- Tool event input: the PreToolUse example carries only `hook_event_name`, `tool_name`, `tool_input`; only
  SessionStart and UserPromptSubmit are documented to "also carry `cwd`, plus `session_id` and `project_path`".
  So the adapter anchors relative paths on the payload cwd when present, else on the hook's own working
  directory (see "Not verified").
- Tool names named on the page: `Bash`, `powershell`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `apply_patch`.
  `apply_patch` "is reported as `tool_name: "apply_patch"` with the raw `patch` input".
- PreToolUse response: exit 2 blocks the tool regardless of stdout; on exit 0 the TOP-LEVEL `decision`
  (`allow`/omitted, `ask`, `block`/`deny`) with `reason` and `updatedInput` is read. `hookSpecificOutput`
  is not a PreToolUse field, so a Claude-format deny is silently ignored (research `long-tail.verify.json`).
- Any other non-zero exit, a timeout or a launch error lets the tool run unless `blockOnError: true` (sync
  PreToolUse and Stop only); non-JSON stdout on exit 0 is treated as context unless `strictJsonOutput: true`.
- Several hooks: "all entries from all files are concatenated"; hooks within an entry run sequentially;
  config-file hooks run before extension hooks (ModelResolve: extensions first). How several PreToolUse
  decisions / `updatedInput`s combine is NOT documented — listed in `docs.limits`, and `detect` reports other
  PreToolUse and extension hooks.
- Extension hooks: "Place a `hooks/hooks.json` file at the extension root"; active after `/extensions` install.
- PostToolUse: "fires right after a tool call completes successfully" (a shell command that exited non-zero
  still counts); `tool_response` "always has `output` … when the tool returned text, plus `json`,
  `structured_output`, and `images`"; Claude Code-compatible keys `filePath` (Write/Edit) and
  `stdout`/`stderr`/`interrupted`/`isImage` (Bash; `stderr` always empty); `exit_code` for finished shell
  commands. `hookSpecificOutput.updatedToolOutput` / `updatedMCPToolOutput` replace what the agent sees
  ("a non-string value is sent as JSON text"; last hook wins); `additionalContext` is appended.
- UserPromptSubmit: `decision: "block"` blocks the prompt. It fires only in the interactive TUI.
- Hosts: TUI fires every event; batch (`-p`) fires SessionStart, PreToolUse, PostToolUse, Stop, StopFailure,
  SessionEnd; ACP fires only SessionStart, PreToolUse and SessionEnd.
- PermissionRequest: exit 0 without a decision AUTO-APPROVES — CAGIS never wires it. Its table says MCP calls
  are "matched against the tool name, e.g. `github`".
- Default timeouts (seconds): PreToolUse / UserPromptSubmit / SessionStart 10, PostToolUse 600,
  SessionEnd 2 (10 s budget).

Junie CLI parameters — <https://junie.jetbrains.com/docs/parameters.html>:

- `--allowed-tools`: "Comma-separated names of built-in and MCP tools (`mcp_<server>_<tool>`)" — the only MCP
  tool-name format Junie documents; the adapter maps it to `mcp__<server>__<tool>`.
- `--act-as-interactive` mentions "the `answer` tool": Junie has built-in tools beyond those the hooks page
  names, so an unknown name is NOT failed closed by default (it keeps its raw name; DESIGN §1).
- `--config-default-locations`: loading `~/.junie/config.json` and `<project>/.junie/config.json` can be
  turned off.

Junie CLI MCP configuration — <https://junie.jetbrains.com/docs/junie-cli-mcp-configuration.html>, and
Junie IDE plugin MCP settings — <https://junie.jetbrains.com/docs/junie-plugin-mcp-settings.html> (the
sentence below is quoted from the page as search indexes it; a direct fetch returned 404 on 2026-12-21):

- MCP servers are the `mcpServers` keys of `~/.junie/mcp/mcp.json` (user) and `<project>/.junie/mcp/mcp.json`
  (project); Air shares `~/.jetbrains/mcp/mcp.json`. The adapter reads these names to tell server from tool in
  `mcp_<server>_<tool>`.
- Servers added in the IDE (Tools | Junie | MCP Settings) are saved to `~/.junie/mcp/mcp.json` — so the IDE
  plugin alone creates `~/.junie`. A bare `~/.junie` is therefore not taken as the CLI (the IDE plugin runs no
  hooks: research `products[2]`, `hooks_supported: false`).

Junie CLI extensions — <https://junie.jetbrains.com/docs/junie-cli-extensions.html>:

- Installed extension content is cached in `~/.junie/extensions/<marketplace>/<extension>/`; marketplace caches
  live in `~/.junie/extensions/marketplaces/`; `JUNIE_EXTENSIONS_DEFAULT_LOCATION` (or
  `--extensions-default-location`) overrides the extensions directory. `detect` looks for
  `<marketplace>/<extension>/hooks/hooks.json` there.

Junie CLI configuration — <https://junie.jetbrains.com/docs/junie-cli-configuration.html>:

- `config.json` also holds `model`, `effort`, `provider`, `brave`, `flags`, `byok`, `proxies`, … (so a wire
  must keep every other key, and the file can hold BYOK API keys — written 0600).
- `hooks` from `<project>/.junie/config.json` are ignored; `--config-default-locations false` /
  `JUNIE_CONFIG_DEFAULT_LOCATIONS=false` stops `~/.junie/config.json` loading at all.

Junie environment variables — <https://junie.jetbrains.com/docs/environment-variables.html>:

- `JUNIE_HOME` ("Home directory for Junie CLI") relocates `~/.junie`; `JUNIE_DATA` is the managed launcher's
  data dir (default `~/.local/share/junie`); `JUNIE_CONFIG_LOCATION` adds config files; `JUNIE_PROXY_CONFIG` is
  inline JSON. Installed = an existing `JUNIE_HOME`, the launcher data dir, or `junie` on `PATH`.

## Not verified (replace with captures)

- The hook's working directory. Junie's tool events carry no `cwd`, so relative paths are anchored on the
  hook process's working directory, ASSUMED to be the directory Junie runs in (`sh -c` inherits it unless Junie
  sets another). A capture of PreToolUse plus `pwd` from a hook would settle it.
- Whether PreToolUse / PostToolUse carry `session_id` / `cwd` at all (the examples show neither). Without them
  the adapter keys the session on the hook's working directory.
- The MCP `tool_name` on PreToolUse / PostToolUse: `mcp_<server>_<tool>` (as in `--allowed-tools`) is ASSUMED;
  a bare name would be gated under its raw name (see `docs.limits`).
- The `Edit`, `Read`, `Glob`, `Grep` and `powershell` input field names, and the `powershell` `tool_response`.
- The `apply_patch` body format (`*** Begin Patch` vs. a unified diff) — the adapter reads both and flags a
  patch with no file header as a problem (the gate then never auto-allows it).
- Whether `ask` prompts in batch (`-p`) or brave mode — the adapter is deny-only for that reason.
- Whether the IDE plugin also writes `~/.junie/config.json` (the adapter does not rely on that file to detect
  the CLI either way).

[hooks]: https://junie.jetbrains.com/docs/junie-cli-hooks.html
[params]: https://junie.jetbrains.com/docs/parameters.html
