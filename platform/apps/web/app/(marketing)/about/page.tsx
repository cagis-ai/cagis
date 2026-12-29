import type { Metadata } from "next";
import Link from "next/link";
import { Section, Eyebrow, Heading, Lead, Pill, FeatureCard, Stat, CTABand } from "@/components/marketing/sections";
import {
  ArrowRight, Compass, Terminal, ShieldCheck, Wallet, Bot, Scale, Sparkles, Lock,
  Cpu, EyeOff, DoorClosed, BookOpen, Boxes,
} from "lucide-react";
import { JsonLd } from "@/components/marketing/json-ld";
import { pageMetadata } from "@/lib/seo";
import { breadcrumbLd } from "@/lib/structured-data";
import { BETA_AGENTS, BETA_MEANING, STABLE_NAMES } from "@/lib/supported-agents";

export const metadata: Metadata = pageMetadata({
  title: "About — our mission to make AI adoption safe",
  description:
    "CAGIS exists to make AI agent adoption safe: on-device security, privacy-preserving DLP and auditable governance, built in the open under AGPL-3.0.",
  path: "/about",
  keywords: [
    "about CAGIS", "open source AI security project", "AI agent governance", "enterprise AI safety",
    "on-device AI security", "AI containment", "responsible AI adoption",
  ],
});

const PILLARS = [
  { k: "C", word: "Cost", desc: "Token and spend metering, budgets, adoption analytics, and an ROI view — so AI value is measured, not assumed." },
  { k: "A", word: "Agent", desc: `Claude Code and Codex on the endpoint, ${BETA_AGENTS.length} more agents in beta with coverage that differs by agent, plus MCP tool calls from hosted surfaces through the optional gateway — under one policy.` },
  { k: "G", word: "Governance", desc: "A native allow / ask / deny policy, every decision audited and attributed to a user and session." },
  { k: "I", word: "Intelligence", desc: "Detection that understands intent — chains, obfuscation, and behavior — plus session-quality scoring, not just keywords." },
  { k: "S", word: "Security", desc: "A 60-rule behavioral catalog enforced on-device, even offline — and an error in the gate fails closed." },
];

const PRINCIPLES = [
  { icon: Cpu, title: "On-device by default", body: "Threat detection runs on the endpoint, and a local policy keeps enforcing even offline. Online, your server's policy decides — and the on-device checks can only tighten its verdict." },
  { icon: EyeOff, title: "Privacy-preserving", body: "No vendor cloud: endpoints report only to the server you run. On Claude Code, a secret typed into a prompt is blocked (on the other agents, prompt DLP differs by agent), and what your server stores is redacted — secrets tokenized, PII masked — and encrypted." },
  { icon: DoorClosed, title: "Fail closed", body: "An error inside the gate denies rather than allows, and an unreachable server falls back to local policy, so an outage can't quietly become an approval. A hook that can't run at all is flagged, not hidden." },
  { icon: BookOpen, title: "Open by default", body: "A security tool has to be auditable. Every rule, every decision path, and every line that runs on your endpoints is public under AGPL-3.0 — and you can run all of it yourself, with nothing held back." },
];

