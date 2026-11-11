import type { Metadata } from "next";
import Link from "next/link";
import { Section, Eyebrow, Heading, Lead, Pill, FeatureCard, Stat, CTABand } from "@/components/marketing/sections";
import { DemoVideo } from "@/components/marketing/demo-video";
import { CommandBlock } from "@/components/marketing/command-block";
import {
  ArrowRight, ShieldCheck, Radar, GitBranch, Fingerprint, Eye, ScrollText, Wallet,
  Terminal, Boxes, Network, Lock, AlertTriangle, Gauge, TrendingUp, Scale, Server,
} from "lucide-react";
import { Github } from "@/components/brand/github-icon";

export const metadata: Metadata = {
  title: "AI security, governance & cost control for AI agents",
  description:
    "CAGIS.ai governs AI coding agents on-device — behavioral threat detection, PII/secret DLP, native approval policy, fleet governance, and AI cost control. Guardrails for AI agents.",
  alternates: { canonical: "/" },
};

const PILLARS = [
  { k: "C", word: "Cost", desc: "Per-agent token & spend metering, budgets, and optimization." },
  { k: "A", word: "Agent", desc: "Govern Claude Code, Codex, and hosted AI surfaces." },
  { k: "G", word: "Governance", desc: "Native approval policy — allow, ask, or deny — fully audited." },
  { k: "I", word: "Intelligence", desc: "Threat detection, DLP, and inventory without the friction." },
  { k: "S", word: "Security", desc: "60-rule catalog, chains, shell-AST, secret tokenization." },
];

const CAPS = [
  { icon: Radar, title: "Behavioral threat detection", body: "A 60-rule catalog across recon, execution, credential access, defense-evasion, C2, lateral movement, and supply-chain — enforced on-device, even offline." },
  { icon: GitBranch, title: "Multi-step chain detection", body: "Correlates a session's actions to catch attacks that span calls: read a secret → exfiltrate it, disable defenses → egress, steal creds → move laterally." },
  { icon: Fingerprint, title: "Shell-AST de-obfuscation", body: "A linear POSIX tokenizer resolves quoting, ${IFS}, comments and metacharacter tricks, so evasions can't hide a dangerous action." },
  { icon: Eye, title: "PII & secret DLP", body: "Secrets are swapped for reversible vault tokens before the model, your logs, or the wire ever see them — only detector metadata leaves the machine." },
  { icon: ScrollText, title: "Native approval policy", body: "Allow, deny, or defer to the agent's own permission prompt. No custom dialogs. The gate fails closed — a crashed hook never means allow." },
  { icon: Wallet, title: "Cost & inventory", body: "Per-agent spend, budgets, adoption analytics, and a fleet-wide inventory of the AI assets on every endpoint." },
  { icon: Gauge, title: "Session quality & AI judge", body: "Score every agent session from your own governance signals — plus an opt-in, privacy-preserving AI judge (Jev / TypeSafe) that grades the work against a rubric, with secrets and PII tokenized before anything leaves the machine." },
  { icon: TrendingUp, title: "ROI & value", body: "Turn governance data into the value delivered: risky actions blocked, sensitive data caught, session health and its trend — plus a directional estimate of the hours saved." },
];

