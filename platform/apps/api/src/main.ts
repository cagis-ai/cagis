import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { cors: true });
  const port = Number(process.env.API_PORT) || 4000;
  await app.listen(port, "127.0.0.1");

  // The approval / ask endpoints long-poll: they hold the HTTP response open for up to the
  // escalation-ladder window (app-capped at 600s). Two Node HTTP defaults sabotage that:
  //   • requestTimeout — 300s since Node 18 — resets the socket mid-poll (the ~305s cut we
  //     measured). Disable it; the application-level timeoutMs (≤600s) governs instead.
  //   • keepAliveTimeout — 5s — when below nginx's upstream keepalive, reused connections get
  //     reset and surface as intermittent 502s. Raise it above nginx's, with headersTimeout
  //     just above that (Node requires headersTimeout > keepAliveTimeout).
  const server: any = app.getHttpServer();
  server.requestTimeout = 0;
  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 76_000;

  console.log(`[api] listening on http://127.0.0.1:${port}`);
}

bootstrap();
