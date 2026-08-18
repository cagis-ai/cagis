"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { getToken } from "@/lib/api";
import {
  ShieldCheck, ArrowRight, Boxes, ScrollText, Eye, Wallet, GitBranch, Terminal,
  Lock, Radar, Fingerprint, Network,
} from "lucide-react";

const PILLARS = [
  { k: "C", word: "Cost", desc: "Per-user & per-team token and spend metering, budgets, and an optional LLM proxy." },
  { k: "A", word: "Agent", desc: "First-class governance for Claude Code, Codex, and hosted AI surfaces." },
  { k: "G", word: "Governance", desc: "Native approval policy — auto-approve, explicit-approval, or deny — with full audit." },
  { k: "I", word: "Intelligence", desc: "Behavioral threat detection, DLP, and fleet inventory without slowing the agent." },
  { k: "S", word: "Security", desc: "60-rule threat catalog, multi-step chains, shell-AST de-obfuscation, secret tokenization." },
];

const FEATURES = [
  { icon: Radar, title: "Behavioral threat detection", body: "A 60-rule catalog spanning recon, execution, impact, credential access, defense-evasion, C2, lateral movement, and supply-chain — enforced on-device, even offline." },
  { icon: GitBranch, title: "Multi-step chain detection", body: "Correlates a session's actions to catch attacks that span calls: read a secret → exfiltrate it, disable defenses → egress, steal creds → move laterally." },
  { icon: Fingerprint, title: "Shell-AST de-obfuscation", body: "A linear POSIX tokenizer resolves quoting, ${IFS}, comments, and metacharacter splitting so evasions can't hide a dangerous action from the rules." },
  { icon: Eye, title: "PII & secret DLP", body: "Secrets are swapped for reversible vault tokens before the model, logs, or wire ever see them — only detector metadata leaves the machine." },
  { icon: ScrollText, title: "Native approval policy", body: "Allow, deny, or defer to the agent's own permission prompt. No custom dialogs. The gate fails closed — a crashed hook never means allow." },
  { icon: Wallet, title: "Cost & inventory", body: "Per-user and per-team spend, budgets, adoption analytics, and a fleet-wide inventory of the AI assets on every endpoint." },
];

