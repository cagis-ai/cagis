import type { Metadata } from "next";
import Link from "next/link";
import { Section, Eyebrow, Heading, Lead, Pill, FeatureCard, CTABand } from "@/components/marketing/sections";
import { DemoVideo } from "@/components/marketing/demo-video";
import {
  ArrowRight, ArrowDown, Terminal, ShieldCheck, Radar, ServerCog, LayoutDashboard, Network,
  WifiOff, Lock, Eye, Fingerprint, Building2, ScrollText, GitBranch, CheckCircle2,
  Gauge, Bot, TrendingUp,
} from "lucide-react";
import { JsonLd } from "@/components/marketing/json-ld";
import { pageMetadata } from "@/lib/seo";
import { breadcrumbLd, demoVideoLd } from "@/lib/structured-data";
import { BETA_AGENTS, UNTESTED, listOf } from "@/lib/supported-agents";

export const metadata: Metadata = pageMetadata({
  title: "Claude Code & Codex guardrails: how the gate works",
  description:
    "How CAGIS governs AI coding agents: a pre-tool-use gate scans each risky action on-device, policy answers allow, ask or deny, and every decision is audited.",
  path: "/how-it-works",
  keywords: [
    "how AI agent governance works", "PreToolUse hook gate", "on-device threat detection", "AI DLP tokenization",
    "AI security architecture", "AI agent policy engine", "fleet AI policy",
  ],
});

const STEPS = [
  {
    n: "01",
    icon: Terminal,
    title: "An agent attempts an action",
    body: "Claude Code tries to run a shell command, write or edit a file, fetch a URL, start a sub-agent or call an MCP tool — or Codex runs a shell command (or, in beta, not yet tested against the live agent, applies a patch or calls an MCP tool), or an agent supported in beta makes a call its hooks expose. Before it executes, the attempt is intercepted at the agent's pre-tool-use hook (PreToolUse in Claude Code) — the agent is paused, nothing has run yet.",
  },
  {
    n: "02",
    icon: Radar,
    title: "The gate scans it on-device",
    body: "The endpoint gate evaluates the action against the 60-rule behavioral catalog and the session's prior steps — de-obfuscating shell with an AST tokenizer and correlating multi-step chains like secret-read → egress. This runs locally, even fully offline.",
  },
  {
    n: "03",
    icon: ServerCog,
    title: "The policy engine decides",
    body: "When online, your CAGIS server decides against your org policy — allow, ask or deny — and records it against the user and session. The on-device threat and chain checks can only raise that verdict. Offline, a local policy file decides.",
  },
  {
    n: "04",
    icon: ShieldCheck,
    title: "Allow, ask, or deny is enforced",
    body: `Allow lets the action through. Deny blocks it. Ask defers to the agent's own native permission prompt — no custom dialog — where the agent's hooks can show one: Claude Code, and — in beta, ${UNTESTED} — ${listOf(BETA_AGENTS.filter((a) => a.ask).map((a) => a.shortName))}. Deny-only agents, Codex among them, enforce an ask as a deny. An error inside the gate fails closed and denies.`,
  },
  {
    n: "05",
    icon: ScrollText,
    title: "Every decision is audited",
    body: "The verdict, the matched rules, and the DLP metadata are written to a local and server audit trail — attributed to user and session, normalized to one event schema — feeding fleet inventory, analytics, and cost metering.",
  },
];

const VERDICTS = [
  { label: "allow", cls: "bg-success/10 text-success", desc: "Safe — runs immediately." },
  { label: "ask", cls: "bg-warning/10 text-amber-700", desc: "Defers to the agent's own prompt; a deny where it has none." },
  { label: "deny", cls: "bg-destructive/10 text-destructive", desc: "Blocked at the boundary." },
];

