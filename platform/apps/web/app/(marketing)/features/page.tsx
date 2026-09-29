import type { Metadata } from "next";
import Link from "next/link";
import { Section, Eyebrow, Heading, Lead, Pill, FeatureCard, Stat, CTABand } from "@/components/marketing/sections";
import {
  ArrowRight, Radar, GitBranch, Fingerprint, ShieldAlert, Eye, EyeOff, Lock, Boxes,
  ScrollText, FileCheck2, UsersRound, Server, Terminal, Network, Download,
  Wallet, TrendingDown, TrendingUp, Gauge, BarChart3, LineChart, Activity, History,
  ClipboardCheck, ShieldCheck, Bot, GitPullRequest, Trophy,
} from "lucide-react";

export const metadata: Metadata = {
  title: "Features — AI agent security, governance & cost control",
  description:
    "Explore CAGIS.ai features: on-device behavioral threat detection, chain detection, shell-AST de-obfuscation, secret DLP tokenization, native approval policy, fleet governance, cost metering, audit — plus session-quality scoring, an opt-in privacy-preserving AI judge, and an ROI & value view.",
  alternates: { canonical: "/features" },
  keywords: [
    "AI agent security features", "behavioral threat detection", "secret DLP tokenization",
    "AI approval policy", "AI governance platform", "AI cost management", "audit trail",
    "Claude Code security", "Codex governance", "MCP gateway",
    "AI session quality", "AI quality judge", "AI coding ROI", "developer productivity analytics",
  ],
};

const SECURITY = [
  { icon: Radar, title: "60-rule behavioral catalog", body: "Detection across recon, execution, impact, privilege escalation, persistence, integrity, credential access, defense-evasion, C2, lateral movement, and supply-chain — with strong macOS coverage, enforced on-device." },
  { icon: GitBranch, title: "Multi-step chain detection", body: "Correlates the actions in a session to catch attacks that span calls: secret-read → egress, disable-defenses → egress, and credential-theft → lateral movement — patterns no single rule would flag." },
  { icon: Fingerprint, title: "Shell-AST de-obfuscation", body: "A POSIX shell tokenizer resolves quoting, ${IFS}, comments, and metacharacter tricks before evaluation, so an evasion can't smuggle a dangerous command past the rules." },
  { icon: Lock, title: "Fails closed, offline-first", body: "The gate is enforced on the endpoint and works fully offline. A crashed or missing hook never means allow. Online, it's defense-in-depth that can only tighten org policy, never loosen it." },
  { icon: Eye, title: "PII & secret DLP", body: "Detected secrets and PII are swapped for reversible vault tokens before the value reaches the model, your logs, or the wire — only {detector, count} metadata ever leaves the machine." },
  { icon: ShieldAlert, title: "Reversible tokenization", body: "Tokenization is lossless: the vault re-hydrates values only where they're authorized, so agents keep working while raw secrets never traverse an untrusted boundary." },
];

const GOVERNANCE = [
  { icon: ScrollText, title: "Native approval policy", body: "Set allow, deny, or ask per action. \"Ask\" defers to the agent's own permission prompt — no custom dialog to learn — so governance rides on the workflow developers already use." },
  { icon: FileCheck2, title: "Every decision audited", body: "Each allow, ask, or deny is recorded locally and on the server, attributed to a user and session, with the rule that fired — a defensible record for security and compliance reviews." },
  { icon: UsersRound, title: "Per-user identity", body: "Decisions and events carry user and session identity via SSO, so you can answer who ran what, where, and when — across the whole fleet, not just one laptop." },
  { icon: Server, title: "Central policy push", body: "Author policy once in the multi-tenant console and push it to every endpoint over MDM/SSO. Rollouts are consistent and instant; no per-machine drift." },
  { icon: ClipboardCheck, title: "Compliance-ready evidence", body: "Normalized events and tamper-resistant decision logs map to the controls you report against, turning day-to-day enforcement into audit evidence you can hand an assessor." },
  { icon: ShieldCheck, title: "Policy that only tightens", body: "Online enforcement is layered on top of the on-device baseline as defense-in-depth — it can add controls but can never weaken what the endpoint already enforces." },
];

