# CAGIS adapter: OpenAI Codex

Codex tool calls go through the same CAGIS policy engine, on-device threat rules and DLP that Claude
Code uses. No new server is needed. The gate posts each call to the same `/v1/policy/evaluate`
endpoint, and the server records it as source codex in the audit.

The adapter lives in `plugin/hooks/agent-codex.mjs`, and the wiring is in `plugin/hooks/codex-wire.mjs`.
Both were checked against the openai/codex source at `rust-v0.179.0`.

## What is covered

| Codex hook | CAGIS hook | What it does |
|---|---|---|
| `PreToolUse`, matcher `^(Bash\|apply_patch\|mcp__.*)$` | `hook approval --agent codex` | Gates shell commands (Codex reports them to hooks as `Bash`), `apply_patch` file edits and MCP tools (`mcp__<server>__<tool>`). Each call is evaluated against your policy, and only a deny is enforced. |
| `UserPromptSubmit` | `hook prompt --agent codex` | Prompt DLP. A blocked prompt returns `{"decision":"block","reason":…}`. |
| `PostToolUse`, matcher `^(Bash\|mcp__.*)$` | `hook output --agent codex` | Scans shell and MCP output for secrets, personal data and injected instructions. When something is redacted, the hook returns `{"decision":"block","reason":<redacted output>}`, and Codex gives the model that text **instead of** the original result. |

How CAGIS maps Codex tools onto its policy model:

- **Shell tools** become `Bash` with `{command}`, just like on Claude Code.
- **`apply_patch`** becomes one `MultiEdit`:
  - `file_path` lists every file the patch touches, one per line, resolved against the session `cwd`. Moves count as both paths.
  - There is one edit per file section, and each edit's `new_string` holds that section's raw patch text, so DLP scans everything the patch would write.
- **MCP tools** keep their name. Arguments sent as a JSON string are parsed.

How each decision is rendered:

- **allow**: no output. A bare JSON allow would mark Codex's hook run as failed.
- **deny**: exit code 2 with the reason on stderr. Codex ignores stdout on exit 2, so shell-profile noise cannot turn a deny into "no decision".
- **ask**: Codex hooks cannot prompt, so `ask` is **enforced as deny**, and the reason says so.
- **updatedInput**: never sent to Codex. A detokenized secret is not put back into Codex tool input.

## Setup

Requires Codex **0.124 or newer**, where hooks are on by default (`[features] hooks`; `codex_hooks` is the
legacy name).

```bash
cagis install --agent codex     # --codex is the same thing
```