const PRINCIPLES = [
  {
    icon: WifiOff,
    title: "On-device & offline-first",
    body: "The threat catalog and chain detection run on the endpoint, and a local policy keeps enforcing with no network. Online, your server's policy is the decision of record, and the on-device checks can only tighten it.",
  },
  {
    icon: Eye,
    title: "DLP: detect, then tokenize",
    body: "On Claude Code, a secret typed into a prompt is blocked before it is sent. Secrets and PII in tool output are detected and reported, and a secret is replaced with a CGS_… token in what Claude reads: for built-in tools on Claude Code 2.1.121 or later, and for MCP tools. On older clients, built-in tool output reaches the model unchanged and the model is told not to repeat it. On the other agents, prompt and tool-output DLP differ by agent: some have no tool-output DLP, and one (Augment Auggie, in beta) has neither. Anything your server keeps is redacted and encrypted.",
  },
  {
    icon: Building2,
    title: "Fleet governance",
    body: "A multi-tenant console pushes one policy fleet-wide over MDM/SSO, with per-user identity, a live inventory of AI assets on every endpoint, and audit that rolls up centrally.",
  },
  {
    icon: Network,
    title: "Hosted-surface coverage",
    body: "MCP tool calls from claude.ai and Cowork can be routed through the optional MCP gateway and checked against the same policy and audit trail — allowed calls proceed; denied ones, and \"ask\", are refused. Their built-in tools are not gated.",
  },
];

