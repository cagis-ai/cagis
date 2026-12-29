import type { Metadata } from "next";
import Link from "next/link";
import { Section, Eyebrow, Heading, Lead, Pill, FeatureCard, Stat, CTABand } from "@/components/marketing/sections";
import {
  ArrowRight, Radar, GitBranch, Fingerprint, ShieldAlert, Eye, EyeOff, Lock, Boxes,
  ScrollText, FileCheck2, UsersRound, Server, Terminal, Network, Download,
  Wallet, TrendingDown, TrendingUp, Gauge, BarChart3, LineChart, Activity, History,
  ClipboardCheck, ShieldCheck, Bot, GitPullRequest, Trophy, Scale,
} from "lucide-react";
import { JsonLd } from "@/components/marketing/json-ld";
import { SupportedAgentsTable } from "@/components/marketing/supported-agents";
import { InlineCode } from "@/components/marketing/inline-code";
import { pageMetadata } from "@/lib/seo";
import { breadcrumbLd, supportedAgentsLd } from "@/lib/structured-data";
import { REPO } from "@/lib/site";
import { BETA_AGENTS, BETA_MEANING, STABLE_AGENTS, STABLE_NAMES, UNTESTED, betaPartsPhrase } from "@/lib/supported-agents";

export const metadata: Metadata = pageMetadata({
  title: "AI agent security, DLP & governance features",
  description:
    "Every CAGIS feature, all open source: threat detection, secret detection and PII DLP, approval policy, audit trail, MCP gateway and cost metering.",
  path: "/features",
  keywords: [
    "AI agent security features", "behavioral threat detection", "secret DLP tokenization",
    "AI approval policy", "open source AI governance platform", "AI cost management", "AI audit trail",
    "Codex governance", "Cursor hooks security (beta)", "GitHub Copilot CLI governance (beta)", "Gemini CLI security (beta)",
    "AI session quality", "AI coding ROI", "developer productivity analytics",
  ],
});

const SECURITY = [
  { icon: Radar, title: "60-rule behavioral catalog", body: "Detection across recon, execution, impact, privilege escalation, persistence, integrity, credential access, defense-evasion, C2, lateral movement, and supply-chain — with strong macOS coverage, enforced on-device." },
  { icon: GitBranch, title: "Multi-step chain detection", body: "Correlates the actions in a session to catch attacks that span calls: secret-read → egress, disable-defenses → egress, and credential-theft → lateral movement — patterns no single rule would flag." },
  { icon: Fingerprint, title: "Shell-AST de-obfuscation", body: "A POSIX shell tokenizer resolves quoting, ${IFS}, comments, and metacharacter tricks before evaluation, so an evasion can't smuggle a dangerous command past the rules." },
  { icon: Lock, title: "Fails closed, offline-first", body: "The gate runs on the endpoint and keeps enforcing a local policy with no network. An error inside the gate fails closed (deny). If the hook cannot run at all — removed, Node missing, timed out — the agent falls back to its own permission settings, and CAGIS flags sessions that report in without gate decisions." },
  { icon: Eye, title: "PII & secret DLP", body: "On Claude Code, a secret typed into a prompt is blocked before it is sent; PII in a prompt is flagged, and per-detector policy decides what blocks. Secrets and PII in tool output are detected and reported, and a secret is replaced with a CGS_… token in what Claude reads: for built-in tools on Claude Code 2.1.121 or later, and for MCP tools. On older clients, built-in tool output reaches the model unchanged and the model is told not to repeat it. For Codex, a secret in shell or MCP output reaches the model as redacted text instead of the result — in beta, not yet tested against the live agent; on the beta agents, prompt and output DLP differ by agent (see the table below). Each DLP event records the detector, the count and a short redacted snippet." },
  { icon: ShieldAlert, title: "Redacted, encrypted retention", body: "Before your server keeps a flagged prompt or response, secrets are swapped for vault tokens, PII is masked and the body is encrypted at rest — kept 30 days by default, for forensic review." },
  { icon: ShieldCheck, title: "Prompt-injection & jailbreak detection", body: "A rule catalog scans the user's prompt and — critically — tool output for injected instructions, including indirect injection hidden in fetched content. Prompts: reported, and blocking high-severity injection is opt-in. Tool output: reported, and the model is told to treat it as untrusted data." },
];

