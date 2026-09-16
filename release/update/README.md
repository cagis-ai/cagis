# Signed self-update artifacts (committed, git-distributed)

This directory holds the **current** release's signed self-update artifacts, produced OFFLINE by
`scripts/sign-update.mjs` and committed here so the deploy pipeline distributes them **via git** — no
manual copy to the server.

- `manifest.json` — `{ v, version, sha256, sig }` (ed25519 signature over `cagis-update:<version>:<sha256>`)
- `bundle.json` — the plugin files (`*.mjs` + `plugin.json`), served BYTE-FOR-BYTE

These are **PUBLIC signed bytes** — safe to commit. The ed25519 **private** signing key never lives here,
in CI, or on any server. On deploy, `deploy.sh` copies these two files into the API's `CAGIS_UPDATE_DIR`
(set in the API `.env`), which serves them at `POST /v1/plugin/manifest` + `/bundle`. Clients verify the
signature against the public key pinned at `~/.cagis/update-key.pub` and fail closed on any mismatch.

**Overwrite these two files each release** (keeps the repo growing only by the delta, not a new file per
release).

## Release flow (no manual scp)
```sh
# on the OFFLINE machine that holds the private key (with an up-to-date checkout):
git pull                                                              # ship the latest hook code
# bump plugin/.claude-plugin/plugin.json version, commit it
node scripts/sign-update.mjs --key <offline-private.pem> --out release/update
git add release/update && git commit -m "release: sign v<X.Y.Z>" && git push

# on the server (no GitHub Actions needed for the shell deploy):
cd /srv/CAGIS && git pull && sudo ./deploy.sh     # publishes the artifacts into CAGIS_UPDATE_DIR + restarts
```
Machines then self-update on their next SessionStart. If you'd rather not commit the ~½MB bundle to git,
attach the two files to a GitHub Release instead and have the deploy `gh release download` them — same idea,
smaller repo.
