// ChannelManager: loads per-tenant channels from the DB and routes approvals to
// the right org. Two Slack modes coexist:
//   - manual: tenant pasted bot + app tokens -> a dedicated per-org Socket Mode connection.
//   - oauth:  tenant clicked "Add to Slack" -> bot token only, served by ONE shared
//             platform Socket Mode connection (PlatformSlack), posting with that token.
// Implements the engine's Dispatcher. Teams/Telegram slot in as new types later.

import { SlackConnection } from "./slack.ts";
import { PlatformSlack } from "./platform-slack.ts";
import * as Channels from "../db/channels.ts";
import type { ApprovalRequest, Decision } from "../types.ts";
import type { Dispatcher } from "../engine.ts";
import type { SlackOAuthConfig } from "../config.ts";
import { log } from "../logger.ts";

type ResolveFn = (id: string, outcome: Decision) => boolean;

export class ChannelManager implements Dispatcher {
  private resolveFn: ResolveFn;
  private oauthCfg?: SlackOAuthConfig;
  private platform: PlatformSlack | null = null;
  private manualConns = new Map<string, { conn: SlackConnection; orgId: string }>(); // channelId -> conn
  private oauthByOrg = new Map<string, string>(); // orgId -> bot token

  constructor(resolveFn: ResolveFn, oauthCfg?: SlackOAuthConfig) {
    this.resolveFn = resolveFn;
    this.oauthCfg = oauthCfg;
  }

  async init(): Promise<void> {
    if (this.oauthCfg) this.platform = new PlatformSlack(this.oauthCfg.platformAppToken, this.resolveFn);
    for (const row of await Channels.listEnabled()) {
      try {
        await this.register(row);
      } catch (e) {
        log.error(`channel ${row.id}: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (this.platform && this.platform.hasTeams()) await this.platform.ensureStarted();
    log.info(`channels: ${this.manualConns.size} socket connection(s), ${this.oauthByOrg.size} oauth org(s)`);
  }

  private async register(row: Channels.Channel): Promise<void> {
    if (row.type !== "slack") {
      log.warn(`channel ${row.id}: type '${row.type}' not supported yet`);
      return;
    }
    const cfg: any = row.config || {};
    if (cfg.auth_type === "oauth" && cfg.bot_token) {
      this.oauthByOrg.set(row.org_id, cfg.bot_token);
      this.platform?.addTeam(cfg.team_id, cfg.bot_token);
      log.info(`channels: oauth slack registered for org ${row.org_id}`);
    } else if (cfg.bot_token && cfg.app_token) {
      const conn = new SlackConnection(cfg.bot_token, cfg.app_token, this.resolveFn);
      await conn.start();
      this.manualConns.set(row.id, { conn, orgId: row.org_id });
      log.info(`channels: manual slack connected for org ${row.org_id}`);
    } else {
      log.warn(`channel ${row.id}: incomplete config`);
    }
  }

  async reloadOrg(orgId: string): Promise<void> {
    for (const [cid, e] of [...this.manualConns]) {
      if (e.orgId === orgId) {
        await e.conn.stop();
        this.manualConns.delete(cid);
      }
    }
    const tok = this.oauthByOrg.get(orgId);
    if (tok) {
      this.platform?.removeTeamByToken(tok);
      this.oauthByOrg.delete(orgId);
    }
    for (const row of await Channels.listByOrg(orgId)) {
      if (row.enabled) {
        try {
          await this.register(row);
        } catch (e) {
          log.error(`reload channel ${row.id}: ${e instanceof Error ? e.message : e}`);
        }
      }
    }
    if (this.platform && this.platform.hasTeams()) await this.platform.ensureStarted();
  }

  /** Live status for the Integrations page. */
  isChannelLive(ch: Channels.Channel): boolean {
    const cfg: any = ch.config || {};
    if (cfg.auth_type === "oauth") return !!(this.platform && this.oauthByOrg.get(ch.org_id));
    return this.manualConns.has(ch.id);
  }

  private connsForOrg(orgId: string | null | undefined): SlackConnection[] {
    if (!orgId) return [];
    const out: SlackConnection[] = [];
    for (const e of this.manualConns.values()) if (e.orgId === orgId) out.push(e.conn);
    return out;
  }

  // ---- Dispatcher ----
  async present(req: ApprovalRequest): Promise<void> {
    const conns = this.connsForOrg(req.orgId);
    if (conns.length) {
      for (const c of conns) await Promise.resolve(c.present(req)).catch((e) => log.error(`present: ${e instanceof Error ? e.message : e}`));
      return;
    }
    const tok = req.orgId ? this.oauthByOrg.get(req.orgId) : null;
    if (tok && this.platform) {
      await Promise.resolve(this.platform.present(req, tok)).catch((e) => log.error(`present(oauth): ${e instanceof Error ? e.message : e}`));
      return;
    }
    log.warn(`no channel for org ${req.orgId}; approval ${req.id} cannot be delivered`);
  }

  async settle(id: string, outcome: Decision): Promise<void> {
    for (const e of this.manualConns.values()) await Promise.resolve(e.conn.settle(id, outcome)).catch(() => {});
    if (this.platform) await Promise.resolve(this.platform.settle(id, outcome)).catch(() => {});
  }

  async notify(orgId: string | null, target: string, text: string): Promise<void> {
    const conns = this.connsForOrg(orgId);
    if (conns.length) {
      for (const c of conns) await Promise.resolve(c.notify(target, text)).catch(() => {});
      return;
    }
    const tok = orgId ? this.oauthByOrg.get(orgId) : null;
    if (tok && this.platform) await Promise.resolve(this.platform.notify(tok, target, text)).catch(() => {});
  }
}
