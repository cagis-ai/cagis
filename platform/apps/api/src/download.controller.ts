import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Res,
  ServiceUnavailableException,
} from "@nestjs/common";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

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
    // Only the single multi-call entrypoint is downloadable; it is invoked as `cagis-bin.mjs hook
    // <name>`. The individual hook modules no longer self-execute, so serving them raw would hand out
    // an inert (fail-open) gate. (claude-notify-hook / cagis-ask-mcp were removed in the refocus.)
    const allowed = ["cagis-bin.mjs"];
    if (!allowed.includes(file)) throw new NotFoundException();
    const path = join(hooksDir(), file);
    if (!existsSync(path)) throw new NotFoundException();
    res.setHeader("content-type", "text/javascript; charset=utf-8");
    res.send(readFileSync(path, "utf8"));
  }
}

// Directory the hook scripts are served from. An explicit HOOKS_DIR still wins, but ONLY if it
// exists — so a value left over from the old root-hooks/ layout (e.g. /srv/CAGIS/hooks, now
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

// Public release assets served from THIS server, so `install.sh` can fetch the `cagis` runtime from
// your own host (--url → <url>/downloads) instead of a GitHub Release. That keeps the repo PRIVATE
// while the runtime bundle is publicly downloadable — the whole point of "only the binaries public".
//
// Default asset: the Node runtime bundle `cagis-cli.tar.gz`, built here byte-compatibly with
// .github/workflows/release-binary.yml (`tar -czf … -C plugin hooks .claude-plugin`) so it always
// matches the DEPLOYED version. The Dockerfile prebuilds it into /app/downloads; anywhere it's absent
// (local dev) we build it on the fly from the shipped plugin/ and memoize.
//
// Compiled, no-Node binaries (cagis-<os>-<arch>, ~60–90 MB each) are only served when explicitly
// dropped into the downloads dir — they are NOT baked by default (they'd bloat the image ~300 MB, and
// every Claude Code endpoint already ships Node, which the bundle needs). To serve them too, place the
// release binaries + their .sha256 files in CAGIS_DOWNLOADS_DIR.
@Controller("downloads")
export class ReleaseAssetsController {
  @Get(":name")
  serve(@Param("name") name: string, @Res() res: any) {
    // Strict name: no slashes, no traversal — the regex already forbids `/`, `..` is belt-and-braces.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes(".."))
      throw new NotFoundException();

    const BUNDLE = "cagis-cli.tar.gz";
    const isBundle = name === BUNDLE;
    const isBundleSha = name === `${BUNDLE}.sha256`;
    const isCompiled = /^cagis-(linux|darwin|win32)-(x64|arm64)(\.sha256)?$/.test(name);
    if (!isBundle && !isBundleSha && !isCompiled) throw new NotFoundException();

    // 1) Serve a prebuilt/dropped-in asset from the downloads dir (the Dockerfile bakes the bundle
    //    there; compiled binaries live here too when opted in). Only trust the bundle pair when BOTH
    //    the tarball and its .sha256 are present, so a half-populated dir can't hand out a mismatch.
    const dir = downloadsDir();
    if (dir) {
      const target = resolve(dir, name);
      // Containment guard (defense-in-depth behind the :name regex): the resolved path must stay
      // under the downloads dir. The regex already forbids `/` and `..`, so this keeps holding even
      // if the name rule is ever loosened.
      const inside = target.startsWith(resolve(dir) + sep);
      if (inside && existsSync(target) && statSync(target).isFile()) {
        const pairOk = isBundle
          ? existsSync(resolve(dir, `${BUNDLE}.sha256`))
          : isBundleSha
            ? existsSync(resolve(dir, BUNDLE))
            : true;
        if (pairOk) return streamFile(target, name, res);
      }
    }

    // 2) Node bundle built on the fly from the shipped plugin/ (dev, or any image where the prebuild
    //    didn't run) — so it always matches THIS deployment's CLI. Compiled binaries are never built
    //    here — only served if present on disk above — so fall through to 404.
    //    NOTE: for multi-replica deploys, rely on the Dockerfile-baked /app/downloads (step 1): all
    //    replicas run one image digest, so the prebuilt bytes+sha are identical everywhere. The
    //    on-the-fly build is per-process (tar embeds mtimes), so a multi-replica deploy WITHOUT the
    //    prebuilt dir could hand a tarball and a .sha256 from different replicas — don't do that.
    if (isBundle || isBundleSha) {
      const b = buildBundle();
      if (isBundleSha) {
        res.setHeader("content-type", "text/plain; charset=utf-8");
        return res.send(`${b.sha}  ${BUNDLE}\n`); // `sha256sum`-style; install.sh reads field 1
      }
      res.setHeader("content-type", "application/gzip");
      res.setHeader("content-disposition", `attachment; filename="${BUNDLE}"`);
      res.setHeader("content-length", String(b.gz.length));
      return res.send(b.gz);
    }
    throw new NotFoundException();
  }
}

function streamFile(path: string, name: string, res: any) {
  const ct = name.endsWith(".sha256")
    ? "text/plain; charset=utf-8"
    : name.endsWith(".tar.gz")
      ? "application/gzip"
      : "application/octet-stream";
  res.setHeader("content-type", ct);
  res.setHeader("content-length", String(statSync(path).size));
  if (!name.endsWith(".sha256"))
    res.setHeader("content-disposition", `attachment; filename="${name}"`);
  createReadStream(path).pipe(res);
}

// Prebuilt release assets dir. CAGIS_DOWNLOADS_DIR wins (only if it exists); otherwise the Dockerfile's
// /app/downloads, found by walking up from the compiled controller (dist is a few levels under /app).
function downloadsDir(): string | null {
  const env = process.env.CAGIS_DOWNLOADS_DIR;
  if (env && existsSync(env)) return env;
  let d = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = join(d, "downloads");
    if (existsSync(candidate)) return candidate;
    d = dirname(d);
  }
  return null;
}

// The `plugin/` root (parent of hooks/). Same walk-up strategy as hooksDir().
function pluginDir(): string {
  const env = process.env.PLUGIN_DIR;
  if (env && existsSync(join(env, "hooks"))) return env;
  let d = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = join(d, "plugin");
    if (existsSync(join(candidate, "hooks"))) return candidate;
    d = dirname(d);
  }
  return join(__dirname, "..", "..", "..", "..", "plugin");
}

// Build the Node runtime bundle once and memoize (bytes + their sha as a matched pair). Same CONTENTS
// and recipe as release-binary.yml's `bundle` job (`tar -czf … -C plugin hooks .claude-plugin`); the
// two are functionally identical, though not byte-identical (different tar/gzip → different mtimes),
// so each tarball is only ever verified against the .sha256 served from the SAME source.
let bundleCache: { gz: Buffer; sha: string } | null = null;
function buildBundle(): { gz: Buffer; sha: string } {
  if (bundleCache) return bundleCache;
  const p = pluginDir();
  if (!existsSync(join(p, "hooks")) || !existsSync(join(p, ".claude-plugin")))
    throw new ServiceUnavailableException("CLI sources not found; cannot build the runtime bundle.");
  // Stream the gzip to stdout (no temp file to leak) and capture the bytes. `-f -` = stdout; the
  // bundle is tiny (~85 KB) so the buffer cap is generous headroom.
  let gz: Buffer;
  try {
    gz = execFileSync("tar", ["-czf", "-", "-C", p, "hooks", ".claude-plugin"], {
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    throw new ServiceUnavailableException("could not build the runtime bundle (tar unavailable).");
  }
  bundleCache = { gz, sha: createHash("sha256").update(gz).digest("hex") };
  return bundleCache;
}