`curl …/install.sh | sh` also passes `--codex` unless you add `--no-codex`. `--no-codex` only skips adding
Codex: a Codex that CAGIS already wired is remembered and re-wired, so remove it with `cagis unwire codex`. Codex is stable; the other
agents CAGIS supports are listed in the [support matrix](../../../README.md#supported-agents).

What the installer does:

- **Skips Codex if it is not installed.** It looks for `codex` on `PATH`, `~/.codex/config.toml` or `~/.codex/auth.json`. An empty `~/.codex` directory does not count.
- **Writes only `~/.codex/hooks.json`** (`$CODEX_HOME/hooks.json` when that is set):
  - Your own hook entries are kept.
  - Earlier CAGIS entries, including the old Bash-only `CAGIS_SOURCE=codex` wiring, are replaced.
  - The file is backed up once, to `hooks.json.pre-cagis.bak`.
  - A file Codex could not load (invalid JSON, a handler Codex would reject) is left untouched, and the install fails (non-zero exit) with the reason.
- **Never writes `config.toml`.** If you turned hooks off (`[features] hooks = false` or `codex_hooks = false`), the installer tells you and leaves that setting alone.
- **Remembers Codex** in `~/.cagis/config.json` (`"agents": ["codex"]`), so every later `cagis install` — including the one a signed self-update runs — re-wires it.
- **Never silently breaks a gate you trusted.** A re-wire you did not ask for (a plain `cagis install`, or the one a signed self-update runs in the background) leaves the CAGIS hooks as they are while Codex runs them and updating them would need a re-trust. That includes the old `CAGIS_SOURCE=codex` gate an earlier CAGIS wrote, which keeps working with the updated CLI. Run `cagis install --agent codex` yourself to update them, then re-trust them in `/hooks`. A hand-made `CAGIS_SOURCE=…` entry of your own is never adopted or replaced by a background re-wire.
- **Writes each command with an absolute `node` path** (`'<node>' '<home>/.cagis/cli/cagis-bin.mjs' hook <name> --agent codex`), so it works without `node` on `PATH`. On Windows the paths are double-quoted.

**Then trust the hooks.** Codex runs a new or changed user hook only after you review it. Open Codex, run
`/hooks`, and trust the three CAGIS entries. Do this again after any CAGIS update that changes them;
Codex shows those entries as modified. Until you do, Codex does not run the gate, and `cagis agents` shows
`needs trust` for Codex, with `wired — needs trust in Codex (/hooks)` or `needs re-trust` under the row.

To check the setup, run `cagis agents`. It should show `codex … yes (hooks.json)`. A benign `ls` then
runs, and a command your policy blocks is denied and appears in the dashboard **Audit**,
recorded as source codex.

**Manual setup.** Merge [`hooks.json`](hooks.json) into `~/.codex/hooks.json`:

1. Replace `/path/to/node` with the output of `command -v node`.
2. Replace `/Users/you` with your home directory.
3. Keep only the `description` and `hooks` top-level keys. Codex ignores a hooks.json that has any other top-level key.
4. Trust the entries in `/hooks`.

`cagis install --codex` writes exactly these entries for you.

## Fleet / managed deployment

Managed hooks need no per-user trust review. You can deploy them in either of two places:

- the system `hooks.json`, next to `/etc/codex/config.toml` (`%ProgramData%\OpenAI\Codex\` on Windows), i.e. `/etc/codex/hooks.json`;
- the `[hooks]` table of `/etc/codex/requirements.toml`.

If `requirements.toml` sets `allow_managed_hooks_only = true`, Codex ignores user hooks. In that case
CAGIS must be deployed in one of the managed places above, and `cagis agents` flags user-level wiring as
not counting. `cagis agents` also reports a `requirements.toml` that turns hooks off.

## `onFailure: "block"`

The gate entry sets `"onFailure": "block"`. On Codex **0.173 or later**, if the gate crashes or times out
(30 s), the tool call is blocked (fail closed). Every gated tool then stops until the gate works again, so
fix or unwire a broken installation rather than ignore it.

Codex 0.172 and older do not know the field and ignore it. On those versions a crashed gate lets the call
run.

## Notes

- **A multi-file `apply_patch` is one `MultiEdit`.** Its `file_path` holds every path on its own line. CAGIS's local path rules, the threat scan and chain tags are applied to each path, and the strictest result wins. A server-side path rule sees the whole multi-line value, so an anchored (`^…$`) server rule matches only the first or last line: write server path rules unanchored, or match on a path fragment.
- **SessionStart is not wired for Codex.** The capability and DLP-policy caches refresh when Claude Code starts a session, or on `cagis sync --agent codex` (the agent-neutral sync: it never touches `~/.claude`).
- **SessionEnd is not wired for Codex** (Codex 0.145+ has the event). `cagis hook session-end --agent codex` clears a session's local token vault and chain trail if you wire it yourself.
- **Every CAGIS POST from a Codex hook names the agent.** The session and tool-failure beacons carry `source: "codex"`. DLP events and injection findings carry `agent: "codex"`, and their `source` / `surface` still names the surface (e.g. `prompt`, `output:Bash`). The server stores that agent with each event.
- **To remove CAGIS from Codex, run `cagis unwire codex`.** It deletes only the CAGIS entries from `hooks.json` (your own hooks stay) and stops updates from re-wiring Codex.
- **Only the Codex CLI's hook payloads were checked.** Fixtures under `plugin/hooks/fixtures/agents/codex/` are synthetic, built from the source. Whether the IDE extension and desktop app send identical payloads is unverified.

## Details

Everything below is generated from `plugin/hooks/agent-codex.mjs` (its `status`, `docs` and wiring plan) by
`node scripts/gen-agent-docs.mjs`. To change it, change the adapter and re-run the script.

<!-- BEGIN GENERATED: agent-docs — do not edit by hand; run `node scripts/gen-agent-docs.mjs` -->
| | |
|---|---|
| **Agent** | Codex (`codex`) |
| **Status** | stable |
| **Minimum version** | 0.124 |
| **Install** | `cagis install --agent codex` |
| **Adapter** | `plugin/hooks/agent-codex.mjs` |
| **Hook files (default locations)** | `~/.codex/hooks.json` |

### What CAGIS covers

PreToolUse gate on shell commands (Bash / exec_command), apply_patch file edits and MCP tools (deny-only); prompt DLP (UserPromptSubmit); tool-output DLP on shell and MCP results (PostToolUse — the model receives the redacted text instead of the result).

### Limits

- ask is enforced as deny (Codex hooks cannot prompt for approval)
- detokenized input is never re-injected (no updatedInput)
- user hooks run only after a one-time trust review in Codex (/hooks), and again after CAGIS changes them; managed hooks (/etc/codex) need none
- not gated: write_stdin to a running exec session, view_image, hosted web search, and other non-shell built-ins
- a multi-file apply_patch is ONE MultiEdit (one audit row) whose file_path lists every path on its own line; local path rules, the threat scan and chain tags are applied to EACH path (the strictest result wins), and a patch CAGIS cannot fully read is denied
- onFailure:block (a crashed or timed-out gate blocks the tool) needs Codex 0.173+; older Codex runs the tool
- SessionStart is not wired: capability / DLP-policy caches refresh only when Claude Code starts a session or on `cagis sync`
- SessionEnd is not wired: a Codex session's local token vault and chain trail are not wiped when it ends

### Record real payloads

Add to \~/.codex/hooks.json, then trust it in /hooks:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "cagis hook capture --agent codex --event PreToolUse"
          }
        ]
      }
    ]
  }
}
```

Use Codex as usual, then run `cagis captures` to list the redacted payloads saved in `~/.cagis/captures/`. Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](../../../README.md#record-real-payloads-and-send-them-to-us).
<!-- END GENERATED: agent-docs -->
