// Org (tenant) repository.
import { pool } from "./pool.ts";

export interface Org {
  id: string;
  name: string;
  slug: string;
  default_effect: string;
  on_timeout: string;
  created_at: string;
  user_count?: number;
}

function slugify(s: string): string {
  return (
    String(s)
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "org"
  );
}

export async function count(): Promise<number> {
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM orgs");
  return rows[0].n;
}

export async function list(): Promise<Org[]> {
  const { rows } = await pool.query(
    `SELECT o.*, (SELECT count(*)::int FROM users u WHERE u.org_id = o.id) AS user_count
     FROM orgs o ORDER BY o.created_at`,
  );
  return rows;
}

export async function get(id: string): Promise<Org | null> {
  const { rows } = await pool.query("SELECT * FROM orgs WHERE id = $1", [id]);
  return rows[0] || null;
}

export async function create(name: string): Promise<Org> {
  const base = slugify(name);
  let slug = base;
  let i = 1;
  while (true) {
    const { rows } = await pool.query("SELECT 1 FROM orgs WHERE slug = $1", [slug]);
    if (!rows[0]) break;
    i++;
    slug = `${base}-${i}`;
  }
  const { rows } = await pool.query("INSERT INTO orgs (name, slug) VALUES ($1, $2) RETURNING *", [name.trim(), slug]);
  return rows[0];
}

export async function ensureDefault(name: string): Promise<Org> {
  if ((await count()) === 0) return create(name);
  return (await list())[0];
}

export async function deleteOrg(id: string): Promise<void> {
  await pool.query("DELETE FROM orgs WHERE id = $1", [id]);
}

export async function setDefaultEffect(orgId: string, effect: string): Promise<void> {
  await pool.query("UPDATE orgs SET default_effect = $2 WHERE id = $1", [orgId, effect]);
}

export async function setOnTimeout(orgId: string, value: string): Promise<void> {
  await pool.query("UPDATE orgs SET on_timeout = $2 WHERE id = $1", [orgId, value]);
}
