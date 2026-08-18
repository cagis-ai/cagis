import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

async function bootstrap() {
  // SESSION_SECRET is the AES key for connector keys, agent-token reveal, and routing provider
  // keys — and it signs sessions. Refuse to boot in production on the dev default / a weak value;
  // warn loudly otherwise. (One leak compromises every secret class, so this must be strong.)
  const sec = process.env.SESSION_SECRET || "";
  const weak = !sec || sec === "cagis-dev-secret" || sec.length < 16;
  if (process.env.NODE_ENV === "production" && weak) {
    console.error("FATAL: SESSION_SECRET is unset/weak in production — set a strong random value (it encrypts secrets at rest + signs sessions).");
    process.exit(1);
  }
  if (weak) console.warn("[cagis] WARNING: SESSION_SECRET is the dev default/weak — set a strong secret before production.");

  const app = await NestFactory.create(AppModule, { cors: true });
  const port = Number(process.env.API_PORT) || 4000;
  await app.listen(port, "127.0.0.1");

  // HTTP socket tuning for running behind nginx. (The long-poll approval / ask endpoints that
  // originally motivated these were removed with the remote-approval channels; the tuning stays
  // because it still keeps reused upstream connections healthy.)
  //   • requestTimeout — 300s since Node 18 — can reset slow requests (e.g. large OTLP raw-body
  //     ingest). Disable it; leave request duration governed at the application level.
  //   • keepAliveTimeout — 5s default — when below nginx's upstream keepalive, reused connections
  //     get reset and surface as intermittent 502s. Raise it above nginx's, with headersTimeout
  //     just above that (Node requires headersTimeout > keepAliveTimeout).
  const server: any = app.getHttpServer();
  server.requestTimeout = 0;
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 76_000;

  console.log(`[api] listening on http://127.0.0.1:${port}`);
}

bootstrap();
