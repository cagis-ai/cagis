// runtime-files.mjs — what a CAGIS CLI install is made of: the ONE definition shared by `cagis install` (stages these
// into ~/.cagis/cli) and scripts/sign-update.mjs (signs these into the self-update bundle). Both read it from here, so
// an applied update equals a fresh install and neither side can start shipping a file the other doesn't.
//
// A runtime file is a top-level module of the hooks dir: a *.mjs file with a plain name, which is not a test
// (*.test.mjs). Never part of it: sub-directories (fixtures/, only tests import them), the hooks dir's other files
// (policy.json; update-key.pub, pinned outside the bundle so an update can't rotate it), and anything whose name the
// self-update verifier would refuse (cagis-selfupdate.mjs SAFE_NAME), so a shipped name can never fail an update.
// plugin.json rides along under its own name, added by each caller from ../.claude-plugin/.
import { readdirSync } from "node:fs";

const MODULE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.mjs$/;

export function isRuntimeFile(name) {
  return typeof name === "string" && MODULE_NAME.test(name) && !name.endsWith(".test.mjs");
}

// The runtime files of a hooks dir, sorted (stable bundle bytes). A missing dir throws: staging or signing an
// empty CLI must never pass silently.
export function runtimeFiles(hooksDir) {
  return readdirSync(hooksDir).filter(isRuntimeFile).sort();
}