const AGENTS = [
  { icon: Terminal, title: "Claude Code & Codex", body: "A PreToolUse gate governs Claude Code natively and Codex through an adapter — the same policy, audit, and DLP across both, with a normalized event schema underneath." },
  { icon: Network, title: "Hosted surfaces via MCP gateway", body: "Extend governance to claude.ai and Cowork through a remote MCP gateway, so agents outside the terminal answer to the same allow / ask / deny policy." },
  { icon: Boxes, title: "AI asset inventory", body: "See the agents, plugins, and MCP servers running on every endpoint — the shadow-AI surface most orgs can't currently enumerate — in one fleet-wide inventory." },
  { icon: Download, title: "One-command deploy", body: "Ships as a zero-dependency, Node-free compiled binary. Install the endpoint gate with a single command — curl … | sh — and it's governing from first run." },
];

const COST = [
  { icon: Wallet, title: "Per-agent metering", body: "Token usage and spend are metered per agent and per user, so cost is attributable instead of a single opaque line on an API bill." },
  { icon: Gauge, title: "Budgets & guardrails", body: "Set budgets per team or agent and watch consumption against them, so runaway usage surfaces early instead of at month-end." },
  { icon: TrendingDown, title: "Optimization insight", body: "Spot the agents and workflows driving spend and where an optional LLM proxy can route or right-size traffic to bring the bill down." },
];

const QUALITY = [
  { icon: Gauge, title: "Session quality scoring", body: "Every agent session gets a first-party health score from your own governance signals — clean-run rate, denials, tool errors — computed from metadata, with no transcript content ever leaving the machine." },
  { icon: Bot, title: "Optional AI judge (Jev / TypeSafe)", body: "Opt in to an LLM judge that grades each session against a quality rubric for a deeper read. Off by default and fully org-controlled — point it at TypeSafe directly or a compatible endpoint you run." },
  { icon: EyeOff, title: "Privacy-preserving by design", body: "Before a transcript reaches the judge, detected secrets and PII — keys, tokens, emails, and card, Social-Security, and phone numbers — are replaced with stable tokens, so no matched value, not even a fragment, is sent. The model sees the shape of the work, not the raw values." },
  { icon: GitPullRequest, title: "PR & reviewer scoring", body: "Pull-request outcomes and review coverage — including CodeRabbit checks — fold into the same quality picture, so the code that ships is scored alongside the sessions that produced it." },
  { icon: Trophy, title: "Team leaderboard & Coach", body: "A worst-first leaderboard for team leads and a per-developer Coach with deterministic, actionable nudges — turning quality signals into where to help, not just a number." },
  { icon: TrendingUp, title: "ROI & value view", body: "Deterministic counts — risky actions blocked, sensitive data caught, threats flagged, session health and its trend — plus a directional estimate of the hours the control plane saved." },
];

const INTELLIGENCE = [
  { icon: BarChart3, title: "Adoption analytics", body: "See which teams and agents are actually using AI and how, so rollout decisions rest on real usage — not anecdote." },
  { icon: LineChart, title: "Threat insight", body: "Trends across the rules that fire, the chains detected, and the actions blocked turn raw enforcement into a read on your live AI risk posture." },
  { icon: Activity, title: "Normalized event stream", body: "One consistent event schema across every surface makes analytics, detections, and audit line up instead of living in disconnected silos." },
];

const MONITORING = [
  { icon: Activity, title: "Every tool call evaluated", body: "Each agent action is assessed against policy at the boundary and recorded — continuous monitoring of what your AI is doing, not periodic sampling." },
  { icon: History, title: "Attributed audit trail", body: "A durable, tamper-resistant log of every decision — local and server-side — attributed to user and session, ready for incident review or an audit." },
  { icon: ScrollText, title: "Defensible records", body: "Normalized, queryable events give security teams a straight answer to who did what, when, and why the gate decided the way it did." },
];