export default function Home() {
  return (
    <>
      {/* Hero */}
      <section className="relative overflow-hidden border-b border-border/60">
        <div className="pointer-events-none absolute inset-0 bg-brand-gradient opacity-[0.05]" />
        <div className="pointer-events-none absolute -top-44 left-1/2 h-[36rem] w-[36rem] -translate-x-1/2 rounded-full bg-brand-gradient opacity-20 blur-[130px]" />
        <div className="relative mx-auto max-w-6xl px-6 py-20 text-center sm:py-28">
          <div className="mx-auto mb-6 inline-flex"><Pill tone="success"><span className="h-1.5 w-1.5 rounded-full bg-success" /> AI security · governance · cost — for AI agents</Pill></div>
          <h1 className="mx-auto max-w-4xl font-display text-5xl font-extrabold leading-[1.03] tracking-tight text-balance sm:text-6xl">
            Govern <span className="text-brand-gradient">every move</span> your AI agents make.
          </h1>
          <p className="mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-muted-foreground">
            CAGIS.ai is the enterprise control plane for AI coding agents. Every risky action is evaluated
            on the endpoint against your policy, secrets are tokenized before they leak, and every decision
            is audited — where AI intelligence meets governance, security, and cost control.
          </p>
          <div className="mt-9 flex flex-wrap items-center justify-center gap-3">
            <Link href="/contact" className="inline-flex items-center gap-2 rounded-xl bg-brand-gradient px-6 py-3 text-sm font-semibold text-white shadow-card-md transition-transform hover:-translate-y-0.5">
              Request a demo <ArrowRight className="h-4 w-4" />
            </Link>
            <Link href="/how-it-works" className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-6 py-3 text-sm font-semibold shadow-card transition-colors hover:bg-muted">
              See how it works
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
          <Lead className="mt-3">Enterprise guardrails that keep agents fast and useful — while making sure they can't read a secret, wipe a disk, or exfiltrate data without you knowing.</Lead>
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
            <Eyebrow className="justify-center">Outcomes, not seats</Eyebrow>
            <Heading className="mt-4">Priced on the risk you remove</Heading>
            <Lead className="mt-3">CAGIS surfaces the value it delivers — leaks prevented, incidents caught, spend saved, and the quality and ROI of the work — and prices on the protection you get, not the number of people who log in.</Lead>
          </div>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Stat value="100%" label="Actions governed" sub="every tool call, on-device" />
            <Stat value="0" label="Secrets to the model" sub="tokenized before they leak" />
            <Stat value="60+" label="Threat rules" sub="+ multi-step chains" />
            <Stat value="1" label="Command to deploy" sub="Node-free, offline-capable" />
          </div>
          <div className="mt-8 text-center">
            <Link href="/pricing" className="inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline">See outcome-driven pricing <ArrowRight className="h-4 w-4" /></Link>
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
              <div className="mt-5 flex flex-wrap gap-3">
                <Pill tone="primary"><Terminal className="h-3.5 w-3.5" /> Claude Code</Pill>
                <Pill tone="primary"><Boxes className="h-3.5 w-3.5" /> Codex</Pill>
                <Pill tone="primary"><Network className="h-3.5 w-3.5" /> Hosted surfaces</Pill>
                <Pill tone="primary"><Lock className="h-3.5 w-3.5" /> Zero-dep binary</Pill>
              </div>
            </div>
            <div>
              <CommandBlock
                lines={[
                  "# one command — installs the gate, wires Claude Code + Codex,",
                  "# then asks for your server URL + agent token, and verifies.",
                  "curl -fsSL https://get.cagis.ai/install.sh | sh",
                ]}
                copyText={"curl -fsSL https://get.cagis.ai/install.sh | sh"}
              />
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                <span className="font-medium text-foreground">Where the URL + token go:</span> the installer <b className="text-foreground">prompts</b> for your CAGIS
                server URL (e.g. <code className="rounded bg-secondary px-1 py-0.5 font-mono">https://your-cagis-host/api</code>) and your agent token
                (Dashboard → <b className="text-foreground">My Agent</b>). To skip the prompts (paste / MDM), pass them:{" "}
                <code className="rounded bg-secondary px-1 py-0.5 font-mono">…/install.sh | sh -s -- --url https://…/api --token cagis_…</code>.
                Then restart Claude Code — risky actions are now governed.
              </p>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                Prefer the Claude Code plugin? <code className="rounded bg-secondary px-1 py-0.5 font-mono">/plugin marketplace add cagis-ai/cagis</code> → <code className="rounded bg-secondary px-1 py-0.5 font-mono">/plugin install cagis@cagis</code> → <code className="rounded bg-secondary px-1 py-0.5 font-mono">cagis install</code>.
              </p>
              <div className="mt-3 flex items-center gap-2 text-xs text-success"><ShieldCheck className="h-3.5 w-3.5" /> endpoint governed — Node-free, offline-capable</div>
            </div>
          </div>
        </div>
      </Section>

      {/* Open source */}
      <section className="border-y border-border bg-muted/40">
        <Section>
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">Open source</Eyebrow>
            <Heading className="mt-4">Own it. Self-host it. Or let us run it.</Heading>
            <Lead className="mt-3">
              CAGIS is open source under AGPL-3.0 — read every line, run it in your own environment with full
              control of your data, and never get locked in. Prefer not to operate it yourself? We offer
              managed hosting and enterprise support.
            </Lead>
          </div>
          <div className="mt-10 grid gap-5 sm:grid-cols-3">
            {[
              { icon: Scale, t: "AGPL-3.0 licensed", d: "A security tool you can audit end to end — no black boxes. Fork it, extend it, verify exactly what runs on your endpoints." },
              { icon: Server, t: "Self-host in one command", d: "Clone the repo and run it on your own infra (shell/systemd, Docker Compose, or Kubernetes). Your data never leaves your environment." },
              { icon: ShieldCheck, t: "Managed hosting + support", d: "Want it run for you, with SLAs and onboarding? We offer a managed service and enterprise support — reach out any time." },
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
              <div className="text-xs text-sidebar-muted"># self-host — clone, configure, run</div>
              <div className="mt-2 break-all">git clone https://github.com/cagis-ai/cagis &amp;&amp; cd cagis &amp;&amp; sudo ./setup.sh</div>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-3">
              <a href="https://github.com/cagis-ai/cagis" target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-6 py-3 text-sm font-semibold shadow-card transition-colors hover:bg-muted">
                <Github className="h-4 w-4" /> View the code on GitHub
              </a>
              <Link href="/contact" className="inline-flex items-center gap-2 rounded-xl bg-brand-gradient px-6 py-3 text-sm font-semibold text-white shadow-card transition-transform hover:-translate-y-0.5">
                Talk about managed + support <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
          </div>
        </Section>
      </section>

      <CTABand
        title="Bring your AI agents under control."
        body="See CAGIS.ai govern a live agent — threat detection, DLP, and approval policy — in a 20-minute walkthrough. Or clone it and self-host today."
      />
    </>
  );
}
