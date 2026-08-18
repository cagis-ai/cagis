import type { Metadata } from "next";
import Link from "next/link";
import { Section, Eyebrow, Heading, Lead, CTABand } from "@/components/marketing/sections";
import { cn } from "@/lib/utils";
import { Check, ArrowRight, ShieldCheck, Eye, GitBranch, Wallet, FileCheck2, Boxes, TrendingDown } from "lucide-react";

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
      "On-device behavioral threat detection (60-rule catalog + chains)",
      "PII / secret DLP with reversible tokenization",
      "Native approval policy (allow / ask / deny), fails closed",
      "Full decision audit trail + fleet inventory",
      "Claude Code + Codex, one-command install",
      "Email support",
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
      "Multi-team governance + central policy push (MDM)",
      "Hosted-surface governance (claude.ai, Cowork) via the MCP gateway",
      "Cost management: per-agent metering, budgets & optimization",
      "Outcome & adoption analytics (leaks prevented, incidents caught, spend saved)",
      "SSO (OIDC) with just-in-time user provisioning",
      "Priority support + onboarding",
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
      "Retroactive forensic scan + tamper-evident case bundles",
      "Custom DLP detectors + custom threat rules, dedicated environment (VPC / on-prem)",
      "Compliance coverage mapping (SOC 2, ISO 27001, GDPR, HIPAA)",
      "Named security engineer + 24×7 support",
    ],
  },
];

const OUTCOMES = [
  { icon: Eye, label: "Potential data leaks prevented", d: "Secrets & PII stopped before they reach a model or the wire." },
  { icon: ShieldCheck, label: "AI security incidents caught", d: "Dangerous actions detected and blocked at the boundary." },
  { icon: Boxes, label: "AI agents governed", d: "Every endpoint and agent under a single policy." },
  { icon: GitBranch, label: "AI operations monitored", d: "Every tool call evaluated and audited." },
  { icon: FileCheck2, label: "Compliance coverage", d: "CAGIS controls mapped to the SOC 2 / ISO 27001 / GDPR / HIPAA clauses you report against, with live evidence." },
  { icon: TrendingDown, label: "AI spend optimized", d: "Cost attributed, budgeted, and reduced via cost-optimization routing — with the savings quantified." },
];

export default function Pricing() {
  return (
    <>
      <Section className="text-center !pb-8">
        <Eyebrow className="justify-center">Pricing</Eyebrow>
        <Heading as="h1" className="mx-auto mt-4 max-w-3xl text-4xl sm:text-5xl">Priced on the risk you remove — not seats.</Heading>
        <Lead className="mx-auto mt-5 max-w-2xl">
          Per-seat pricing punishes AI adoption and has nothing to do with your actual exposure. CAGIS.ai
          prices on <strong className="text-foreground">governed AI agents</strong> — your real risk surface —
          and makes the outcomes it delivers visible, so what you pay tracks the value you get.
        </Lead>
      </Section>

      {/* Tiers */}
      <Section className="!pt-4">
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