export default function About() {
  return (
    <>
      <JsonLd data={breadcrumbLd([{ name: "Home", path: "/" }, { name: "About", path: "/about" }])} />
      {/* Hero */}
      <section className="relative overflow-hidden border-b border-border/60">
        <div className="pointer-events-none absolute inset-0 bg-brand-gradient opacity-[0.05]" />
        <div className="pointer-events-none absolute -top-44 left-1/2 h-[36rem] w-[36rem] -translate-x-1/2 rounded-full bg-brand-gradient opacity-20 blur-[130px]" />
        <div className="relative mx-auto max-w-6xl px-6 py-20 text-center sm:py-28">
          <div className="mx-auto mb-6 inline-flex"><Pill tone="primary"><Compass className="h-3.5 w-3.5" /> Our mission</Pill></div>
          <h1 className="mx-auto max-w-4xl font-display text-5xl font-extrabold leading-[1.03] tracking-tight text-balance sm:text-6xl">
            Make enterprise AI adoption <span className="text-brand-gradient">safe.</span>
          </h1>
          <p className="mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-muted-foreground">
            CAGIS.ai is the open-source control plane for AI agents. We believe teams shouldn't have to
            choose between moving fast with AI and staying in control — so we built the guardrails that let
            them do both, and made them open source (AGPL-3.0): audit every line, self-host with full control
            of your data, and never get locked in. Guardrails for AI agents.
          </p>
          <div className="mt-9 flex flex-wrap items-center justify-center gap-3">
            <Link href="/open-source" className="inline-flex items-center gap-2 rounded-xl bg-brand-gradient px-6 py-3 text-sm font-semibold text-white shadow-card-md transition-transform hover:-translate-y-0.5">
              Why open source <ArrowRight className="h-4 w-4" />
            </Link>
            <Link href="/how-it-works" className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-6 py-3 text-sm font-semibold shadow-card transition-colors hover:bg-muted">
              See how it works
            </Link>
          </div>
        </div>
      </section>

      {/* Why now */}
      <Section className="!py-16">
        <div className="grid items-center gap-10 lg:grid-cols-2">
          <div>
            <Eyebrow>Why now</Eyebrow>
            <Heading className="mt-4">Agents got a terminal. Governance didn't keep up.</Heading>
            <Lead className="mt-4">
              In the space of a year, AI stopped suggesting code and started running it — reading files,
              executing shell commands, hitting the network, and calling tools at machine speed on every
              laptop. The productivity is real. But the controls enterprises rely on for people — approvals,
              audit, least privilege, DLP — were never wired up for an agent that acts thousands of times a day.
            </Lead>
            <Lead className="mt-4">
              That gap is where secrets leak into prompts, a prompt-injection turns into an exfiltration, and
              spend runs without attribution. CAGIS closes it — at the boundary where the agent actually acts.
            </Lead>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {[
              { icon: Terminal, t: "Agents act, not suggest", d: "Shell, files, network, and tools — at machine speed." },
              { icon: Bot, t: "Everywhere at once", d: "Every developer laptop, CI runner, and hosted surface." },
              { icon: ShieldCheck, t: "Human controls don't fit", d: "Approvals and audit built for people, not agents." },
              { icon: Wallet, t: "Invisible cost & risk", d: "No policy, no trail, no idea what it's spending." },
            ].map((x) => (
              <div key={x.t} className="rounded-xl border border-border bg-card p-5 shadow-card">
                <x.icon className="h-5 w-5 text-primary" />
                <div className="mt-3 font-semibold">{x.t}</div>
                <div className="mt-1 text-sm text-muted-foreground">{x.d}</div>
              </div>
            ))}
          </div>
        </div>
      </Section>

      {/* What CAGIS stands for */}
      <section className="border-y border-border bg-muted/40">
        <Section>
          <div className="text-center">
            <Eyebrow className="justify-center">What CAGIS stands for</Eyebrow>
            <Heading className="mt-4">Five disciplines, one name</Heading>
            <Lead className="mx-auto mt-3 max-w-2xl">
              The name is the mandate. Cost, Agent, Governance, Intelligence, Security — the five things an
              enterprise has to get right to adopt AI with confidence, brought together in one control plane.
            </Lead>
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

      {/* Cages philosophy */}
      <Section>
        <div className="grid items-center gap-10 lg:grid-cols-[1.1fr_1fr]">
          <div>
            <Eyebrow>The philosophy</Eyebrow>
            <Heading className="mt-4">Cages that contain, not cages that confine</Heading>
            <Lead className="mt-4">
              Our name carries a second meaning. A good cage isn't a prison — it's the containment that makes
              powerful things safe to keep close. We design for exactly that: control without unnecessary
              restriction. The overwhelming majority of what an agent does is useful, and it should stay fast.
            </Lead>
            <Lead className="mt-4">
              So CAGIS doesn't slow the work down — it draws a boundary around the small set of actions that
              could actually cause harm, and holds the line there. Wipe a disk, phone home, send a secret out,
              move laterally: those meet a decision where the agent&apos;s hooks allow it. Everything else just runs.
            </Lead>
          </div>
          <div className="rounded-2xl border border-border bg-card p-6 shadow-card sm:p-8">
            <div className="flex items-center gap-2">
              <Scale className="h-5 w-5 text-primary" />
              <div className="font-display text-lg font-semibold">Containment, not restriction</div>
            </div>
            <ul className="mt-5 space-y-4 text-sm">
              {[
                { t: "Fast by default", d: "The safe majority of agent actions never sees friction." },
                { t: "Sharp at the edge", d: "Only genuinely risky actions meet a policy decision." },
                { t: "On-device checks only tighten", d: "They can raise your server's verdict, never lower it." },
                { t: "Always attributed", d: "Every decision is audited to a user and a session." },
              ].map((r) => (
                <li key={r.t} className="flex gap-3">
                  <span className="mt-1 grid h-6 w-6 shrink-0 place-items-center rounded-md bg-primary/10 text-primary"><Lock className="h-3.5 w-3.5" /></span>
                  <div>
                    <div className="font-semibold">{r.t}</div>
                    <div className="mt-0.5 text-muted-foreground">{r.d}</div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </Section>

      {/* Principles */}
      <section className="border-y border-border bg-muted/40">
        <Section>
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">Principles</Eyebrow>
            <Heading className="mt-4">The convictions we build on</Heading>
            <Lead className="mt-3">Four commitments that shape every design decision — from where a check runs to how the code is licensed.</Lead>
          </div>
          <div className="mt-12 grid gap-5 sm:grid-cols-2">
            {PRINCIPLES.map((p) => <FeatureCard key={p.title} icon={p.icon} title={p.title}>{p.body}</FeatureCard>)}
          </div>
        </Section>
      </section>

      {/* Vision / stats */}
      <Section>
        <div className="mx-auto max-w-2xl text-center">
          <Eyebrow className="justify-center">The vision</Eyebrow>
          <Heading className="mt-4">A world where AI is trusted because it's governed</Heading>
          <Lead className="mt-3">
            We want AI adoption to be a decision leaders make with confidence, not anxiety — because the
            controls are already in place, working quietly on every endpoint.
          </Lead>
        </div>
        <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Stat value="100%" label="Gated actions evaluated" sub="on-device, before they run" />
          <Stat value="0" label="Vendor clouds" sub="endpoints report only to your server" />
          <Stat value="60+" label="Threat rules" sub="+ multi-step chains" />
          <Stat value="1" label="Command to deploy" sub="dependency-free, offline-capable" />
        </div>
        <div className="mt-10">
          <div className="rounded-2xl border border-border bg-card p-8 shadow-card sm:p-10">
            <div className="grid items-center gap-8 lg:grid-cols-[1.2fr_1fr]">
              <div>
                <Eyebrow>One control plane</Eyebrow>
                <Heading as="h3" className="mt-4 text-2xl sm:text-3xl">Built to reach the agents you run</Heading>
                <Lead className="mt-3 text-base">From the terminal to hosted surfaces — governed by one policy, one audit trail, one console, and deployed in a single command.</Lead>
                <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                  {STABLE_NAMES} are stable. The {BETA_AGENTS.length} agents in beta are {BETA_MEANING}, and
                  what CAGIS can enforce differs by agent.{" "}
                  <Link href="/features#supported-agents" className="inline-flex items-center gap-1 font-semibold text-primary hover:underline">
                    See which agents, and what each enforces <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                </p>
                <div className="mt-5 flex flex-wrap gap-3">
                  <Pill tone="primary"><Sparkles className="h-3.5 w-3.5" /> Intelligent detection</Pill>
                  <Pill tone="primary"><Boxes className="h-3.5 w-3.5" /> Fleet governance</Pill>
                  <Pill tone="primary"><Lock className="h-3.5 w-3.5" /> Zero-dependency gate</Pill>
                </div>
              </div>
              <div className="rounded-xl border border-border bg-sidebar p-5 font-mono text-sm text-white/90 shadow-card">
                <div className="text-xs text-sidebar-muted"># one command, from your own server — dependency-free</div>
                <div className="mt-2 break-all">curl -fsSL https://&lt;your-cagis-host&gt;/install.sh | sh</div>
                <div className="mt-4 flex items-center gap-2 text-xs text-success"><ShieldCheck className="h-3.5 w-3.5" /> endpoint governed</div>
              </div>
            </div>
          </div>
        </div>
      </Section>

      <CTABand
        title="Let's bring your AI agents under control."
        body="See the mission in action on your own infrastructure — threat detection, DLP, and approval policy governing your agents, free and open source."
      />
    </>
  );
}
