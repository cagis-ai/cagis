// User repository: accounts, roles, org membership, agent tokens.
import { pool } from "./pool.ts";
import { hashPassword, verifyPassword, generateToken, hashToken } from "../auth.ts";

export type Role = "super_admin" | "tenant_admin" | "member";

export interface User {
  id: string;
  username: string;
  email: string | null;
  role: Role;
  org_id: string | null;
  org_name: string | null;
  slack_user_id: string | null;
  has_token: boolean;
  created_at: string;
}

function rowToUser(r: any): User {
  return {
    id: r.id,
    username: r.username,
    email: r.email,
    role: r.role,
    org_id: r.org_id,
    org_name: r.org_name ?? null,
    slack_user_id: r.slack_user_id,
    has_token: !!r.api_token_hash,
    created_at: r.created_at,
  };
}

const SELECT = "SELECT u.*, o.name AS org_name FROM users u LEFT JOIN orgs o ON o.id = u.org_id";

export async function countUsers(): Promise<number> {
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM users");
  return rows[0].n;
}

export async function createUser(opts: {
  username: string;
  password: string;
  email?: string;
  role?: Role;
  orgId?: string | null;
}): Promise<User> {
  const { rows } = await pool.query(
    `INSERT INTO users (username, email, password_hash, role, org_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [opts.username.trim(), opts.email ?? null, hashPassword(opts.password), opts.role ?? "member", opts.orgId ?? null],
  );
  return (await getUser(rows[0].id))!;
}

export async function authenticate(username: string, password: string): Promise<User | null> {
  const { rows } = await pool.query(`${SELECT} WHERE u.username = $1`, [username.trim()]);
  if (!rows[0] || !verifyPassword(password, rows[0].password_hash)) return null;
  return rowToUser(rows[0]);
}

export async function getUser(id: string): Promise<User | null> {
  const { rows } = await pool.query(`${SELECT} WHERE u.id = $1`, [id]);
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function findByToken(token: string): Promise<User | null> {
  if (!token) return null;
  const { rows } = await pool.query(`${SELECT} WHERE u.api_token_hash = $1`, [hashToken(token)]);
  return rows[0] ? rowToUser(rows[0]) : null;
}

export async function listByOrg(orgId: string): Promise<User[]> {
  const { rows } = await pool.query(`${SELECT} WHERE u.org_id = $1 ORDER BY u.created_at`, [orgId]);
  return rows.map(rowToUser);
}

export async function listAll(): Promise<User[]> {
  const { rows } = await pool.query(`${SELECT} ORDER BY o.name NULLS FIRST, u.created_at`);
  return rows.map(rowToUser);
}

export async function setSlackUserId(id: string, slackUserId: string): Promise<void> {
  await pool.query("UPDATE users SET slack_user_id = $2 WHERE id = $1", [id, slackUserId.trim() || null]);
}

export async function rotateToken(id: string): Promise<string> {
  const token = generateToken();
  await pool.query("UPDATE users SET api_token_hash = $2 WHERE id = $1", [id, hashToken(token)]);
  return token;
}

export async function updateUser(id: string, opts: { email?: string; role?: Role; password?: string }): Promise<void> {
  if (opts.email !== undefined) await pool.query("UPDATE users SET email = $2 WHERE id = $1", [id, opts.email || null]);
  if (opts.role) await pool.query("UPDATE users SET role = $2 WHERE id = $1", [id, opts.role]);
  if (opts.password) await pool.query("UPDATE users SET password_hash = $2 WHERE id = $1", [id, hashPassword(opts.password)]);
}

export async function deleteUser(id: string): Promise<void> {
  await pool.query("DELETE FROM users WHERE id = $1", [id]);
}

/** One-time: promote the bootstrap admin to super_admin and place them in an org. */
export async function ensureSuperAdmin(username: string, orgId: string): Promise<void> {
  await pool.query("UPDATE users SET role = 'super_admin', org_id = COALESCE(org_id, $2) WHERE username = $1", [username, orgId]);
}
