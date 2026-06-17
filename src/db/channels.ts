// Channel repository: per-tenant delivery channel configs (Slack, later Teams/Telegram).
import { pool } from "./pool.ts";

export type ChannelType = "slack" | "teams" | "telegram";

export interface Channel {
  id: string;
  org_id: string;
  type: ChannelType;
  config: Record<string, any>;
  enabled: boolean;
  created_at: string;
}

export async function listEnabled(): Promise<Channel[]> {
  const { rows } = await pool.query("SELECT * FROM channels WHERE enabled = TRUE");
  return rows;
}

export async function listByOrg(orgId: string): Promise<Channel[]> {
  const { rows } = await pool.query("SELECT * FROM channels WHERE org_id = $1 ORDER BY created_at", [orgId]);
  return rows;
}

export async function get(id: string): Promise<Channel | null> {
  const { rows } = await pool.query("SELECT * FROM channels WHERE id = $1", [id]);
  return rows[0] || null;
}

export async function getSlack(orgId: string): Promise<Channel | null> {
  const { rows } = await pool.query("SELECT * FROM channels WHERE org_id = $1 AND type = 'slack' LIMIT 1", [orgId]);
  return rows[0] || null;
}

/** One Slack config per org for now: create or update it. */
export async function upsertSlack(orgId: string, botToken: string, appToken: string): Promise<Channel> {
  const cfg = JSON.stringify({ bot_token: botToken, app_token: appToken });
  const existing = await getSlack(orgId);
  if (existing) {
    const { rows } = await pool.query("UPDATE channels SET config = $2, enabled = TRUE WHERE id = $1 RETURNING *", [existing.id, cfg]);
    return rows[0];
  }
  const { rows } = await pool.query("INSERT INTO channels (org_id, type, config) VALUES ($1, 'slack', $2) RETURNING *", [orgId, cfg]);
  return rows[0];
}

/** Store an OAuth-acquired bot token for an org's Slack (one per org). */
export async function upsertOAuth(orgId: string, botToken: string, teamId: string, teamName: string): Promise<Channel> {
  const cfg = JSON.stringify({ auth_type: "oauth", bot_token: botToken, team_id: teamId, team_name: teamName });
  const existing = await getSlack(orgId);
  if (existing) {
    const { rows } = await pool.query("UPDATE channels SET config = $2, enabled = TRUE WHERE id = $1 RETURNING *", [existing.id, cfg]);
    return rows[0];
  }
  const { rows } = await pool.query("INSERT INTO channels (org_id, type, config) VALUES ($1, 'slack', $2) RETURNING *", [orgId, cfg]);
  return rows[0];
}

export async function setEnabled(id: string, enabled: boolean): Promise<void> {
  await pool.query("UPDATE channels SET enabled = $2 WHERE id = $1", [id, enabled]);
}

export async function deleteChannel(id: string): Promise<void> {
  await pool.query("DELETE FROM channels WHERE id = $1", [id]);
}