export default function HowItWorks() {
  return (
    <>
      <JsonLd data={breadcrumbLd([{ name: "Home", path: "/" }, { name: "How it works", path: "/how-it-works" }])} />
      {/* The explainer video is embedded on this page too (see <DemoVideo> below). */}
      <JsonLd data={demoVideoLd()} />
      {/* Hero */}
      <section className="relative overflow-hidden border-b border-border/60">
        <div className="pointer-events-none absolute inset-0 bg-brand-gradient opacity-[0.05]" />
        <div className="pointer-events-none absolute -top-44 left-1/2 h-[36rem] w-[36rem] -translate-x-1/2 rounded-full bg-brand-gradient opacity-20 blur-[130px]" />
        <div className="relative mx-auto max-w-6xl px-6 py-20 text-center sm:py-28">
          <div className="mx-auto mb-6 inline-flex"><Pill tone="primary"><ShieldCheck className="h-3.5 w-3.5" /> How CAGIS works</Pill></div>
          <h1 className="mx-auto max-w-4xl font-display text-5xl font-extrabold leading-[1.03] tracking-tight text-balance sm:text-6xl">
            One gate between your AI coding agents and <span className="text-brand-gradient">every risky action.</span>
          </h1>
          <p className="mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-muted-foreground">
            CAGIS.ai sits on the endpoint at each agent&apos;s pre-tool-use hook (PreToolUse in Claude Code). On
            Claude Code, every risky action is scanned on-device against your policy, secrets are tokenized
            before they leak, and every decision is audited — locally and centrally; on the other agents, what
            CAGIS enforces differs by agent. Here&apos;s the full path, step by step.
          </p>
          <div className="mx-auto mt-14 flex max-w-3xl flex-wrap items-center justify-center gap-3 text-sm">
            <span className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 font-medium shadow-card"><Terminal className="h-4 w-4" /> Agent action</span>
            <ArrowRight className="h-4 w-4 text-muted-foreground" />
            <span className="inline-flex items-center gap-2 rounded-lg border border-primary/30 bg-primary/10 px-3 py-1.5 font-medium text-primary shadow-card"><ShieldCheck className="h-4 w-4" /> CAGIS gate</span>
            <ArrowRight className="h-4 w-4 text-muted-foreground" />
            <span className="rounded-lg bg-success/10 px-3 py-1.5 font-medium text-success">allow</span>
            <span className="rounded-lg bg-warning/10 px-3 py-1.5 font-medium text-amber-700">ask</span>
            <span className="rounded-lg bg-destructive/10 px-3 py-1.5 font-medium text-destructive">deny</span>
          </div>
        </div>
      </section>

      {/* Demo video */}
      <section className="border-b border-border/60 bg-muted/30">
        <DemoVideo
          eyebrow="Watch it work"
          heading="The whole gate, in sixty seconds"
          lead="Before you read the step-by-step below, see it end to end, as Claude Code runs it: an agent action intercepted, evaluated on-device, approved by a human, and audited across the fleet."
        />
      </section>

      {/* The gating flow — numbered sequence */}
      <Section>
        <div className="mx-auto max-w-2xl text-center">
          <Eyebrow className="justify-center">The gating flow</Eyebrow>
          <Heading className="mt-4">From agent action to audited decision</Heading>
          <Lead className="mt-3">Every gated tool call travels the same five-step path — evaluated before it runs, decided against your policy, and recorded.</Lead>
        </div>
        <ol className="mx-auto mt-12 max-w-3xl space-y-4">
          {STEPS.map((s) => (
            <li key={s.n} className="relative flex gap-5 rounded-xl border border-border bg-card p-6 shadow-card">
              <div className="flex flex-col items-center">
                <div className="grid h-11 w-11 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                  <s.icon className="h-5 w-5" />
                </div>
                <span className="mt-2 font-display text-xs font-bold tabular-nums text-muted-foreground">{s.n}</span>
              </div>
              <div>
                <h3 className="font-semibold">{s.title}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{s.body}</p>
              </div>
            </li>
          ))}
        </ol>

        {/* Verdict legend */}
        <div className="mx-auto mt-8 grid max-w-3xl gap-3 sm:grid-cols-3">
          {VERDICTS.map((v) => (
            <div key={v.label} className="flex items-center gap-3 rounded-xl border border-border bg-card p-4 shadow-card">
              <span className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${v.cls}`}>{v.label}</span>
              <span className="text-sm text-muted-foreground">{v.desc}</span>
            </div>
          ))}
        </div>
      </Section>

      {/* Component architecture diagram */}
      <section className="border-y border-border bg-muted/40">
        <Section>
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">The architecture</Eyebrow>
            <Heading className="mt-4">Four components, one control plane</Heading>
            <Lead className="mt-3">The gate lives on the endpoint. Decisions, audit, DLP, inventory, and metering are served by the platform API and surfaced in the dashboard — with optional gateways extending reach.</Lead>
          </div>

          {/* Core pipeline: endpoint → API → dashboard */}
          <div className="mt-12 grid items-stretch gap-4 lg:grid-cols-[1fr_auto_1.15fr_auto_1fr]">
            {/* Endpoint */}
            <div className="rounded-xl border border-primary/30 bg-card p-6 shadow-card">
              <div className="flex items-center gap-2.5">
                <div className="grid h-9 w-9 place-items-center rounded-lg bg-primary/10 text-primary"><Terminal className="h-5 w-5" /></div>
                <div className="font-semibold">Endpoint binary</div>
              </div>
              <p className="mt-3 text-sm text-muted-foreground">The pre-tool-use gate on every laptop. Scans actions on-device, blocks secrets in prompts where the agent&apos;s hooks allow it, fails closed on errors.</p>
              <div className="mt-4 flex flex-wrap gap-2 text-xs">
                <span className="rounded-md border border-border bg-muted/60 px-2 py-1 text-muted-foreground">60-rule engine</span>
                <span className="rounded-md border border-border bg-muted/60 px-2 py-1 text-muted-foreground">Shell-AST</span>
                <span className="rounded-md border border-border bg-muted/60 px-2 py-1 text-muted-foreground">Zero-dep</span>
              </div>
            </div>

            {/* Connector */}
            <div className="hidden items-center justify-center lg:flex">
              <ArrowRight className="h-6 w-6 text-primary" />
            </div>
            <div className="flex items-center justify-center lg:hidden">
              <ArrowDown className="h-6 w-6 text-primary" />
            </div>

            {/* Platform API */}
            <div className="rounded-xl border border-primary/40 bg-card p-6 shadow-card-md ring-1 ring-primary/15">
              <div className="flex items-center gap-2.5">
                <div className="grid h-9 w-9 place-items-center rounded-lg bg-brand-gradient text-white"><ServerCog className="h-5 w-5" /></div>
                <div className="font-semibold">Platform API</div>
              </div>
              <p className="mt-3 text-sm text-muted-foreground">NestJS policy engine + audit + DLP + inventory + metering. Decides each gated action against your org policy and keeps the record.</p>
              <div className="mt-4 grid grid-cols-2 gap-2 text-xs">
                {["Policy engine", "Audit trail", "DLP vault", "Inventory", "Metering", "Identity", "Quality", "ROI"].map((x) => (
                  <span key={x} className="rounded-md border border-primary/20 bg-primary/5 px-2 py-1 text-primary">{x}</span>
                ))}
              </div>
            </div>

            {/* Connector */}
            <div className="hidden items-center justify-center lg:flex">
              <ArrowRight className="h-6 w-6 text-primary" />
            </div>
            <div className="flex items-center justify-center lg:hidden">
              <ArrowDown className="h-6 w-6 text-primary" />
            </div>

            {/* Dashboard */}
            <div className="rounded-xl border border-border bg-card p-6 shadow-card">
              <div className="flex items-center gap-2.5">
                <div className="grid h-9 w-9 place-items-center rounded-lg bg-primary/10 text-primary"><LayoutDashboard className="h-5 w-5" /></div>
                <div className="font-semibold">Dashboard</div>
              </div>
              <p className="mt-3 text-sm text-muted-foreground">Next.js console to set policy, review the audit trail, watch inventory, and track spend across the fleet.</p>
              <div className="mt-4 flex flex-wrap gap-2 text-xs">
                <span className="rounded-md border border-border bg-muted/60 px-2 py-1 text-muted-foreground">Policy</span>
                <span className="rounded-md border border-border bg-muted/60 px-2 py-1 text-muted-foreground">Audit</span>
                <span className="rounded-md border border-border bg-muted/60 px-2 py-1 text-muted-foreground">Analytics</span>
              </div>
            </div>
          </div>

          {/* Optional gateways row */}
          <div className="mt-4 grid gap-4 lg:grid-cols-[1fr_auto_1.15fr_auto_1fr]">
            <div className="hidden lg:block" />
            <div className="hidden lg:block" />
            <div className="rounded-xl border border-dashed border-border bg-card/60 p-5 shadow-card">
              <div className="flex items-center gap-2.5">
                <div className="grid h-8 w-8 place-items-center rounded-lg bg-muted text-muted-foreground"><Network className="h-4 w-4" /></div>
                <div className="text-sm font-semibold">Optional gateways</div>
              </div>
              <p className="mt-2.5 text-sm text-muted-foreground">
                An <strong className="text-foreground/90">MCP gateway</strong> extends the same policy to claude.ai and Cowork; an
                optional <strong className="text-foreground/90">LLM proxy</strong> adds cost control and metering to model traffic.
              </p>
            </div>
            <div className="hidden lg:block" />
            <div className="hidden lg:block" />
          </div>

          <p className="mx-auto mt-8 max-w-2xl text-center text-sm text-muted-foreground">
            Ships as zero-dependency hooks with a one-command install
            <span className="mx-1 rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-xs text-foreground/80">curl … | sh</span>
            — and normalizes every event to one schema across Claude Code, Codex, the agents supported in beta,
            and hosted surfaces. Which agents are covered, and how far, is listed on the{" "}
            <Link href="/features#supported-agents" className="font-semibold text-primary hover:underline">features page</Link>.
          </p>
        </Section>
      </section>

      {/* Principles */}
      <Section>
        <div className="mx-auto max-w-2xl text-center">
          <Eyebrow className="justify-center">What makes it hold</Eyebrow>
          <Heading className="mt-4">Enforcement that can't be quietly weakened</Heading>
          <Lead className="mt-3">Four properties keep the gate trustworthy — on the endpoint, offline, and across your whole fleet.</Lead>
        </div>
        <div className="mt-12 grid gap-5 sm:grid-cols-2">
          {PRINCIPLES.map((p) => (
            <FeatureCard key={p.title} icon={p.icon} title={p.title}>{p.body}</FeatureCard>
          ))}
        </div>
      </Section>

      {/* On-device checks only tighten */}
      <section className="border-y border-border bg-muted/40">
        <Section>
          <div className="grid items-center gap-10 lg:grid-cols-2">
            <div>
              <Eyebrow>The core guarantee</Eyebrow>
              <Heading className="mt-4">The server decides. The device can only tighten.</Heading>
              <Lead className="mt-4">
                Online, your server's policy is the decision of record — audited and attributed. On top of it,
                the endpoint's threat catalog and chain detection can raise a verdict — a critical threat is
                denied, a high-risk one or a multi-step chain asks — but never lower it. Lose the network and a
                local policy file decides, with the same on-device checks still applied.
              </Lead>
              <Link href="/features" className="mt-6 inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline">
                Explore the full capability set <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
            <div className="space-y-3">
              {[
                { icon: WifiOff, t: "Offline", d: "Local rules enforce with zero connectivity." },
                { icon: Lock, t: "Fails closed", d: "An error inside the gate denies; it never allows." },
                { icon: GitBranch, t: "Tighten-only on-device", d: "Device checks can raise the server's verdict, never lower it." },
                { icon: Fingerprint, t: "Attributed", d: "Every decision is tied to a user and session." },
              ].map((x) => (
                <div key={x.t} className="flex items-start gap-4 rounded-xl border border-border bg-card p-5 shadow-card">
                  <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary"><x.icon className="h-5 w-5" /></div>
                  <div>
                    <div className="flex items-center gap-2 font-semibold"><CheckCircle2 className="h-4 w-4 text-success" /> {x.t}</div>
                    <div className="mt-1 text-sm text-muted-foreground">{x.d}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </Section>
      </section>

      {/* Beyond the gate: quality & ROI */}
      <Section>
        <div className="mx-auto max-w-2xl text-center">
          <Eyebrow className="justify-center">Beyond the gate</Eyebrow>
          <Heading className="mt-4">The same events measure quality and ROI</Heading>
          <Lead className="mt-3">
            Every decision the gate records is normalized to one event schema — and that same stream powers a
            read on how well the work goes and what it's worth, with no new instrumentation.
          </Lead>
        </div>
        <div className="mt-12 grid gap-5 sm:grid-cols-3">
          {[
            { icon: Gauge, t: "Session quality score", d: "A first-party health score per session from clean-run rate, denials, and errors — computed on your server from metadata, not from transcript content." },
            { icon: Bot, t: "Optional AI judge", d: "Opt in to a privacy-preserving LLM judge (Jev / TypeSafe) that grades each session against a rubric — with secrets and PII tokenized on your server before the transcript is sent." },
            { icon: TrendingUp, t: "ROI & value view", d: "Risky actions blocked, data caught, threats flagged, and the session-health trend — plus a directional estimate of the hours the control plane saved." },
          ].map((x) => (
            <div key={x.t} className="rounded-xl border border-border bg-card p-6 shadow-card">
              <div className="grid h-11 w-11 place-items-center rounded-lg bg-primary/10 text-primary"><x.icon className="h-5 w-5" /></div>
              <div className="mt-4 font-semibold">{x.t}</div>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{x.d}</p>
            </div>
          ))}
        </div>
      </Section>

      <CTABand
        title="Put the gate in front of your own agents."
        body="Self-host CAGIS, install the endpoint gate, and watch it scan a real agent action on-device, tokenize a secret, and enforce allow, ask, or deny."
      />
    </>
  );
}
