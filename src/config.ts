// Loads and validates configuration from environment variables.

export interface SlackConfig {
  botToken: string;
  appToken: string;
}

// Platform-level Slack OAuth (one distributed app, installed into many tenant
// workspaces). Optional — if unset, only manual token paste is available.
export interface SlackOAuthConfig {
  clientId: string;
  clientSecret: string;
  platformAppToken: string; // app-level (xapp-) token for the shared socket
  scopes: string;
}

export interface BrokerConfig {
  host: string;
  port: number;
  publicUrl: string;
  databaseUrl: string;
  sessionSecret: string;
  bootstrapAdminUsername?: string;
  bootstrapAdminPassword?: string;
  defaultTimeoutMs: number;
  minTimeoutMs: number;
  maxTimeoutMs: number;
  slack?: SlackConfig;
  slackOAuth?: SlackOAuthConfig;
}

function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

export function loadConfig(): BrokerConfig {
  const env = process.env;

  let slack: SlackConfig | undefined;
  if (env.SLACK_BOT_TOKEN && env.SLACK_APP_TOKEN) {
    slack = { botToken: env.SLACK_BOT_TOKEN, appToken: env.SLACK_APP_TOKEN };
  }

  let slackOAuth: SlackOAuthConfig | undefined;
  if (env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET && env.SLACK_PLATFORM_APP_TOKEN) {
    slackOAuth = {
      clientId: env.SLACK_CLIENT_ID,
      clientSecret: env.SLACK_CLIENT_SECRET,
      platformAppToken: env.SLACK_PLATFORM_APP_TOKEN,
      scopes: env.SLACK_OAUTH_SCOPES || "chat:write,im:write,users:read",
    };
  }

  const port = num(env.BROKER_PORT, 8787);
  return {
    host: env.BROKER_HOST || "0.0.0.0",
    port,
    publicUrl: env.PUBLIC_URL || `http://localhost:${port}`,
    databaseUrl: required("DATABASE_URL"),
    sessionSecret: required("SESSION_SECRET"),
    bootstrapAdminUsername: env.BOOTSTRAP_ADMIN_USERNAME || undefined,
    bootstrapAdminPassword: env.BOOTSTRAP_ADMIN_PASSWORD || undefined,
    defaultTimeoutMs: num(env.DEFAULT_TIMEOUT_MS, 280_000),
    minTimeoutMs: num(env.MIN_TIMEOUT_MS, 5_000),
    maxTimeoutMs: num(env.MAX_TIMEOUT_MS, 1_800_000),
    slack,
    slackOAuth,
  };
}
