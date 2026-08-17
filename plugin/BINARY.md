# Reins — zero-dependency binary (killing the Node prerequisite)

**Status: BUILT and SMOKE-VERIFIED.** Compiled with Bun 1.3.14 → a 61 MB self-contained binary
(11 modules bundled); `aireins hook approval|prompt|output|session-end`, `hook <bad>` (exit 2),
Codex deny-only, and the `config|status|agents` CLI verbs all pass a native smoke. `scripts/build-binary.sh`
does build + checksum + smoke, and `.github/workflows/release-binary.yml` builds + smokes all four
platforms (linux/darwin × x64/arm64) natively and publishes them (+ a Node bundle) as GitHub Release
assets; `install.sh` fetches from the release's `latest/download` with SHA-256 verification.

> **Compile-only bug this caught (why the local smoke mattered):** the per-module `if (isMain) main()`
> guards used an argv/URL comparison that is WRONG inside a Bun `--compile` binary (argv[1] is a user
> arg there, not the module path) — so *every* embedded module self-executed on import, and
> `aireins hook approval` ran the inventory hook + wired Codex + printed help instead of gating. No
> Node test could surface it. Fixed by switching every guard to `import.meta.main ?? <argv fallback>`.
>
> **Build-time enforcement (the load-bearing defense):** the source fix worked on ~35/36 builds, but
> an adversarial review reproduced one build where the artifact still self-executed foreign modules —
> variance *across builds* (a stale bundle/cache input), not across runs of one artifact. Since a
> compiled binary is deterministic, the guarantee is: **a build that passes the smoke gates correctly
> at runtime.** So `build-binary.sh`'s smoke is now STRICT — it asserts the whole stdout parses as
> *exactly one* `PreToolUse` decision (a substring check passed when foreign output was *also*
> present) and that no `~/.codex` side effect happened. Any bad build fails the CI job → it is never
> published. **Recommended follow-up (defense-in-depth):** drop the reliance on `import.meta.main`
> entirely — make `aireins-bin.mjs` the *only* module that self-executes (unconditionally dispatch)
> and remove `if (isMain) main()` from every other module, wiring all invocations through
> `aireins-bin <verb>`; this also fixes the `run()`-spawn CLI verbs under `--compile`.
>
> The remaining step to ship is operational: cut a release tag so the workflow publishes the artifacts.

## Why a binary at all

Claude Code and Codex invoke our governance hooks as `command: "node <path>"`. So a machine running
Reins needs a JavaScript runtime **for the hooks**, not just for the `aireins` CLI. Numbat ships one
static Go binary with zero dependencies; to match that friction level we compile the whole Reins
endpoint — CLI **and** every hook — into one self-contained executable, and reference *that* from
`settings.json` / Codex `hooks.json` instead of `node`.

> Note: where Claude Code CLI is installed via npm, Node is already on the box, so this is really
> about **desktop-only / Codex-only** endpoints and about removing "install Node first" as a step
> for non-technical users. `install.sh` already covers the has-Node case today.

## The design: one multi-call binary

Like `busybox`, a single `aireins` binary dispatches by subcommand. New entrypoint
`plugin/hooks/aireins-bin.mjs` **statically imports** every entrypoint's `main` (static imports are
what Bun's `--compile` embeds) and routes:

| Invocation | Runs |
|---|---|
| `aireins hook approval`   | `claude-approval-hook-v2.mjs` `main()` (PreToolUse gate) |
| `aireins hook prompt`     | `aireins-prompt-hook.mjs` (UserPromptSubmit DLP) |
| `aireins hook output`     | `aireins-output-hook.mjs` (PostToolUse DLP) |
| `aireins hook inventory`  | `aireins-inventory.mjs` (SessionStart) |
| `aireins hook session-end`| `aireins-session-end.mjs` |
| `aireins config/status/agents/scan/reveal/install/…` | today's CLI |

`writeSettingsHooks()` and `wireCodex()` then emit `"<binary> hook approval"` (etc.) instead of
`"node <path>"` **only when installed from the binary** — the Node command stays the default, so
this is non-breaking for existing installs.

## Entrypoint conversion — DONE in this branch

Each entrypoint is now *importable without side effects* (guarded `main()` + `export main`), so
`aireins-bin.mjs` can call them and Bun can embed them:

- `claude-approval-hook-v2.mjs` — ✅ exports `main` (already had the `isMain` guard).
- `aireins-prompt-hook.mjs`, `aireins-output-hook.mjs` — ✅ guarded `main().catch(...)`, export.
- `aireins-session-end.mjs` — ✅ top-level flow moved into a guarded `main()`.
- `aireins-inventory.mjs` — ✅ the ~250-line SessionStart flow wrapped in `main()` (helpers stay at
  module scope); behavior identical for direct `node …`.

Still a known limitation (documented, not blocking hooks): `aireins.mjs`'s `run(script, …)` verbs
(`scan`/`reveal`/`otel`/`sync`) still `spawn node <sibling>`, so those *manual CLI* verbs need Node
inside the binary today. The **auto-invoked governance path** (every hook + the MCP server + inline
`config`/`status`/`agents`/`install`) is fully embeddable and Node-free — which is what removes the
Node prerequisite for the endpoint. Converting those four verbs to static-import dispatch is a small
follow-up.

## Build

```bash
scripts/build-binary.sh            # needs Bun: https://bun.sh
# → dist/bin/aireins  (per-platform; build on/for each of darwin-arm64, darwin-x64, linux-x64, linux-arm64)
```

Publish the per-platform binaries at `${REINS_RELEASE_BASE}/bin/aireins-<os>-<arch>`; `install.sh`
downloads the one matching `uname`.

## Safety of the conversion

This touches the **security-critical approval gate** and six other governance hooks, so the changes
are strictly behavior-preserving for direct `node <file>` invocation: the guards are additive, the
existing suite stays green, and `plugin/hooks/aireins-bin.test.mjs` spawns `aireins hook <name>` and
asserts its stdout+exit code are **byte-identical** to running the hook directly (prompt, output,
session-end, and the approval gate under an offline auto-allow policy). The binary-mode wiring is
gated on `typeof Bun !== "undefined"`, so under plain Node every existing install is untouched.

Remaining before the wiring default flips from `node` to the binary: run `scripts/build-binary.sh`
on each target platform in CI (needs Bun), publish the SHA-256'd artifacts, and run one live smoke —
a compiled binary actually gating a command on a machine with **no Node at all**.
