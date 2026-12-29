# Windsurf (legacy Cascade hooks) payload fixtures — synthetic-from-docs

**Status: synthetic-from-docs — replace with captured payloads.** None of these were captured from a running
Windsurf. They were written by hand from the archived Windsurf "Cascade Hooks" documentation and a third-party
live test (sources below), so event names, field names and value types follow those sources. Paths, ids, the
model name and content are made up. When a capture is available, replace the file and keep its name. To capture:
add the `docs.capture` snippet from `agent-windsurf.mjs` to `~/.codeium/windsurf/hooks.json` (JetBrains plugin:
`~/.codeium/hooks.json`), then restart Windsurf. Cascade payloads carry no `hook_event_name`; the snippet passes
`--event`, and a capture wired without it is named from the payload's `agent_action_name` (the adapter's
`eventName`).

Every payload has the common fields `agent_action_name`, `trajectory_id`, `execution_id`, `timestamp` (ISO 8601
with an offset) and `model_name`, plus a `tool_info` object whose shape depends on the event.

| File | Event | What it pins |
|---|---|---|
| `pre-run-command.json` | pre_run_command | `tool_info: { command_line, cwd }` → canonical `Bash { command }`; cwd → the event cwd |
| `post-run-command.json` | post_run_command | same `tool_info` as pre; carries no command output (so there is no output DLP) |
| `pre-write-code.json` | pre_write_code | `tool_info: { file_path, edits: [{ old_string, new_string }] }` with two edits → `MultiEdit` |
| `pre-write-code-new-file.json` | pre_write_code | a new file: one edit with `old_string: ""` → `Write {file_path, content}` (as every other agent's file creation) |
| `post-write-code.json` | post_write_code | same `tool_info` as pre |
| `pre-read-code.json` | pre_read_code | `tool_info: { file_path }` → `Read` (not wired by CAGIS) |
| `post-read-code.json` | post_read_code | same `tool_info` as pre |
| `pre-mcp-tool-use.json` | pre_mcp_tool_use | `tool_info: { mcp_server_name, mcp_tool_name, mcp_tool_arguments: {…} }` → `mcp__github__create_issue` |
| `pre-mcp-tool-use-string-args.json` | pre_mcp_tool_use | `mcp_tool_arguments` as a JSON **string** (defensive; the docs show an object) |
| `post-mcp-tool-use.json` | post_mcp_tool_use | adds `mcp_result` (a string) |
| `pre-user-prompt.json` | pre_user_prompt | `tool_info: { user_prompt }` |
| `post-cascade-response.json` | post_cascade_response | `tool_info: { response }` (markdown) |
| `post-cascade-response-with-transcript.json` | post_cascade_response_with_transcript | `tool_info: { transcript_path }` (a JSONL file) |
| `post-setup-worktree.json` | post_setup_worktree | `tool_info: { worktree_path, root_workspace_path }` |

## Edge cases (not from the docs — robustness)

| File | What it exercises |
|---|---|
| `edge-missing-fields.json` | `pre_run_command` with no common fields and no `command_line`: an anon session id, and a parse problem, so the gate never auto-allows it |
| `edge-odd-types.json` | numeric `trajectory_id`, numeric `file_path`, an edit with `null`/object values and a non-object edit. Every value stays visible to rules and DLP, and a parse problem is raised |
| `edge-unicode.json` | non-ASCII command and cwd survive untouched |
| `edge-mcp-ambiguous-name.json` | server `corp__internal`: `mcp__corp__internal__drop_table` does not split back into server + tool, so it is flagged |
| `edge-mcp-odd-names.json` | spaces/dots in server and tool names are normalised the way Claude Code names MCP tools, and `null` arguments become `{}` |
| `edge-write-extra-fields.json` | `pre_write_code` with `edits: []` and undocumented `content` / `encoding` fields: flagged (no edits, unknown fields), and the extra fields become a synthetic edit so DLP scans them |
| `edge-run-extra-fields.json` | `pre_run_command` with undocumented `env` / `stdin` fields: flagged; the rule subject stays `command_line` |

## Sources

- Archived Windsurf docs (llms-full.txt, "Cascade Hooks"):
  http://web.archive.org/web/20260508204412/https://docs.windsurf.com/llms-full.txt
  - This source gives the event names, the `tool_info` fields per event, the hooks.json shape
    (`{command, powershell?, show_output?, working_directory?}`) and the config locations (user, system,
    workspace, merged additively). It also gives the exit-code contract: exit 2 blocks a pre-hook; stdout is
    not read.
- Third-party live test of Windsurf hooks (rosetta):
  https://github.com/griddynamics/rosetta/blob/main/docs/hooks/windsurf.md
  - It shows the stdin payload with the common fields, stderr shown to the agent on exit 2 (with
    ": action blocked by hook" appended), and the `bash -c` / `powershell -Command` runners.
  - Its payloads were captured live (Devin Desktop, 2026-06-29/30). `tool_info` was exactly
    `{command_line, cwd}` for `pre_run_command` and `{edits, file_path}` for `pre_write_code`. That is why any
    other `tool_info` field is treated as unreadable and never auto-allowed. `pre_mcp_tool_use` did not fire in
    that test, so its fields come from the docs only.
  - "Exit 0 is success, and other non-zero codes don't block." This is why the gate command maps every
    non-zero exit to 2 (`|| exit 2`).
- Go types for the hooks file (assistantkit): https://pkg.go.dev/github.com/plexusone/assistantkit/hooks/windsurf
  - These give `command`, `show_output`, `working_directory` and the event constants.
- Microsoft, about_PowerShell_exe (5.1): https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_powershell_exe?view=powershell-5.1
  - With `-Command`, a native exit code other than 0/1 is reported as 1 unless the command exits with it
    explicitly. So the Windows gate ends with `; if ($LASTEXITCODE -eq 0) { exit 0 } else { exit 2 }` and
    the other hooks end with `; exit $LASTEXITCODE`. If node.exe never ran, `$LASTEXITCODE` is unset and
    `exit $LASTEXITCODE` would exit 0, which lets the action proceed. The `if` form exits 2 in that case.
- JetBrains, "Directories used by the IDE": https://www.jetbrains.com/help/idea/directories-used-by-the-ide-to-store-settings-caches-plugins-and-logs.html
  - Plugins live in `%APPDATA%\JetBrains\<product><version>\plugins` (Windows),
    `~/Library/Application Support/JetBrains/<product><version>/plugins` (macOS) and
    `~/.local/share/JetBrains/<product><version>` (Linux). CAGIS looks there for the Windsurf plugin.
- Verified research, `install_detection` (`research/windsurf.verify.json`):
  - It lists the Devin Desktop markers: `/Applications/Devin.app`, the per-user IDE data folder
    (`~/Library/Application Support/Devin/`, `%APPDATA%\Devin\`, `~/.config/Devin/`) and the
    `~/.codeium/windsurf/bin/devin-desktop` shim.
  - The Devin CLI keeps its config in `~/.config/devin` (`%APPDATA%\devin`). On a case-insensitive
    filesystem that is the same folder as the IDE's, so Linux needs the exact-case `Devin` entry and Windows
    the IDE's `User` subfolder.
- Devin Desktop changelogs: https://docs.devin.ai/desktop/changelog and https://docs.devin.ai/desktop/changelog-next
  - Cascade was removed in Devin Desktop 3.9.19. Hooks first shipped stable in Windsurf 1.12.31, and
    `pre_user_prompt` arrived in 1.12.41.
- rtk PR #697 (a third-party Windsurf hook integration): https://github.com/rtk-ai/rtk/pull/697

## Not verified

- **No payload here was captured.** Field order, extra undocumented fields and the exact `timestamp` format are
  assumptions.
- **`mcp_tool_arguments` as a string.** The docs show an object; the string form is defensive only.
- **`show_output: false` with a blocking hook.** CAGIS assumes stderr still reaches the agent when the hook exits
  2 (the live test shows stderr reaching the agent; it does not say whether `show_output` was set).
- **The JetBrains plugin's hooks file.** CAGIS assumes it uses `~/.codeium/hooks.json` and the same payloads. The
  plugin's folder name in the IDE's plugins directory is not documented. CAGIS matches any entry whose name
  contains `codeium` or `windsurf` (the plugin was "Codeium" before it was renamed "Windsurf").
- **Devin Desktop markers and version.** The marker paths come from the research, not from a Devin Desktop
  install. CAGIS cannot read the app version, so it reports every Devin Desktop editor as not governed. That
  includes a Devin Desktop pinned at 3.8 or earlier, which still runs Cascade.
- **Windows.** The PowerShell wiring is `& '<runtime>' … ; if ($LASTEXITCODE -eq 0) { exit 0 } else { exit 2 }`
  for the gate and `…; exit $LASTEXITCODE` for the other hooks, in both `command` and `powershell`. It follows
  the docs and Microsoft's reference. It has not been run on a Windows Windsurf. The test suite runs it under
  `pwsh` only when `pwsh` is on PATH.
- **`trajectory_id` as the conversation id.** It is stable across the hooks of one Cascade conversation per the
  docs, but this has not been checked against a capture.