export default function Landing() {
  const router = useRouter();
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    if (getToken()) router.replace("/dashboard");
    else setChecked(true);
  }, [router]);
  if (!checked) return null;

  return (
    <div className="min-h-screen bg-background">
      {/* Top bar */}
      <header className="sticky top-0 z-20 border-b border-border/60 bg-background/80 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-2">
            <div className="grid h-8 w-8 place-items-center rounded-lg bg-brand-gradient text-white shadow-card">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <span className="text-lg font-bold tracking-tight">CAGIS<span className="text-primary">.ai</span></span>
          </div>
          <Link href="/login" className="inline-flex items-center gap-1.5 rounded-lg bg-foreground px-4 py-2 text-sm font-semibold text-background transition-opacity hover:opacity-90">
            Sign in <ArrowRight className="h-4 w-4" />
          </Link>
        </div>
      </header>

      {/* Hero */}
      <section className="relative overflow-hidden">
        <div className="pointer-events-none absolute inset-0 bg-brand-gradient opacity-[0.06]" />
        <div className="pointer-events-none absolute -top-40 left-1/2 h-[36rem] w-[36rem] -translate-x-1/2 rounded-full bg-brand-gradient opacity-20 blur-[120px]" />
        <div className="relative mx-auto max-w-6xl px-6 py-24 text-center">
          <div className="mx-auto mb-6 inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-muted-foreground shadow-card">
            <span className="h-1.5 w-1.5 rounded-full bg-success" /> Governance · Security · Cost — for AI coding agents
          </div>
          <h1 className="mx-auto max-w-3xl text-5xl font-extrabold leading-[1.05] tracking-tight sm:text-6xl">
            Intelligent AI, <span className="text-brand-gradient">under control.</span>
          </h1>
          <p className="mx-auto mt-6 max-w-2xl text-lg text-muted-foreground">
            CAGIS.ai is the control plane for AI coding agents. Every risky action is evaluated on the
            endpoint against your policy, secrets are tokenized before they leak, and every decision is
            audited — where AI intelligence meets governance, security, and cost control.
          </p>
          <div className="mt-9 flex items-center justify-center gap-3">
            <Link href="/login" className="inline-flex items-center gap-2 rounded-xl bg-brand-gradient px-6 py-3 text-sm font-semibold text-white shadow-card-md transition-transform hover:-translate-y-0.5">
              Open dashboard <ArrowRight className="h-4 w-4" />
            </Link>
            <a href="#capabilities" className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-6 py-3 text-sm font-semibold shadow-card transition-colors hover:bg-muted">
              See how it works
            </a>
          </div>

          {/* Gate flow chip row */}
          <div className="mx-auto mt-16 flex max-w-3xl flex-wrap items-center justify-center gap-3 text-sm">
            <FlowChip icon={Terminal} label="Agent action" />
            <Arrow />
            <FlowChip icon={ShieldCheck} label="CAGIS gate" accent />
            <Arrow />
            <span className="rounded-lg bg-success/10 px-3 py-1.5 font-medium text-success">allow</span>
            <span className="rounded-lg bg-warning/10 px-3 py-1.5 font-medium" style={{ color: "hsl(var(--warning))" }}>ask</span>
            <span className="rounded-lg bg-destructive/10 px-3 py-1.5 font-medium text-destructive">deny</span>
          </div>
        </div>
      </section>

      {/* CAGIS pillars */}
      <section className="mx-auto max-w-6xl px-6 py-16">
        <h2 className="text-center text-sm font-semibold uppercase tracking-wider text-muted-foreground">What CAGIS stands for</h2>
        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          {PILLARS.map((p) => (
            <div key={p.k} className="rounded-xl border border-border bg-card p-5 shadow-card transition-shadow hover:shadow-card-md">
              <div className="grid h-10 w-10 place-items-center rounded-lg bg-brand-gradient text-lg font-extrabold text-white">{p.k}</div>
              <div className="mt-3 font-semibold">{p.word}</div>
              <p className="mt-1 text-sm text-muted-foreground">{p.desc}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Capabilities */}
      <section id="capabilities" className="border-t border-border bg-muted/40 py-20">
        <div className="mx-auto max-w-6xl px-6">
          <div className="mx-auto max-w-2xl text-center">
            <h2 className="text-3xl font-bold tracking-tight">Containment, not restriction</h2>
            <p className="mt-3 text-muted-foreground">
              Enterprise-grade guardrails that keep agents fast and useful — while making sure they can't
              read a secret, wipe a disk, or phone home without you knowing.
            </p>
          </div>
          <div className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map((f) => {
              const Icon = f.icon;
              return (
                <div key={f.title} className="group rounded-xl border border-border bg-card p-6 shadow-card transition-all hover:-translate-y-0.5 hover:shadow-card-md">
                  <div className="grid h-11 w-11 place-items-center rounded-lg bg-primary/10 text-primary transition-colors group-hover:bg-primary group-hover:text-white">
                    <Icon className="h-5 w-5" />
                  </div>
                  <h3 className="mt-4 font-semibold">{f.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{f.body}</p>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Reach + CTA */}
      <section className="mx-auto max-w-6xl px-6 py-20">
        <div className="relative overflow-hidden rounded-2xl bg-sidebar px-8 py-14 text-center shadow-card-lg">
          <div className="pointer-events-none absolute -right-20 -top-20 h-72 w-72 rounded-full bg-brand-gradient opacity-30 blur-[100px]" />
          <div className="relative">
            <div className="flex items-center justify-center gap-6 text-sidebar-foreground">
              <Badge icon={Terminal} label="Claude Code" />
              <Badge icon={Boxes} label="Codex" />
              <Badge icon={Network} label="Hosted surfaces" />
              <Badge icon={Lock} label="Zero-dep binary" />
            </div>
            <h2 className="mt-8 text-3xl font-bold tracking-tight text-white">One command to govern an endpoint.</h2>
            <p className="mx-auto mt-3 max-w-xl text-sidebar-foreground">
              Install the on-device gate in seconds — Node-free — and every agent on the machine is
              covered, online or off.
            </p>
            <div className="mx-auto mt-6 max-w-lg rounded-xl border border-white/10 bg-black/30 px-4 py-3 text-left font-mono text-sm text-white/90">
              curl -fsSL https://get.cagis.ai/install.sh | sh
            </div>
            <Link href="/login" className="mt-8 inline-flex items-center gap-2 rounded-xl bg-white px-6 py-3 text-sm font-semibold text-sidebar transition-transform hover:-translate-y-0.5">
              Get started <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
        </div>
      </section>

      <footer className="border-t border-border py-8">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 text-sm text-muted-foreground">
          <span className="font-semibold text-foreground">CAGIS<span className="text-primary">.ai</span></span>
          <span>Intelligent AI, under control.</span>
        </div>
      </footer>
    </div>
  );
}

function FlowChip({ icon: Icon, label, accent }: { icon: any; label: string; accent?: boolean }) {
  return (
    <span className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 font-medium shadow-card ${accent ? "border-primary/30 bg-primary/10 text-primary" : "border-border bg-card"}`}>
      <Icon className="h-4 w-4" /> {label}
    </span>
  );
}
function Arrow() {
  return <ArrowRight className="h-4 w-4 text-muted-foreground" />;
}
function Badge({ icon: Icon, label }: { icon: any; label: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm font-medium">
      <Icon className="h-4 w-4 text-primary" /> {label}
    </span>
  );
}
