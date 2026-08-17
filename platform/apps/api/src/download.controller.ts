import { Controller, Get, NotFoundException, Param, Res } from "@nestjs/common";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Public download of the bootstrap hook scripts (no secrets in them — the agent token lives in the
// user's settings.json). Lets the legacy "curl the hook" setup fetch a hook. The scripts are the
// canonical plugin copies in plugin/hooks/ — root hooks/ was removed to end detector drift (see
// scripts/detectors-parity.test.mjs).
@Controller("download")
export class DownloadController {
  @Get(":file")
  serve(@Param("file") file: string, @Res() res: any) {
    // v2 approval hook only — the v1 claude-approval-hook.mjs is retired (superseded by v2; no
    // current flow uses it and it isn't in the canonical plugin/hooks/ source).
    // Only the single multi-call entrypoint is downloadable; it is invoked as `aireins-bin.mjs hook
    // <name>`. The individual hook modules no longer self-execute, so serving them raw would hand out
    // an inert (fail-open) gate. (claude-notify-hook / aireins-ask-mcp were removed in the refocus.)
    const allowed = ["aireins-bin.mjs"];
    if (!allowed.includes(file)) throw new NotFoundException();
    const path = join(hooksDir(), file);
    if (!existsSync(path)) throw new NotFoundException();
    res.setHeader("content-type", "text/javascript; charset=utf-8");
    res.send(readFileSync(path, "utf8"));
  }
}

// Directory the hook scripts are served from. An explicit HOOKS_DIR still wins, but ONLY if it
// exists — so a value left over from the old root-hooks/ layout (e.g. /srv/AIReins/hooks, now
// deleted) can't 404 the endpoint; we fall back to the repo's plugin/hooks/. Walking up from
// __dirname finds plugin/hooks/ regardless of src-vs-dist build depth.
function hooksDir(): string {
  const env = process.env.HOOKS_DIR;
  if (env && existsSync(env)) return env;
  let d = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = join(d, "plugin", "hooks");
    if (existsSync(candidate)) return candidate;
    d = dirname(d);
  }
  return join(__dirname, "..", "..", "..", "..", "plugin", "hooks");
}
