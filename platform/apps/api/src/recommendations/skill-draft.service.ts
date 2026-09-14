import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Op } from "sequelize";
import { AuditBody, User } from "../models";
import { decryptSecret } from "../common/crypto";

// Recurring-task → skill draft — the Coach's ONE content-reading signal, and the demo of the whole idea:
// "you keep asking for X → here's a skill that does it in one line." It is deliberately narrow and
// privacy-first:
//   • EXPLICIT — only runs when the user asks for it (a button), never in the passive metadata feed.
//   • SELF-SCOPED — reads only the requesting user's OWN recent prompts, from their token; never cross-user.
//   • REDACTED — reads the forensic tier, which is already redacted (secrets→tokens, PII→masked) + encrypted.
//   • IN-PROCESS — clusters with a dependency-free token-Jaccard pass; no LLM, no external call, no key.
// The output is a candidate SKILL.md the user can review + drop into ~/.claude/skills/ (one-click install +
// scheduling land in a later change on the trusted plugin path).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STOP = new Set(["the", "and", "for", "with", "this", "that", "from", "into", "your", "you", "our", "please", "can", "could", "would", "make", "get", "give", "all", "any", "are", "was", "will", "what", "how", "why", "then", "them", "they", "have", "has", "run", "use", "using", "want", "need", "should", "these", "those", "there", "here", "out", "not", "but", "each"]);
const MIN_CLUSTER = 3; // "recurring" = at least 3 similar asks
const SIM = 0.42;      // token-Jaccard threshold to call two prompts "the same task"

type Draft = { slug: string; name: string; description: string; body: string };
type Result =
  | { detected: false; reason: "no-transcripts" | "no-recurring" | "unavailable" }
  | { detected: true; task: { label: string; count: number; sample: string }; draft: Draft };

@Injectable()
export class SkillDraftService {
  constructor(
    @InjectModel(AuditBody) private readonly bodies: typeof AuditBody,
    @InjectModel(User) private readonly users: typeof User,
  ) {}

  async draftForUser(orgId: string, userId: string, daysIn = 30): Promise<Result> {
    const days = Math.min(365, Math.max(1, Number(daysIn) || 30));
    if (!orgId || !UUID_RE.test(String(userId))) return { detected: false, reason: "unavailable" };
    let me: any;
    try {
      me = await this.users.findOne({ where: { id: userId, orgId } as any, attributes: ["id", "username", "email"] });
    } catch { return { detected: false, reason: "unavailable" }; }
    if (!me) return { detected: false, reason: "unavailable" };

    // Read this user's own recent redacted prompts. Bodies key the user by `userEmail`, which stores the
    // username at ingest, so match either. Org-scoped + not-expired by construction.
    let rows: any[] = [];
    try {
      rows = await this.bodies.findAll({
        where: {
          orgId,
          surface: "transcript:request",
          userEmail: { [Op.in]: [me.username, me.email].filter(Boolean) } as any,
          expiresAt: { [Op.gt]: new Date() },
          ts: { [Op.gte]: new Date(Date.now() - days * 86400000) },
        } as any,
        order: [["ts", "DESC"]],
        limit: 300,
      });
    } catch { return { detected: false, reason: "unavailable" }; }
    if (!rows.length) return { detected: false, reason: "no-transcripts" };

    const prompts: string[] = [];
    for (const r of rows) {
      try { const t = decryptSecret((r as any).bodyEncrypted); if (t && t.trim()) prompts.push(t.trim()); } catch { /* skip unreadable */ }
    }
    if (prompts.length < MIN_CLUSTER) return { detected: false, reason: "no-recurring" };

    const cluster = topCluster(prompts);
    if (!cluster || cluster.members.length < MIN_CLUSTER) return { detected: false, reason: "no-recurring" };

    const label = keywords(cluster.tokenCounts, 4).join(" ");
    const sample = representative(cluster.members);
    return { detected: true, task: { label: label || "recurring task", count: cluster.members.length, sample }, draft: buildDraft(label, sample, cluster.members.length, days) };
  }
}

// ---- clustering (pure, dependency-free) --------------------------------------------------------------
function tokenize(text: string): string[] {
  const cleaned = String(text)
    .toLowerCase()
    .replace(/```[\s\S]*?```/g, " ")      // drop fenced code
    .replace(/https?:\/\/\S+/g, " ")       // urls
    .replace(/[\/~][\w./-]+/g, " ")        // paths
    .replace(/[^a-z0-9+#\s-]/g, " ");
  const out: string[] = [];
  for (const w of cleaned.split(/\s+/)) {
    if (w.length < 3 || STOP.has(w) || /^\d+$/.test(w)) continue;
    out.push(w);
  }
  return out;
}
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}
type Cluster = { members: string[]; sets: Set<string>[]; tokenCounts: Map<string, number> };
function topCluster(prompts: string[]): Cluster | null {
  const items = prompts.map((p) => ({ text: p, set: new Set(tokenize(p)) })).filter((x) => x.set.size >= 2);
  const clusters: Cluster[] = [];
  for (const it of items) {
    // join the cluster whose representative (first member) is most similar above the threshold
    let best: Cluster | null = null, bestSim = SIM;
    for (const c of clusters) {
      const sim = jaccard(it.set, c.sets[0]);
      if (sim >= bestSim) { best = c; bestSim = sim; }
    }
    if (best) {
      best.members.push(it.text); best.sets.push(it.set);
      for (const t of it.set) best.tokenCounts.set(t, (best.tokenCounts.get(t) || 0) + 1);
    } else {
      const tc = new Map<string, number>();
      for (const t of it.set) tc.set(t, 1);
      clusters.push({ members: [it.text], sets: [it.set], tokenCounts: tc });
    }
  }
  clusters.sort((a, b) => b.members.length - a.members.length);
  return clusters[0] || null;
}
function keywords(counts: Map<string, number>, n: number): string[] {
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n).map(([w]) => w);
}
// Pick the member closest to the cluster's median length — the least idiosyncratic phrasing.
function representative(members: string[]): string {
  const sorted = [...members].sort((a, b) => a.length - b.length);
  return sorted[Math.floor(sorted.length / 2)].slice(0, 400);
}

// ---- draft (template — no LLM; an LLM upgrade can replace this later) --------------------------------
function slugify(label: string): string {
  const s = label.trim().toLowerCase().replace(/[^a-z0-9\s-]/g, "").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  return s ? `my-${s}` : `my-recurring-task`;
}
function titleCase(label: string): string {
  return label.split(/\s+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || "Recurring Task";
}
function buildDraft(label: string, sample: string, count: number, days: number): Draft {
  const slug = slugify(label);
  const title = titleCase(label);
  const description = `Use this when you want to ${sample.replace(/\s+/g, " ").slice(0, 140)}`.replace(/\s+$/, "");
  const body = `---
name: ${slug}
description: ${description.replace(/\n/g, " ")}
---

# ${title}

You've made this kind of request about ${count} times in the last ${days} days. This skill turns it into a one-line trigger so you don't re-explain it each time.

## When to use
${description}

## What to do
${sample}

---
_Draft generated by CAGIS Coach from ${count} similar requests of your own (redacted). Review and edit before you rely on it, then save it to \`~/.claude/skills/${slug}/SKILL.md\`._
`;
  return { slug, name: slug, description, body };
}
