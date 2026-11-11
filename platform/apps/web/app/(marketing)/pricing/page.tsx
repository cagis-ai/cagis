import type { Metadata } from "next";
import Link from "next/link";
import { Section, Eyebrow, Heading, Lead, CTABand } from "@/components/marketing/sections";
import { cn } from "@/lib/utils";
import { Check, ArrowRight, ShieldCheck, Eye, GitBranch, Wallet, FileCheck2, Boxes, TrendingDown, Activity, Gauge } from "lucide-react";
import { Github } from "@/components/brand/github-icon";

export const metadata: Metadata = {
  title: "Pricing — outcome-driven, not per-seat",
  description:
    "CAGIS.ai is priced on the risk you remove, not headcount. Pay per governed AI agent, with outcomes — leaks prevented, incidents caught, spend attributed — made visible. Team, Business, and outcome-based Enterprise plans.",
  alternates: { canonical: "/pricing" },
  keywords: ["AI security pricing", "outcome-based pricing", "AI governance pricing", "value-based SaaS pricing", "per agent pricing"],
};

const TIERS = [
  {
    name: "Team",
    tagline: "Get AI governance in place — fast.",
    price: "Per governed agent",
    note: "Billed monthly · unlimited users",
    cta: { label: "Start a trial", href: "/contact" },
    highlight: false,
    outcome: "Stop secret leaks and dangerous agent actions from day one.",
    features: [
      "On-device behavioral threat detection — 60+ rules / 12 attack categories, multi-step (cross-call) chain detection, anti-obfuscation (shell-AST) scanning",
      "PII / secret DLP — 12 detectors with reversible, on-device tokenization",
      "Approval policy — allow / ask / deny with per-risk effects; fails closed, even offline",
      "Decision audit trail + risk-scored fleet inventory (devices & AI assets)",
      "Per-agent usage metering + a personal “my usage” view",
      "Session health scoring — first-party, computed from metadata (no content leaves the machine)",
      "Claude Code + Codex — one-command install, zero-dependency binary (macOS + Linux, arm64 / x64)",
      "Agent discovery + governance-coverage check across the fleet",
      "Self-service agent-token management + email support",
    ],
  },
  {
    name: "Business",
    tagline: "Govern, optimize, and prove it — at scale.",
    price: "Per governed agent",
    note: "Volume tiers · unlimited users",
    cta: { label: "Get a quote", href: "/contact" },
    highlight: true,
    outcome: "Cut AI risk and spend across every team, with the ROI on a dashboard.",
    features: [
      "Everything in Team, plus:",
      "Multi-team governance + central Claude Code policy push (MDM) to every machine",
      "Role-based access control (member / admin / super-admin) + per-user capability toggles",
      "Hosted-surface governance for claude.ai & Cowork via the MCP gateway",
      "Cost management — per-agent & per-team metering, gateway-enforced budgets (block / warn), cost-optimization routing with spend-saved tracking",
      "Outcome & adoption analytics — leaks prevented, incidents caught, spend saved, seat utilization, per-developer leaderboard",
      "Session quality scoring + per-developer Coach with deterministic, actionable nudges",
      "ROI & value dashboard — risk removed and hours saved, derived from your own governance data",
      "PR & reviewer scoring (GitHub + CodeRabbit coverage) folded into the quality picture",
      "Tunable rollout — threat enforce / observe modes + per-detector DLP actions (mask / redact / tokenize / block)",
      "SSO (OIDC + PKCE) with just-in-time provisioning",
      "Org-wide searchable audit trail (decisions + admin config changes) · priority support & onboarding",
    ],
  },
  {
    name: "Enterprise",
    tagline: "Outcome-based, aligned to value delivered.",
    price: "Custom",
    note: "Risk-reduction agreement",
    cta: { label: "Talk to sales", href: "/contact" },
    highlight: false,
    outcome: "A measurable security-posture improvement, backed by an SLA.",
    features: [
      "Everything in Business, plus:",
      "Outcome-based commercial model + risk-reduction SLA",
      "Retroactive forensic scan of past agent transcripts — read-only, metadata-only — with tamper-evident, SHA-256-signed case bundles",
      "Forensic content review — opt-in redacted, AES-256-GCM-encrypted body retention (configurable 1–365 days) with browse & decrypt",
      "Custom DLP detectors + custom threat rules (RE2-guarded)",
      "Deep hosted-surface analytics — activity monitoring, engagement (DAU / WAU / MAU), per-user cost, live org-governance read",
      "ROI triangulation & value indicators — cost per PR, cost per commit, acceptance rate",
      "Optional AI quality judge (Jev / TypeSafe) — opt-in & privacy-preserving; detected secrets & PII tokenized before any transcript is sent; run TypeSafe direct under your own DPA (the optional jev-ai.pro reseller path carries no DPA)",
      "Compliance coverage mapping (SOC 2, ISO 27001, GDPR, HIPAA) with live evidence",
      "Dedicated environment (VPC / on-prem) + named security engineer + 24×7 support",
    ],
  },
];

