# Claude Code hook snapshots — generated from `main`

`snapshot.json` is what the Claude Code `prompt`, `output`, `usage` and `session-end` hooks printed on
`main` at commit `06dc38d` (before the hooks resolved an agent adapter), for every case in `cases.mjs`.
`claude-hooks-snapshot.test.mjs` runs the current hooks over the same cases and requires the same bytes.

Each entry keeps:

- `sha256` — of the exact stdout bytes;
- `stdout` / `stderr` — readable copies with the deterministic `CGS_` tokens masked as `CGS_<token>`;
- `code` — the exit code.

Every case runs `node cagis-bin.mjs hook <hook> [args]` in its own temp HOME, with no `CAGIS_*` variables and
no token, so nothing reaches the network. Secret-shaped values are assembled at runtime in `cases.mjs`.

## Regenerate

Only when the case list changes, and always from `main`'s hooks (never from the code under test):

```sh
mkdir -p /tmp/cagis-main && git archive --format=tar -o /tmp/cagis-main/plugin.tar 06dc38d plugin
tar -x -f /tmp/cagis-main/plugin.tar -C /tmp/cagis-main
HOME=$(mktemp -d) node plugin/hooks/fixtures/claude-hooks/generate.mjs /tmp/cagis-main/plugin/hooks/cagis-bin.mjs
```

Cases whose stdout is larger than 64 KB are deliberately absent: `main` cut piped stdout at 65536 bytes on
macOS (see `hook-agents.test.mjs`).
