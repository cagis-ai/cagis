import { Controller, Get, NotFoundException, Param, Res } from "@nestjs/common";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Public download of the hook scripts (no secrets in them — the agent token lives in
// the user's settings.json). Lets My Agent's "Step 1" curl fetch the hook.
@Controller("download")
export class DownloadController {
  @Get(":file")
  serve(@Param("file") file: string, @Res() res: any) {
    const allowed = ["claude-approval-hook-v2.mjs", "claude-approval-hook.mjs", "claude-notify-hook.mjs", "aiactions-ask-mcp.mjs"];
    if (!allowed.includes(file)) throw new NotFoundException();
    const dir = process.env.HOOKS_DIR || join(__dirname, "..", "..", "..", "..", "hooks");
    const path = join(dir, file);
    if (!existsSync(path)) throw new NotFoundException();
    res.setHeader("content-type", "text/javascript; charset=utf-8");
    res.send(readFileSync(path, "utf8"));
  }
}