const GOVERNANCE = [
  { icon: ScrollText, title: "Native approval policy", body: "Set allow, deny, or ask per action. \"Ask\" defers to the agent's own permission prompt — no custom dialog to learn — so governance rides on the workflow developers already use. Where CAGIS cannot rely on an agent's hooks to prompt (Codex, and most agents supported in beta), an ask is enforced as a deny." },
  { icon: FileCheck2, title: "Every decision audited", body: "Each allow, ask, or deny is recorded locally and on the server, attributed to a user, a session and the coding agent the endpoint reports (self-reported, so it is attribution, not proof of which agent ran), with the rule that fired — and the Audit page filters by agent. A defensible record for security and compliance reviews." },
  { icon: UsersRound, title: "Per-user identity", body: "Decisions and events carry user and session identity via SSO, so you can answer who ran what, where, and when — across the whole fleet, not just one laptop." },
  { icon: Server, title: "Central policy push", body: "Author policy once in the multi-tenant console and push it to every endpoint over MDM/SSO. Gate decisions follow the server's policy as soon as you change it; DLP settings are cached on each endpoint and refresh when a session starts or on cagis sync — run it on machines whose agents have no session-start hook, such as Codex." },
  { icon: ClipboardCheck, title: "Compliance-ready evidence", body: "Normalized events and a tamper-evident, hash-chained decision log map to the controls you report against, turning day-to-day enforcement into audit evidence you can hand an assessor." },
  { icon: ShieldCheck, title: "On-device checks only tighten", body: "Online, your server's policy decides. The endpoint's threat catalog and chain detection are layered on top: they can raise that verdict — a critical threat is denied, a high-risk one asks — but never lower it." },
];

const AGENTS = [
  { icon: Terminal, title: `Claude Code, Codex & ${BETA_AGENTS.length} in beta`, body: `A pre-tool-use gate governs Claude Code natively, Codex through its hooks (deny-only), and ${BETA_AGENTS.length} more agents in beta through theirs. One canonical schema underneath, so one policy and one audit trail span them — what each agent can enforce differs (see the table below).` },
  { icon: Network, title: "Hosted surfaces via MCP gateway", body: "Route MCP tool calls from claude.ai and Cowork through the optional MCP gateway and they are checked against your policy: allowed calls proceed, denied ones are refused, and so is \"ask\", which has no approval prompt there. The surfaces' built-in tools are not gated." },
  { icon: Boxes, title: "AI asset inventory", body: "See the agents, plugins, and MCP servers running on every endpoint — the shadow-AI surface most orgs can't currently enumerate — in one fleet-wide inventory." },
  { icon: Download, title: "One-command deploy", body: "The endpoint gate is zero-dependency — Node.js built-ins only, nothing to npm install. Install it with a single command — curl … | sh — then restart the agents it wired (Codex also needs its hooks trusted in /hooks)." },
];

const COST = [
  { icon: Wallet, title: "Usage & spend metering", body: "Token usage is metered per user and team from agent telemetry. Spend is counted for traffic through the optional LLM gateway — or org-wide from Anthropic's admin API — so cost is attributable instead of one opaque line on a bill." },
  { icon: Gauge, title: "Budgets & guardrails", body: "Set budgets per org, team or user. The optional LLM gateway counts spend against them and refuses requests once a budget is used up, so runaway usage stops early instead of surfacing at month-end." },
  { icon: TrendingDown, title: "Optimization insight", body: "Spot the agents and workflows driving spend and where an optional LLM proxy can route or right-size traffic to bring the bill down." },
];

const QUALITY = [
  { icon: Gauge, title: "Session quality scoring", body: "Every agent session gets a first-party health score from your own governance signals — clean-run rate, denials, tool errors — computed from governance metadata, not from transcript content." },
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
  { icon: Activity, title: "Every gated action evaluated", body: "Each action an agent's hooks send to the gate — on Claude Code, every shell command, file write, web fetch, sub-agent and MCP call — is assessed against policy at the boundary and recorded: continuous monitoring of what your AI is doing, not periodic sampling." },
  { icon: History, title: "Attributed audit trail", body: "A durable log of every decision, on the endpoint and on the server — where it is hash-chained, so tampering is evident — attributed to user and session, ready for incident review or an audit." },
  { icon: ScrollText, title: "Defensible records", body: "Normalized, queryable events give security teams a straight answer to who did what, when, and why the gate decided the way it did." },
];

