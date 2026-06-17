// Entry point: migrate -> ensure default org + backfill -> bootstrap super admin
// -> seed default Slack channel from .env -> channel manager -> server.

import { loadConfig, type BrokerConfig } from "./config.ts";
import { ApprovalEngine } from "./engine.ts";
import { ChannelManager } from "./channels/manager.ts";
import { startServer } from "./server.ts";
import { migrate } from "./db/migrate.ts";
import * as Orgs from "./db/orgs.ts";
import * as Users from "./db/users.ts";
import * as Channels from "./db/channels.ts";
import { pool } from "./db/pool.ts";
import { log } from "./logger.ts";

async function bootstrapSuperAdmin(cfg: BrokerConfig, orgId: string): Promise<void> {
  if (!cfg.bootstrapAdminUsername || !cfg.bootstrapAdminPassword) return;
  if ((await Users.countUsers()) === 0) {
    await Users.createUser({
      username: cfg.bootstrapAdminUsername,
      password: cfg.bootstrapAdminPassword,
      role: "super_admin",
      orgId,
    });
    log.info(`bootstrap: created super admin '${cfg.bootstrapAdminUsername}'`);
  } else {
    await Users.ensureSuperAdmin(cfg.bootstrapAdminUsername, orgId);
  }
}

async function main(): Promise<void> {
  const cfg = loadConfig();

  await migrate();

  const org = await Orgs.ensureDefault("AstroLabs");
  await pool.query("UPDATE users SET org_id = $1 WHERE org_id IS NULL", [org.id]);
  await pool.query("UPDATE policy_rules SET org_id = $1 WHERE org_id IS NULL", [org.id]);
  await pool.query("UPDATE approvals SET org_id = $1 WHERE org_id IS NULL", [org.id]);
  await bootstrapSuperAdmin(cfg, org.id);

  // One-time: seed the default org's Slack channel from legacy .env tokens.
  if (cfg.slack && (await Channels.listByOrg(org.id)).length === 0) {
    await Channels.upsertSlack(org.id, cfg.slack.botToken, cfg.slack.appToken);
    log.info("channels: seeded AstroLabs Slack from .env");
  }

  const engine = new ApprovalEngine();
  const manager = new ChannelManager((id, outcome) => engine.resolve(id, outcome), cfg.slackOAuth);
  engine.setDispatcher(manager);
  await manager.init();

  startServer(cfg, engine, manager);
  log.info("AiActions ready");
}

main().catch((e) => {
  log.error(`fatal: ${e instanceof Error ? e.stack || e.message : String(e)}`);
  process.exit(1);
});