const OUTCOMES = [
  { icon: Eye, label: "Potential data leaks prevented", d: "Secrets & PII detected and stopped before they reach a model or the wire." },
  { icon: ShieldCheck, label: "AI security incidents caught", d: "Dangerous agent actions detected and blocked at the boundary — fail-closed." },
  { icon: Boxes, label: "AI agents governed", d: "Every endpoint and agent under one policy, with a live, risk-scored fleet inventory." },
  { icon: GitBranch, label: "AI operations monitored", d: "Every tool call evaluated, decided, and audited — searchable and attributed." },
  { icon: TrendingDown, label: "AI spend attributed & optimized", d: "Cost metered per agent and per team, budgeted with gateway enforcement, and reduced via routing — savings quantified." },
  { icon: Gauge, label: "AI work quality measured", d: "First-party session-health scoring, an opt-in privacy-preserving AI judge, and PR / reviewer coverage — the quality of the work, not just its safety." },
  { icon: Activity, label: "Adoption & ROI proven", d: "Seat utilization, before/after adoption, and value ratios (cost per PR / commit) on a dashboard." },
  { icon: FileCheck2, label: "Compliance coverage", d: "CAGIS controls mapped to the SOC 2 / ISO 27001 / GDPR / HIPAA clauses you report against, with live evidence." },
];