export default function Features() {
  return (
    <>
      <JsonLd data={breadcrumbLd([{ name: "Home", path: "/" }, { name: "Features", path: "/features" }])} />
      {/* The one page that lists every supported agent (the table below), so the one page that marks them up. */}
      <JsonLd data={supportedAgentsLd()} />
      {/* Hero */}
      <Section className="text-center !pb-8">
        <Eyebrow className="justify-center">Features</Eyebrow>
        <Heading as="h1" className="mx-auto mt-4 max-w-3xl text-4xl sm:text-5xl">
          Everything it takes to run AI agents <span className="text-brand-gradient">under control</span>.
        </Heading>
        <Lead className="mx-auto mt-5 max-w-2xl">
          CAGIS is one open-source control plane spanning security, governance, agent management, cost,
          and intelligence — and it doesn't just contain risk, it measures the quality and ROI of the work.
          The endpoint gate enforces on-device and works offline, and everything rolls up to a single console
          and audit trail. Everything on this page ships in the one AGPL-3.0 edition you self-host.
        </Lead>
        <div className="mt-7 flex flex-wrap items-center justify-center gap-2.5">
          <Pill tone="success"><Scale className="h-3.5 w-3.5" /> Open source · every feature included</Pill>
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
            <Stat value="100%" label="Gated actions evaluated" sub="on-device, before they run" />
            <Stat value="0" label="Vendor clouds" sub="endpoints report only to your server" />
            <Stat value="1" label="Command to deploy" sub="dependency-free, offline-capable" />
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
            actions and multi-step attacks, and, on Claude Code, blocking secrets before they are sent in a prompt.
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
          <Heading className="mt-4">Your coding agents and hosted surfaces, one policy</Heading>
          <Lead className="mt-3">
            From the terminal to hosted surfaces, CAGIS reaches the agents your teams actually use — with a
            single install, a live inventory, and one policy and audit trail across them. What each agent can
            enforce depends on its hooks, and the table below says exactly what.
          </Lead>
        </div>
        <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {AGENTS.map((c) => <FeatureCard key={c.title} icon={c.icon} title={c.title}>{c.body}</FeatureCard>)}
        </div>

        {/* The one place every supported agent is listed with what differs — rendered from lib/supported-agents.ts. */}
        <div id="supported-agents" className="mt-12 scroll-mt-20">
          <div className="mx-auto max-w-3xl text-center">
            <Heading as="h3" className="text-2xl sm:text-3xl">Supported agents</Heading>
            <Lead className="mt-3 text-base">
              {STABLE_NAMES} are stable. {BETA_AGENTS.length} more agents are in beta: {BETA_MEANING}, so expect
              gaps — and please{" "}
              <a href={REPO.issues} target="_blank" rel="noreferrer" className="font-semibold text-primary hover:underline">report what you find</a>.
              Approval prompts, prompt DLP and tool-output DLP differ by agent.
            </Lead>
          </div>
          <div className="mt-8"><SupportedAgentsTable /></div>
          <p className="mx-auto mt-5 max-w-3xl text-center text-sm leading-relaxed text-muted-foreground">
            Wire one with <InlineCode className="text-xs text-foreground/80">cagis install --agent &lt;id&gt;</InlineCode> (repeatable),
            or every supported agent installed on the machine with{" "}
            <InlineCode className="text-xs text-foreground/80">cagis install --all-agents</InlineCode>.
            The endpoint installer wires Claude Code, and Codex if it is installed. Deny-only means an ask is
            enforced as a deny, because CAGIS cannot rely on the agent&apos;s hooks to show an approval prompt.
            {STABLE_AGENTS.filter((a) => a.betaParts).map((a) => ` A stable agent can have parts still in beta: on ${a.name}, ${betaPartsPhrase(a)} are ${UNTESTED}.`).join("")}
          </p>
        </div>

        <div className="mt-12 rounded-2xl border border-border bg-card p-6 shadow-card sm:p-8">
          <div className="grid items-center gap-6 lg:grid-cols-[1.2fr_1fr]">
            <div>
              <Heading as="h3" className="text-2xl sm:text-3xl">Deployed in one command</Heading>
              <Lead className="mt-3 text-base">
                No agent SDK to bundle and nothing to npm install. The zero-dependency gate needs only
                Node.js 22.6+ on the endpoint. Restart the agents it wires; Codex runs the CAGIS hooks only after
                you trust them in its <InlineCode className="text-sm">/hooks</InlineCode> menu, and again whenever
                CAGIS changes them.
              </Lead>
              <div className="mt-5 flex flex-wrap gap-3">
                <Pill tone="primary"><Terminal className="h-3.5 w-3.5" /> Claude Code</Pill>
                <Pill tone="primary"><Boxes className="h-3.5 w-3.5" /> Codex</Pill>
                <Pill tone="primary"><Network className="h-3.5 w-3.5" /> Hosted surfaces</Pill>
                <Pill><Bot className="h-3.5 w-3.5" /> <span className="whitespace-nowrap">+ {BETA_AGENTS.length} in beta with --all-agents</span></Pill>
              </div>
            </div>
            <div className="rounded-xl border border-border bg-sidebar p-5 font-mono text-sm text-white/90 shadow-card">
              <div className="text-xs text-sidebar-muted"># one command, from your own server — dependency-free</div>
              <div className="mt-2 break-all">curl -fsSL https://&lt;your-cagis-host&gt;/install.sh | sh</div>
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
              Token usage per user and team, spend and budgets through the optional LLM gateway, and optimization insight — so AI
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
              { icon: Terminal, t: "Endpoint gate", d: "PreToolUse hook — on-device, works offline, fails closed on errors" },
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
        title="Run every feature on your own infrastructure."
        body="Threat detection, DLP, approval policy, cost, and audit — all in the open-source release. Clone it and govern your first agent today."
      />
    </>
  );
}
