import type { Metadata } from "next";
import Link from "next/link";
import { Section, Eyebrow, Heading, Lead, Pill, FeatureCard, Stat, CTABand } from "@/components/marketing/sections";
import { DemoVideo } from "@/components/marketing/demo-video";
import { CommandBlock } from "@/components/marketing/command-block";
import { JsonLd } from "@/components/marketing/json-ld";
import { AgentLists } from "@/components/marketing/supported-agents";
import { InlineCode } from "@/components/marketing/inline-code";
import {
  ArrowRight, ShieldCheck, Radar, GitBranch, Fingerprint, Eye, ScrollText, Wallet,
  Terminal, Network, Lock, AlertTriangle, Gauge, TrendingUp, Scale, Server, UsersRound,
} from "lucide-react";
import { Github } from "@/components/brand/github-icon";
import { pageMetadata } from "@/lib/seo";
import { demoVideoLd } from "@/lib/structured-data";
import { REPO, REPO_URL, SITE_DESCRIPTION } from "@/lib/site";
import { BETA_AGENTS, namesAndMore } from "@/lib/supported-agents";

// The beta agents the hero names, by the surface CAGIS governs ("Copilot CLI"), the rest counted — all of
// them are listed in the Reach section.
const HERO_BETA = namesAndMore(BETA_AGENTS.map((a) => a.shortName), 3);

export const metadata: Metadata = pageMetadata({
  title: "Open-source AI coding agent security & governance",
  description: SITE_DESCRIPTION,
  path: "/",
  keywords: [
    "open source AI agent security", "AI coding agent governance", "Claude Code guardrails",
    "AI agent threat detection", "secret DLP for AI agents", "AI agent approval policy",
  ],
});

// What to run after cloning. setup.sh runs as your own user — only provision.sh (bare servers) needs root —
// and only installs + builds; `start.sh --prod` is what serves a production build (bare `./start.sh` is the
// Next dev server).
const SELF_HOST_CMD = `git clone ${REPO_URL} && cd cagis && ./setup.sh && ./start.sh --prod`;

const PILLARS = [
  { k: "C", word: "Cost", desc: "Token & spend metering, budgets via the optional LLM gateway, and optimization." },
  { k: "A", word: "Agent", desc: `Govern Claude Code, Codex, ${BETA_AGENTS.length} more agents in beta, and hosted AI surfaces.` },
  { k: "G", word: "Governance", desc: "Native approval policy — allow, ask, or deny — fully audited." },
  { k: "I", word: "Intelligence", desc: "Threat detection, DLP, and inventory without the friction." },
  { k: "S", word: "Security", desc: "60-rule catalog, chains, shell-AST, secret tokenization." },
];

const CAPS = [
  { icon: Radar, title: "Behavioral threat detection", body: "A 60-rule catalog across recon, execution, credential access, defense-evasion, C2, lateral movement, and supply-chain — enforced on-device, even offline." },
  { icon: GitBranch, title: "Multi-step chain detection", body: "Correlates a session's actions to catch attacks that span calls: read a secret → exfiltrate it, disable defenses → egress, steal creds → move laterally." },
  { icon: Fingerprint, title: "Shell-AST de-obfuscation", body: "A linear POSIX tokenizer resolves quoting, ${IFS}, comments and metacharacter tricks, so evasions can't hide a dangerous action." },
  { icon: Eye, title: "PII & secret DLP", body: "On Claude Code, a secret typed into a prompt is blocked before it is sent. A secret in tool output is replaced with a CGS_… token in what Claude reads: for built-in tools on Claude Code 2.1.121 or later, and for MCP tools. On older clients, built-in tool output reaches the model unchanged and the model is told not to repeat it. On the other agents, prompt and tool-output DLP differ by agent. Detections are reported to your server, and what it stores is redacted and encrypted." },
  { icon: ScrollText, title: "Native approval policy", body: "Allow, deny, or defer to the agent's own permission prompt — no custom dialogs. Where CAGIS cannot rely on an agent's hooks to prompt (Codex, and most agents supported in beta), an ask is enforced as a deny. An error inside the gate fails closed and denies." },
  { icon: Wallet, title: "Cost & inventory", body: "Token usage per user and team, spend and budgets through the optional LLM gateway, adoption analytics, and a fleet-wide inventory of the AI assets on every endpoint." },
  { icon: Gauge, title: "Session quality & AI judge", body: "Score every agent session from your own governance signals — plus an opt-in, privacy-preserving AI judge (Jev / TypeSafe) that grades the work against a rubric, with secrets and PII tokenized before anything leaves your server." },
  { icon: TrendingUp, title: "ROI & value", body: "Turn governance data into the value delivered: risky actions blocked, sensitive data caught, session health and its trend — plus a directional estimate of the hours saved." },
];