export default function Features() {
  return (
    <>
      {/* Hero */}
      <Section className="text-center !pb-8">
        <Eyebrow className="justify-center">Features</Eyebrow>
        <Heading as="h1" className="mx-auto mt-4 max-w-3xl text-4xl sm:text-5xl">
          Everything it takes to run AI agents <span className="text-brand-gradient">under control</span>.
        </Heading>
        <Lead className="mx-auto mt-5 max-w-2xl">
          CAGIS.ai is one control plane spanning security, governance, agent management, cost, and
          intelligence — and it doesn't just contain risk, it measures the quality and ROI of the work.
          Every capability enforces on the endpoint, works offline, and rolls up to a single console and
          audit trail — so AI stays fast, useful, and accountable.
        </Lead>
        <div className="mt-7 flex flex-wrap items-center justify-center gap-2.5">
          <Pill tone="primary"><ShieldCheck className="h-3.5 w-3.5" /> On-device enforcement</Pill>
          <Pill tone="primary"><Lock className="h-3.5 w-3.5" /> Fails closed</Pill>
          <Pill tone="primary"><Download className="h-3.5 w-3.5" /> One-command deploy</Pill>
        </div>
      </Section>

      {/* Stat band */}
      <section className="border-y border-border bg-muted/40">
        <Section className="!py-12">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Stat value="60+" label="Threat rules" sub="+ multi-step chains" />
            <Stat value="100%" label="Actions governed" sub="every tool call, on-device" />
            <Stat value="0" label="Secrets to the model" sub="tokenized before they leak" />
            <Stat value="1" label="Command to deploy" sub="Node-free, offline-capable" />
          </div>
        </Section>
      </section>

      {/* Security */}
      <Section id="security">
        <div className="mx-auto max-w-2xl text-center">
          <Eyebrow className="justify-center">Security</Eyebrow>
          <Heading className="mt-4">Threat detection that runs where the agent runs</Heading>
          <Lead className="mt-3">
            A behavioral engine on every endpoint reads intent, not just strings — catching dangerous
            actions and multi-step attacks, and tokenizing secrets before they ever leave the machine.
          </Lead>
        </div>
        <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {SECURITY.map((c) => <FeatureCard key={c.title} icon={c.icon} title={c.title}>{c.body}</FeatureCard>)}
        </div>
      </Section>

      {/* Governance */}
      <section className="border-y border-border bg-muted/40">
        <Section id="governance">
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">Governance</Eyebrow>
            <Heading className="mt-4">Approve, deny, and prove it — fleet-wide</Heading>
            <Lead className="mt-3">
              A native approval policy that rides on the agent's own prompts, every decision attributed and
              audited, and one place to author and push policy to every endpoint you run.
            </Lead>
          </div>
          <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {GOVERNANCE.map((c) => <FeatureCard key={c.title} icon={c.icon} title={c.title}>{c.body}</FeatureCard>)}
          </div>
        </Section>
      </section>

      {/* Agent management */}
      <Section id="agents">
        <div className="mx-auto max-w-2xl text-center">
          <Eyebrow className="justify-center">Agent management</Eyebrow>
          <Heading className="mt-4">Every agent, every surface, one policy</Heading>
          <Lead className="mt-3">
            From the terminal to hosted surfaces, CAGIS reaches the agents your teams actually use — with a
            single install, a live inventory, and the same governance everywhere.
          </Lead>
        </div>
        <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {AGENTS.map((c) => <FeatureCard key={c.title} icon={c.icon} title={c.title}>{c.body}</FeatureCard>)}
        </div>
        <div className="mt-8 rounded-2xl border border-border bg-card p-6 shadow-card sm:p-8">
          <div className="grid items-center gap-6 lg:grid-cols-[1.2fr_1fr]">
            <div>
              <Heading as="h3" className="text-2xl sm:text-3xl">Deployed in one command</Heading>
              <Lead className="mt-3 text-base">
                No runtime to provision, no agent SDK to bundle. The zero-dependency binary drops onto an
                endpoint and starts governing on first run.
              </Lead>
              <div className="mt-5 flex flex-wrap gap-3">
                <Pill tone="primary"><Terminal className="h-3.5 w-3.5" /> Claude Code</Pill>
                <Pill tone="primary"><Boxes className="h-3.5 w-3.5" /> Codex</Pill>
                <Pill tone="primary"><Network className="h-3.5 w-3.5" /> Hosted surfaces</Pill>
              </div>
            </div>
            <div className="rounded-xl border border-border bg-sidebar p-5 font-mono text-sm text-white/90 shadow-card">
              <div className="text-xs text-sidebar-muted"># one command — Node-free, offline-capable</div>
              <div className="mt-2 break-all">curl -fsSL https://get.cagis.ai/install.sh | sh</div>
              <div className="mt-4 flex items-center gap-2 text-xs text-success"><ShieldCheck className="h-3.5 w-3.5" /> endpoint governed</div>
            </div>
          </div>
        </div>
      </Section>

      {/* Cost */}
      <section className="border-y border-border bg-muted/40">
        <Section id="cost">
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">Cost</Eyebrow>
            <Heading className="mt-4">Know what AI costs — and where to cut it</Heading>
            <Lead className="mt-3">
              Token spend, metered per agent and per user, with budgets and optimization insight — so AI
              adoption comes with a bill you can attribute, forecast, and bring down.
            </Lead>
          </div>
          <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {COST.map((c) => <FeatureCard key={c.title} icon={c.icon} title={c.title}>{c.body}</FeatureCard>)}
          </div>
        </Section>
      </section>

      {/* Quality & ROI */}
      <section className="border-y border-border bg-muted/40">
        <Section id="quality">
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">Quality & ROI</Eyebrow>
            <Heading className="mt-4">Measure the quality and value of AI work</Heading>
            <Lead className="mt-3">
              Governance tells you what agents can't do. CAGIS also measures how well the work goes — a
              first-party session-quality score, an optional privacy-preserving AI judge, and an ROI view that
              turns your own governance data into the value delivered.
            </Lead>
          </div>
          <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {QUALITY.map((c) => <FeatureCard key={c.title} icon={c.icon} title={c.title}>{c.body}</FeatureCard>)}
          </div>
        </Section>
      </section>

      {/* Intelligence */}
      <Section id="intelligence">
        <div className="mx-auto max-w-2xl text-center">
          <Eyebrow className="justify-center">Intelligence</Eyebrow>
          <Heading className="mt-4">Analytics that turn enforcement into insight</Heading>
          <Lead className="mt-3">
            A normalized event stream feeds adoption analytics and threat insight, so you can see how AI is
            used and how your risk posture is trending — from the same data that powers the gate.
          </Lead>
        </div>
        <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {INTELLIGENCE.map((c) => <FeatureCard key={c.title} icon={c.icon} title={c.title}>{c.body}</FeatureCard>)}
        </div>
      </Section>

      {/* Monitoring & audit */}
      <section className="border-y border-border bg-muted/40">
        <Section id="monitoring">
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">Monitoring & audit</Eyebrow>
            <Heading className="mt-4">A defensible record of every AI action</Heading>
            <Lead className="mt-3">
              Continuous monitoring at the boundary and a durable, attributed audit trail — the answer to
              who ran what, when, and why the gate decided the way it did.
            </Lead>
          </div>
          <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {MONITORING.map((c) => <FeatureCard key={c.title} icon={c.icon} title={c.title}>{c.body}</FeatureCard>)}
          </div>
        </Section>
      </section>

      {/* Architecture */}
      <Section>
        <div className="rounded-2xl border border-border bg-card p-8 shadow-card sm:p-10">
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">How it fits together</Eyebrow>
            <Heading as="h3" className="mt-4 text-2xl sm:text-3xl">One path from endpoint to console</Heading>
            <Lead className="mt-3 text-base">
              The endpoint gate makes the on-device decision; the platform API carries policy, audit, DLP,
              inventory, and metering; the dashboard turns it into evidence and insight.
            </Lead>
          </div>
          <div className="mt-9 flex flex-col items-stretch gap-3 lg:flex-row lg:items-center lg:justify-center">
            {[
              { icon: Terminal, t: "Endpoint gate", d: "PreToolUse binary — on-device, offline, fails closed" },
              { icon: Server, t: "Platform API", d: "Policy engine + audit + DLP + inventory + metering" },
              { icon: BarChart3, t: "Dashboard", d: "Governance, analytics, and audit evidence" },
            ].map((n, i, arr) => (
              <div key={n.t} className="flex flex-col items-stretch gap-3 lg:flex-row lg:items-center">
                <div className="flex-1 rounded-xl border border-border bg-muted/40 p-5 shadow-card lg:w-64">
                  <div className="grid h-10 w-10 place-items-center rounded-lg bg-primary/10 text-primary"><n.icon className="h-5 w-5" /></div>
                  <div className="mt-3 font-semibold">{n.t}</div>
                  <div className="mt-1 text-sm text-muted-foreground">{n.d}</div>
                </div>
                {i < arr.length - 1 && <ArrowRight className="mx-auto h-5 w-5 shrink-0 rotate-90 text-muted-foreground lg:rotate-0" />}
              </div>
            ))}
          </div>
          <p className="mt-6 text-center text-sm text-muted-foreground">
            Optional LLM gateway and MCP gateway extend the same control plane to hosted surfaces and proxied traffic.
          </p>
          <div className="mt-6 text-center">
            <Link href="/how-it-works" className="inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline">See how it works end to end <ArrowRight className="h-4 w-4" /></Link>
          </div>
        </div>
      </Section>

      <CTABand
        title="See every feature govern a live agent."
        body="Threat detection, DLP, approval policy, cost, and audit — in a 20-minute walkthrough on your own workflow."
        primaryLabel="Request a demo"
      />
    </>
  );
}
