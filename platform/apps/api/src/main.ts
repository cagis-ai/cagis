import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/sequelize";
import { ExpressAdapter, type NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module";
import { ensureDevAdmin } from "./dev-admin";
import { ensureSuperAdmin } from "./ensure-superadmin";

// Log verbosity. CAGIS_DEBUG=1 turns on Nest debug+verbose + request logging + SQL logging (see
// app.module). LOG_LEVEL can also pick an explicit Nest level set. Default is the normal log/warn/error.
const DEBUG = process.env.CAGIS_DEBUG === "1";
const LOG_LEVELS: any = process.env.LOG_LEVEL
  ? process.env.LOG_LEVEL.split(",").map((s) => s.trim()).filter(Boolean)
  : DEBUG
    ? ["error", "warn", "log", "debug", "verbose"]
    : ["error", "warn", "log"];

// Build the fully-configured Nest app WITHOUT listening — the shared setup (secret gate, body parsers,
// optional DB_SYNC). bootstrap() (prod) and the integration-test harness both call this, so tests
// exercise the exact prod wiring. Exported for tests; kept side-effect-free beyond app construction.
export async function createApp(): Promise<NestExpressApplication> {
  // SESSION_SECRET is the AES key for connector keys, agent-token reveal, and routing provider
  // keys — and it signs sessions. Refuse to boot in production on the dev default / a weak value;
  // warn loudly otherwise. (One leak compromises every secret class, so this must be strong.)
  const sec = process.env.SESSION_SECRET || "";
  const weak = !sec || sec === "cagis-dev-secret" || sec.length < 16;
  // Fail CLOSED on a weak/default secret UNLESS this is an explicit dev/test run (CAGIS_DEV=1 or
  // NODE_ENV=test). Do NOT gate this on NODE_ENV===production: a deploy that simply forgets to set
  // NODE_ENV would otherwise boot silently on the dev key, making every JWT AND the tamper-evident
  // audit chain forgeable. Local dev opts in with CAGIS_DEV=1.
  if (weak) {
    const devOptIn = process.env.CAGIS_DEV === "1" || process.env.NODE_ENV === "test";
    if (!devOptIn) {
      console.error("FATAL: SESSION_SECRET is unset/weak — set a strong random value (>=16 chars; it encrypts secrets at rest, signs sessions, and keys the audit chain). Local dev only: set CAGIS_DEV=1 to allow a weak secret.");
      process.exit(1);
    }
    console.warn("[cagis] WARNING: weak SESSION_SECRET permitted because CAGIS_DEV=1/test — never do this outside local dev.");
  }

  // Register body parsers manually so the large limit is SCOPED to the SAML ACS route only (a signed
  // SAMLResponse with a big cert/attribute set can exceed 100kb) — the rest of the app keeps the small
  // default so no other (unauthenticated) route buffers oversized bodies.
  // Pass the ExpressAdapter EXPLICITLY (rather than letting Nest self-resolve the default HTTP driver).
  // In an npm-workspace layout @nestjs/core can get hoisted to the workspace root while platform-express
  // stays nested under this app, and core's own `require('@nestjs/platform-express')` then fails with
  // "No driver (HTTP) has been selected". Resolving the adapter here (from THIS package) is hoist-proof
  // and identical to the default in behaviour.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, new ExpressAdapter(), { cors: true, bodyParser: false, logger: LOG_LEVELS });
  const { json, urlencoded } = require("express");
  // Request logging (debug only): method, path, status, and duration — NEVER bodies/headers, so no
  // secrets/PII leak into the log. Off unless CAGIS_DEBUG=1.
  if (DEBUG) {
    app.use((req: any, res: any, next: any) => {
      const t = Date.now();
      res.on("finish", () => console.debug(`[req] ${req.method} ${req.originalUrl || req.url} → ${res.statusCode} ${Date.now() - t}ms`));
      next();
    });
  }
  app.use("/auth/saml/acs", urlencoded({ extended: true, limit: "2mb" })); // mounted first → wins for ACS
  // Raw-body OTLP audit ingest (/v1/otlp/v1/logs|metrics): Claude Code exports the FULL Anthropic API
  // request/response bodies here, which are routinely >100KB and often >1MB. Mounted BEFORE the global
  // parser so it wins for this path (same pattern as ACS above) — otherwise every real body 413s in
  // middleware before reaching the handler and Forensic Review stays empty. Kept BOUNDED (not unbounded):
  // this parser runs before the agent-token guard, and otlpLogs already slices each record to 1MB and caps
  // 200 records, so 8mb is generous headroom without opening a memory-DoS. nginx must allow at least this
  // (client_max_body_size) so express, not nginx, is the effective bound. See platform/deploy/nginx/cagis.conf.
  app.use("/v1/otlp", json({ limit: "8mb" }));
  app.use(json({ limit: "100kb" }));                                        // global defaults (match Nest's)
  app.use(urlencoded({ extended: true, limit: "100kb" }));
  // Fresh-DB bootstrap (local/compose): create the schema from the models before serving. Gated by
  // DB_SYNC=1 — production leaves it unset and applies deploy/migrate.sql instead. Done here explicitly
  // (not via the forRoot `synchronize` flag, which doesn't reliably trigger a sync on boot).
  if (process.env.DB_SYNC === "1") {
    const sequelize: any = app.get(getConnectionToken());
    await sequelize.sync();
    console.log("[api] DB_SYNC=1 → schema synchronized from models");
  }
  return app;
}

// Where the API listens. Default :8091 — the port every doc, script, nginx config and the web's
// NEXT_PUBLIC_API_URL default point at. A malformed API_PORT falls back to it rather than binding
// somewhere nothing reaches. Bind loopback by default (single-host systemd deploy: nginx proxies from
// the same host); in containers set API_HOST=0.0.0.0 so sibling services can reach it by DNS.
export function listenAddress(env: NodeJS.ProcessEnv = process.env): { port: number; host: string } {
  const raw = String(env.API_PORT ?? "").trim();
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const port = n >= 1 && n <= 65535 ? n : 8091;
  return { port, host: env.API_HOST || "127.0.0.1" };
}

async function bootstrap() {
  const app = await createApp();
  const { port, host } = listenAddress();
  await app.listen(port, host);

  // HTTP socket tuning for running behind nginx. (The long-poll approval / ask endpoints that
  // originally motivated these were removed with the remote-approval channels; the tuning stays
  // because it still keeps reused upstream connections healthy.)
  //   • requestTimeout — bounded at 300s (matches nginx's /cagis/api proxy_read_timeout, which covers
  //     the longest legitimate request, an audit-chain verify on a large history). NOT 0/disabled: an
  //     unbounded request timeout on public endpoints (e.g. the SAML ACS) is a slow-request DoS lever.
  //   • keepAliveTimeout — 5s default — when below nginx's upstream keepalive, reused connections
  //     get reset and surface as intermittent 502s. Raise it above nginx's, with headersTimeout
  //     just above that (Node requires headersTimeout > keepAliveTimeout).
  const server: any = app.getHttpServer();
  server.requestTimeout = 300_000;
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 76_000;

  console.log(`[api] listening on http://${host}:${port}`);
  // Boot summary — always safe (no secrets): env, flags, and who can log in.
  console.log(`[api] boot: env=${process.env.NODE_ENV || "development"} debug=${DEBUG} dbSync=${process.env.DB_SYNC === "1"} devAdmin=${process.env.CAGIS_DEV_PRINT_ADMIN === "1"}`);
  try {
    const seq: any = app.get(getConnectionToken());
    const { QueryTypes } = require("sequelize");
    const admins: any[] = await seq.query("SELECT username, role FROM users WHERE role IN ('super_admin','tenant_admin') ORDER BY role", { type: QueryTypes.SELECT });
    if (admins.length) console.log(`[api] admin accounts: ${admins.map((a) => `${a.username} (${a.role})`).join(", ")}`);
  } catch { /* DB not ready / no users yet — ignore */ }

  // DEV-ONLY: print a usable admin username+password to the log (gated + prod-disabled). See dev-admin.ts.
  await ensureDevAdmin(app);
  // Platform super-admin: create ONCE, print its stable login on every boot (gated by CAGIS_SUPERADMIN=1).
  await ensureSuperAdmin(app);
}

// Only auto-boot when run as the entrypoint (`node dist/main.js`). Importing this module (e.g. the
// integration-test harness importing createApp) must NOT start a listener.
if (require.main === module) bootstrap();