export default function Home() {
  return (
    <>
      <JsonLd data={demoVideoLd()} />
      {/* Hero */}
      <section className="relative overflow-hidden border-b border-border/60">
        <div className="pointer-events-none absolute inset-0 bg-brand-gradient opacity-[0.05]" />
        <div className="pointer-events-none absolute -top-44 left-1/2 h-[36rem] w-[36rem] -translate-x-1/2 rounded-full bg-brand-gradient opacity-20 blur-[130px]" />
        <div className="relative mx-auto max-w-6xl px-6 py-20 text-center sm:py-28">
          <div className="mx-auto mb-6 inline-flex"><Pill tone="success"><span className="h-1.5 w-1.5 rounded-full bg-success" /> Open source · AGPL-3.0 · self-hosted</Pill></div>
          <h1 className="mx-auto max-w-4xl font-display text-5xl font-extrabold leading-[1.03] tracking-tight text-balance sm:text-6xl">
            Govern <span className="text-brand-gradient">every move</span> your AI coding agents make.
          </h1>
          <p className="mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-muted-foreground">
            CAGIS is the open-source control plane for AI coding agents like Claude Code and Codex
            {HERO_BETA && <> — and, in beta, {HERO_BETA}</>}. On Claude Code, every risky action is
            evaluated on the endpoint against your policy, secrets are tokenized before they leak, and every
            decision is audited; on the other agents, what CAGIS enforces differs by agent. Security,
            governance, and cost control you run on your own infrastructure, with every feature included.
          </p>
          <div className="mt-9 flex flex-wrap items-center justify-center gap-3">
            <Link href="/open-source#self-host" className="inline-flex items-center gap-2 rounded-xl bg-brand-gradient px-6 py-3 text-sm font-semibold text-white shadow-card-md transition-transform hover:-translate-y-0.5">
              Self-host for free <ArrowRight className="h-4 w-4" />
            </Link>
            <a href={REPO_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-6 py-3 text-sm font-semibold shadow-card transition-colors hover:bg-muted">
              <Github className="h-4 w-4" /> View on GitHub
            </a>
            <Link href="/how-it-works" className="inline-flex items-center gap-1.5 px-3 py-3 text-sm font-semibold text-primary hover:underline">
              See how it works <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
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
        <DemoVideo />
      </section>

      {/* Problem */}
      <Section className="!py-16">
        <div className="grid items-center gap-10 lg:grid-cols-2">
          <div>
            <Eyebrow>The problem</Eyebrow>
            <Heading className="mt-4">Your teams gave AI agents a terminal. Who's watching?</Heading>
            <Lead className="mt-4">
              Coding agents now run shell commands, read files, hit the network, and call tools — at machine
              speed, on every laptop. One prompt-injection or one careless command can exfiltrate a secret,
              wipe a disk, or phone home, and most orgs have no policy, no audit trail, and no idea how much
              it costs.
            </Lead>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {[
              { icon: AlertTriangle, t: "Secrets leak to models", d: "Keys and PII flow into prompts and third-party APIs." },
              { icon: AlertTriangle, t: "No approval, no audit", d: "Destructive actions run with nobody in the loop." },
              { icon: AlertTriangle, t: "Shadow AI everywhere", d: "Agents, plugins, and MCP servers you can't see." },
              { icon: AlertTriangle, t: "Runaway spend", d: "Token cost with no attribution or budget." },
            ].map((x) => (
              <div key={x.t} className="rounded-xl border border-border bg-card p-5 shadow-card">
                <x.icon className="h-5 w-5 text-destructive" />
                <div className="mt-3 font-semibold">{x.t}</div>
                <div className="mt-1 text-sm text-muted-foreground">{x.d}</div>
              </div>
            ))}
          </div>
        </div>
      </Section>

      {/* Pillars */}
      <section className="border-y border-border bg-muted/40">
        <Section>
          <div className="text-center">
            <Eyebrow className="justify-center">What CAGIS stands for</Eyebrow>
            <Heading className="mt-4">Five disciplines, one control plane</Heading>
          </div>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {PILLARS.map((p) => (
              <div key={p.k} className="rounded-xl border border-border bg-card p-5 shadow-card transition-shadow hover:shadow-card-md">
                <div className="grid h-10 w-10 place-items-center rounded-lg bg-brand-gradient font-display text-lg font-extrabold text-white">{p.k}</div>
                <div className="mt-3 font-semibold">{p.word}</div>
                <p className="mt-1 text-sm text-muted-foreground">{p.desc}</p>
              </div>
            ))}
          </div>
        </Section>
      </section>

      {/* Capabilities */}
      <Section id="capabilities">
        <div className="mx-auto max-w-2xl text-center">
          <Eyebrow className="justify-center">Capabilities</Eyebrow>
          <Heading className="mt-4">Containment, not restriction</Heading>
          <Lead className="mt-3">Guardrails that keep agents fast and useful — and, on Claude Code, make sure they can&apos;t read a secret, wipe a disk, or exfiltrate data without you knowing (on the other agents, what CAGIS enforces differs by agent). All of it ships in the open-source release.</Lead>
        </div>
        <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {CAPS.map((c) => <FeatureCard key={c.title} icon={c.icon} title={c.title}>{c.body}</FeatureCard>)}
        </div>
        <div className="mt-8 text-center">
          <Link href="/features" className="inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline">Explore all capabilities <ArrowRight className="h-4 w-4" /></Link>
        </div>
      </Section>

      {/* Outcomes */}
      <section className="border-y border-border bg-muted/40">
        <Section>
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">Outcomes you can measure</Eyebrow>
            <Heading className="mt-4">See the risk you remove</Heading>
            <Lead className="mt-3">CAGIS surfaces the value it delivers — leaks prevented, incidents caught, spend saved, and the quality and ROI of the work — on your own dashboard, computed from your own data.</Lead>
          </div>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Stat value="100%" label="Gated actions evaluated" sub="on-device, before they run" />
            <Stat value="0" label="Vendor clouds" sub="endpoints report only to your server" />
            <Stat value="60+" label="Threat rules" sub="+ multi-step chains" />
            <Stat value="1" label="Command to deploy" sub="dependency-free, offline-capable" />
          </div>
          <div className="mt-8 text-center">
            <Link href="/features#quality" className="inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline">See the quality &amp; ROI view <ArrowRight className="h-4 w-4" /></Link>
          </div>
        </Section>
      </section>

      {/* Reach */}
      <Section>
        <div className="rounded-2xl border border-border bg-card p-8 shadow-card sm:p-10">
          <div className="grid items-center gap-8 lg:grid-cols-[1.2fr_1fr]">
            <div>
              <Eyebrow>One control plane</Eyebrow>
              <Heading as="h3" className="mt-4 text-2xl sm:text-3xl">Everywhere your agents run</Heading>
              <Lead className="mt-3 text-base">From the terminal to hosted surfaces — governed by one policy, one audit trail, one console.</Lead>
              <AgentLists className="mt-5" />
              <div className="mt-5 flex flex-wrap gap-3">
                <Pill tone="primary"><Network className="h-3.5 w-3.5" /> Hosted surfaces via the MCP gateway</Pill>
                <Pill tone="primary"><Lock className="h-3.5 w-3.5" /> Zero-dependency gate</Pill>
              </div>
            </div>
            <div>
              <CommandBlock
                lines={[
                  "# one command, served by your own CAGIS server — installs the gate,",
                  "# wires Claude Code (+ Codex if installed), asks for your server URL + agent token, verifies.",
                  "curl -fsSL https://<your-cagis-host>/install.sh | sh",
                ]}
                copyText={"curl -fsSL https://<your-cagis-host>/install.sh | sh"}
              />
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                <span className="font-medium text-foreground">Where the URL + token go:</span> the installer <b className="text-foreground">prompts</b> for your CAGIS
                server URL (e.g. <InlineCode>https://your-cagis-host/api</InlineCode>) and your agent token
                (Dashboard → <b className="text-foreground">My Agent</b>). To skip the prompts (paste / MDM), pass them:{" "}
                <InlineCode>…/install.sh | sh -s -- --url https://…/api --token cagis_…</InlineCode>.
                Add <InlineCode>--all-agents</InlineCode> to also wire every other supported agent
                installed on the machine, beta ones included. Then restart the agents you wired. Codex also needs you
                to trust the CAGIS hooks in its <InlineCode>/hooks</InlineCode> menu, and again whenever CAGIS changes
                them; until then it is not governed.
              </p>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                Prefer the Claude Code plugin? <code className="rounded bg-secondary px-1 py-0.5 font-mono">/plugin marketplace add cagis-ai/cagis</code> → <code className="rounded bg-secondary px-1 py-0.5 font-mono">/plugin install cagis@cagis</code> → <code className="rounded bg-secondary px-1 py-0.5 font-mono">cagis install</code>.
              </p>
              <div className="mt-3 flex items-center gap-2 text-xs text-success"><ShieldCheck className="h-3.5 w-3.5" /> endpoint governed — dependency-free, offline-capable</div>
            </div>
          </div>
        </div>
      </Section>

      {/* Open source */}
      <section className="border-y border-border bg-muted/40">
        <Section>
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">Open source</Eyebrow>
            <Heading className="mt-4">Own it. Self-host it. Shape it.</Heading>
            <Lead className="mt-3">
              CAGIS is open source under AGPL-3.0 — read every line, run it in your own environment with full
              control of your data, and never get locked in. One edition, every feature: no license fee, no
              seat cap, nothing held back.
            </Lead>
          </div>
          <div className="mt-10 grid gap-5 sm:grid-cols-3">
            {[
              { icon: Scale, t: "AGPL-3.0 licensed", d: "A security tool you can audit end to end — no black boxes. Fork it, extend it, verify exactly what runs on your endpoints." },
              { icon: Server, t: "Self-host your way", d: "Clone the repo and run it on your own infra — a single host with systemd, Docker Compose, or Kubernetes. Your data never leaves your environment." },
              { icon: UsersRound, t: "Built in the open", d: "Questions, bug reports, and pull requests are welcome on GitHub. The roadmap is shaped by the people who run it." },
            ].map((x) => (
              <div key={x.t} className="rounded-xl border border-border bg-card p-6 shadow-card">
                <div className="grid h-11 w-11 place-items-center rounded-lg bg-primary/10 text-primary"><x.icon className="h-5 w-5" /></div>
                <div className="mt-4 font-semibold">{x.t}</div>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{x.d}</p>
              </div>
            ))}
          </div>
          <div className="mt-8 flex flex-col items-center gap-4">
            <div className="w-full max-w-xl rounded-xl border border-border bg-sidebar p-5 font-mono text-sm text-white/90 shadow-card">
              <div className="text-xs text-sidebar-muted"># self-host — clone, set up, run</div>
              <div className="mt-2 break-all">{SELF_HOST_CMD}</div>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-3">
              <Link href="/open-source#self-host" className="inline-flex items-center gap-2 rounded-xl bg-brand-gradient px-6 py-3 text-sm font-semibold text-white shadow-card transition-transform hover:-translate-y-0.5">
                Read the self-hosting steps <ArrowRight className="h-4 w-4" />
              </Link>
              <a href={REPO.discussions} target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-6 py-3 text-sm font-semibold shadow-card transition-colors hover:bg-muted">
                <Github className="h-4 w-4" /> Join the discussion
              </a>
            </div>
          </div>
        </Section>
      </section>

      <CTABand
        title="Bring your AI agents under control."
        body="Clone the repo, run the setup scripts, and put threat detection, DLP, and approval policy in front of your first agent today — free and open source."
      />
    </>
  );
}
