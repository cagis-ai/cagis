// Per-tenant auto-approval policy: ordered rules (first match wins) + per-org
// default effect and on-timeout behavior (stored on the org record).
import { pool } from "./pool.ts";
import * as Orgs from "./orgs.ts";

export type Effect = "allow" | "deny" | "ask";

export interface Rule {
  id: string;
  org_id: string;
  position: number;
  description: string | null;
  tool_pattern: string | null;
  subject_pattern: string | null;
  max_risk: string | null;
  effect: Effect;
  enabled: boolean;
  created_at: string;
}

const RISK_RANK: Record<string, number> = { low: 0, medium: 1, high: 2 };

export async function listRules(orgId: string): Promise<Rule[]> {
  const { rows } = await pool.query("SELECT * FROM policy_rules WHERE org_id = $1 ORDER BY position, created_at", [orgId]);
  return rows;
}

export async function countRules(orgId: string): Promise<number> {
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM policy_rules WHERE org_id = $1", [orgId]);
  return rows[0].n;
}

export async function createRule(
  orgId: string,
  r: { description?: string; tool_pattern?: string; subject_pattern?: string; max_risk?: string; effect: Effect },
): Promise<void> {
  const { rows } = await pool.query("SELECT coalesce(max(position), 0) + 1 AS p FROM policy_rules WHERE org_id = $1", [orgId]);
  await pool.query(
    `INSERT INTO policy_rules (org_id, position, description, tool_pattern, subject_pattern, max_risk, effect)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [orgId, rows[0].p, r.description || null, r.tool_pattern || null, r.subject_pattern || null, r.max_risk || null, r.effect],
  );
}

export async function deleteRule(orgId: string, id: string): Promise<void> {
  await pool.query("DELETE FROM policy_rules WHERE id = $1 AND org_id = $2", [id, orgId]);
}

export async function toggleRule(orgId: string, id: string): Promise<void> {
  await pool.query("UPDATE policy_rules SET enabled = NOT enabled WHERE id = $1 AND org_id = $2", [id, orgId]);
}

export async function moveRule(orgId: string, id: string, dir: "up" | "down"): Promise<void> {
  const rules = await listRules(orgId);
  const i = rules.findIndex((r) => r.id === id);
  if (i < 0) return;
  const j = dir === "up" ? i - 1 : i + 1;
  if (j < 0 || j >= rules.length) return;
  await pool.query("UPDATE policy_rules SET position = $2 WHERE id = $1", [rules[i].id, rules[j].position]);
  await pool.query("UPDATE policy_rules SET position = $2 WHERE id = $1", [rules[j].id, rules[i].position]);
}

export async function getDefaultEffect(orgId: string): Promise<Effect> {
  const o = await Orgs.get(orgId);
  return (o?.default_effect as Effect) || "ask";
}

export async function getOnTimeout(orgId: string): Promise<"allow" | "deny" | "ask"> {
  const o = await Orgs.get(orgId);
  return o?.on_timeout === "allow" ? "allow" : o?.on_timeout === "ask" ? "ask" : "deny";
}

export async function setDefaultEffect(orgId: string, effect: Effect): Promise<void> {
  await Orgs.setDefaultEffect(orgId, effect);
}

export async function setOnTimeout(orgId: string, value: "allow" | "deny" | "ask"): Promise<void> {
  await Orgs.setOnTimeout(orgId, value);
}

function ruleMatches(rule: Rule, toolName: string, subject: string, risk: string): boolean {
  if (!rule.enabled) return false;
  if (rule.tool_pattern) {
    try {
      if (!new RegExp(rule.tool_pattern).test(toolName)) return false;
    } catch {
      return false;
    }
  }
  if (rule.subject_pattern) {
    try {
      if (!new RegExp(rule.subject_pattern).test(subject)) return false;
    } catch {
      return false;
    }
  }
  if (rule.max_risk) {
    const rr = RISK_RANK[risk] ?? 1;
    const mr = RISK_RANK[rule.max_risk] ?? 2;
    if (rr > mr) return false;
  }
  return true;
}

export async function evaluate(
  orgId: string,
  toolName: string,
  subject: string,
  risk: string,
): Promise<{ effect: Effect; rule?: Rule }> {
  for (const rule of await listRules(orgId)) {
    if (ruleMatches(rule, toolName, subject, risk)) return { effect: rule.effect, rule };
  }
  return { effect: await getDefaultEffect(orgId) };
}
