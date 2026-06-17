// Approvals repository — every request persisted, forming the per-org audit log.
import { pool } from "./pool.ts";
import type { ApprovalRequest, Decision } from "../types.ts";

export async function recordRequest(req: ApprovalRequest, userId: string | null, orgId: string | null): Promise<void> {
  await pool.query(
    `INSERT INTO approvals (id, org_id, user_id, source, tool_name, summary, subject, risk, cwd, session_id, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending')
     ON CONFLICT (id) DO NOTHING`,
    [req.id, orgId, userId, req.source, req.toolName, req.summary, req.subject ?? null, req.risk, req.cwd ?? null, req.sessionId ?? null],
  );
}

export async function recordResolution(id: string, outcome: Decision): Promise<void> {
  await pool.query(
    `UPDATE approvals SET status = $2, decided_by = $3, reason = $4, resolved_at = now() WHERE id = $1`,
    [id, outcome.decision, outcome.by ?? null, outcome.reason ?? null],
  );
}

export interface AuditRow {
  id: string;
  source: string;
  tool_name: string;
  summary: string | null;
  subject: string | null;
  risk: string | null;
  status: string;
  decided_by: string | null;
  created_at: string;
  resolved_at: string | null;
  username?: string | null;
  org_name?: string | null;
}

export async function recentForUser(userId: string, limit = 50): Promise<AuditRow[]> {
  const { rows } = await pool.query("SELECT * FROM approvals WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2", [userId, limit]);
  return rows;
}

export async function recentForOrg(orgId: string, limit = 100): Promise<AuditRow[]> {
  const { rows } = await pool.query(
    `SELECT a.*, u.username FROM approvals a LEFT JOIN users u ON u.id = a.user_id
     WHERE a.org_id = $1 ORDER BY a.created_at DESC LIMIT $2`,
    [orgId, limit],
  );
  return rows;
}

export async function recentAll(limit = 200): Promise<AuditRow[]> {
  const { rows } = await pool.query(
    `SELECT a.*, u.username, o.name AS org_name FROM approvals a
     LEFT JOIN users u ON u.id = a.user_id
     LEFT JOIN orgs o ON o.id = a.org_id
     ORDER BY a.created_at DESC LIMIT $1`,
    [limit],
  );
  return rows;
}