export default function Pricing() {
  return (
    <>
      <Section className="text-center !pb-8">
        <Eyebrow className="justify-center">Pricing</Eyebrow>
        <Heading as="h1" className="mx-auto mt-4 max-w-3xl text-4xl sm:text-5xl">Free to self-host. Priced on outcomes when we run it.</Heading>
        <Lead className="mx-auto mt-5 max-w-2xl">
          CAGIS is <strong className="text-foreground">open source (AGPL-3.0)</strong> — run the whole control
          plane on your own infrastructure for free, forever. Our paid plans are for teams who'd rather we
          host, support, and scale it: priced on <strong className="text-foreground">governed AI agents</strong>,
          your real risk surface, not per seat — with the outcomes made visible so what you pay tracks the value.
        </Lead>
      </Section>

      {/* Self-hosted / open source */}
      <Section className="!pt-4 !pb-0">
        <div className="rounded-2xl border border-border bg-muted/40 p-6 shadow-card sm:p-8">
          <div className="grid items-center gap-6 lg:grid-cols-[1.35fr_1fr]">
            <div>
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-display text-xl font-bold">Self-hosted</span>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-success/25 bg-success/10 px-3 py-1 text-xs font-semibold text-success"><Github className="h-3.5 w-3.5" /> Open source · Free</span>
              </div>
              <p className="mt-3 text-sm text-muted-foreground">
                Clone the repo and run the entire platform on your own infrastructure — AGPL-3.0, no license fee,
                no seat cap, and your data never leaves your environment. The full feature set, with community
                support on GitHub. Add a paid support plan any time.
              </p>
              <ul className="mt-4 grid gap-2 sm:grid-cols-2">
                {["Every feature — no paywalled core", "Your infra, your data (shell/systemd · Docker · Kubernetes)", "AGPL-3.0 — audit every line", "Community support on GitHub"].map((f) => (
                  <li key={f} className="flex gap-2 text-sm text-muted-foreground"><Check className="mt-0.5 h-4 w-4 shrink-0 text-success" /><span>{f}</span></li>
                ))}
              </ul>
            </div>
            <div className="rounded-xl border border-border bg-sidebar p-5 font-mono text-sm text-white/90 shadow-card">
              <div className="text-xs text-sidebar-muted"># self-host — clone, configure, run</div>
              <div className="mt-2 break-all">git clone https://github.com/cagis-ai/cagis</div>
              <div className="break-all">cd cagis &amp;&amp; sudo ./setup.sh</div>
              <a href="https://github.com/cagis-ai/cagis" target="_blank" rel="noreferrer" className="mt-4 inline-flex items-center gap-2 rounded-lg bg-white px-4 py-2 text-xs font-semibold text-sidebar transition-transform hover:-translate-y-0.5"><Github className="h-3.5 w-3.5" /> Get the code</a>
            </div>
          </div>
        </div>
      </Section>

      {/* Tiers — managed hosting + support */}
      <Section className="!pt-10">
        <div className="mx-auto mb-8 max-w-2xl text-center">
          <Eyebrow className="justify-center">Managed + support</Eyebrow>
          <Heading className="mt-4">Rather not run it yourself?</Heading>
          <Lead className="mt-3">We host, support, and scale CAGIS for you — priced per governed agent, with the outcomes on a dashboard.</Lead>
        </div>
        <div className="grid items-start gap-6 lg:grid-cols-3">
          {TIERS.map((t) => (
            <div key={t.name} className={cn(
              "relative flex h-full flex-col rounded-2xl border bg-card p-7 shadow-card",
              t.highlight ? "border-primary/40 shadow-card-lg ring-1 ring-primary/20" : "border-border",
            )}>
              {t.highlight && (
                <span className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full bg-brand-gradient px-3 py-1 text-xs font-semibold text-white shadow-card">Most popular</span>
              )}
              <div className="font-display text-xl font-bold">{t.name}</div>
              <p className="mt-1 text-sm text-muted-foreground">{t.tagline}</p>
              <div className="mt-5">
                <div className="font-display text-3xl font-bold tracking-tight">{t.price}</div>
                <div className="mt-1 text-xs text-muted-foreground">{t.note}</div>
              </div>
              <div className="mt-5 rounded-lg border border-primary/20 bg-primary/5 px-3 py-2.5 text-sm">
                <span className="font-semibold text-primary">Outcome: </span><span className="text-foreground/90">{t.outcome}</span>
              </div>
              <ul className="mt-5 flex-1 space-y-2.5">
                {t.features.map((f, i) => (
                  <li key={i} className={cn("flex gap-2.5 text-sm", f.endsWith("plus:") ? "font-semibold text-foreground" : "text-muted-foreground")}>
                    {!f.endsWith("plus:") && <Check className="mt-0.5 h-4 w-4 shrink-0 text-success" />}
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
              <Link href={t.cta.href} className={cn(
                "mt-7 inline-flex items-center justify-center gap-2 rounded-xl px-5 py-3 text-sm font-semibold transition-transform hover:-translate-y-0.5",
                t.highlight ? "bg-brand-gradient text-white shadow-card" : "border border-border bg-card hover:bg-muted",
              )}>
                {t.cta.label} <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
          ))}
        </div>
      </Section>

      {/* Value you capture */}
      <section className="border-y border-border bg-muted/40">
        <Section>
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">The value you capture</Eyebrow>
            <Heading className="mt-4">Every plan reports what it's worth</Heading>
            <Lead className="mt-3">CAGIS quantifies the outcomes it delivers so your spend is always tied to measurable risk reduction — the numbers that justify the line item.</Lead>
          </div>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {OUTCOMES.map((o) => (
              <div key={o.label} className="flex gap-4 rounded-xl border border-border bg-card p-5 shadow-card">
                <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary"><o.icon className="h-5 w-5" /></div>
                <div>
                  <div className="font-semibold">{o.label}</div>
                  <div className="mt-1 text-sm text-muted-foreground">{o.d}</div>
                </div>
              </div>
            ))}
          </div>
        </Section>
      </section>

      {/* Why this model */}
      <Section>
        <div className="grid gap-10 lg:grid-cols-[1fr_1.1fr]">
          <div>
            <Eyebrow>Why outcome-driven</Eyebrow>
            <Heading className="mt-4">A model that scales with value, not headcount</Heading>
            <Lead className="mt-4">
              Security value comes from the AI activity you govern and the incidents you prevent — not the
              number of admins with a login. Anchoring price to <strong className="text-foreground">governed
              agents</strong> keeps it simple and predictable to budget, while the outcome reporting proves the
              return. Enterprise goes further with a commercial model tied directly to the risk reduction we
              commit to.
            </Lead>
            <Link href="/contact" className="mt-6 inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline">Scope your deployment with us <ArrowRight className="h-4 w-4" /></Link>
          </div>
          <div className="space-y-3">
            {[
              { q: "What's a \"governed agent\"?", a: "Any AI agent or endpoint under CAGIS governance — one developer's Claude Code, a CI agent, a hosted-surface connector. Users, dashboards, and audit are unlimited." },
              { q: "Is it usage-based?", a: "Governed agents are the stable anchor so bills are predictable. AI operations monitored are generously included; very high-volume programs are scoped in Business/Enterprise." },
              { q: "How is Enterprise \"outcome-based\"?", a: "We agree on the outcomes that matter to you — leaks prevented, incidents, compliance coverage, spend saved — and align the commercial model and an SLA to that measurable risk reduction." },
              { q: "Can we start small?", a: "Yes. Team gets full on-device protection for a handful of agents; expand coverage as you roll out, with no per-seat penalty for adopting AI." },
            ].map((f) => (
              <div key={f.q} className="rounded-xl border border-border bg-card p-5 shadow-card">
                <div className="flex items-center gap-2 font-semibold"><Wallet className="h-4 w-4 text-primary" /> {f.q}</div>
                <p className="mt-2 text-sm text-muted-foreground">{f.a}</p>
              </div>
            ))}
          </div>
        </div>
      </Section>

      <CTABand
        title="Let's price it around your outcomes."
        body="Tell us how many agents you're rolling out and what you need to protect — we'll scope a plan and show the ROI."
        primaryLabel="Get pricing"
      />
    </>
  );
}
