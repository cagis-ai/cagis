import type { Metadata } from "next";
import Link from "next/link";
import { Fragment } from "react";
import { Section, Eyebrow, Heading, Lead, Pill, CTABand } from "@/components/marketing/sections";
import { CommandBlock } from "@/components/marketing/command-block";
import { JsonLd } from "@/components/marketing/json-ld";
import { Github } from "@/components/brand/github-icon";
import {
  ArrowRight, Scale, Server, Container, Boxes, Check, MessagesSquare, Bug, GitPullRequest, ShieldCheck, Terminal,
} from "lucide-react";
import { pageMetadata } from "@/lib/seo";
import { breadcrumbLd, faqLd } from "@/lib/structured-data";
import { BETA_AGENTS, BETA_MEANING, UNTESTED } from "@/lib/supported-agents";
import { InlineCode } from "@/components/marketing/inline-code";
import { CONTACT_EMAIL, REPO, REPO_URL } from "@/lib/site";

export const metadata: Metadata = pageMetadata({
  title: "Free, self-hosted, open-source AI agent governance",
  description:
    "Free, open-source (AGPL-3.0) AI agent governance you self-host: one edition, every feature, no seat cap. Runs on one host, Docker Compose or Kubernetes.",
  path: "/open-source",
  keywords: [
    "open source AI agent governance", "self-hosted AI security", "AGPL AI governance", "free AI agent security",
    "self-host Claude Code governance", "open source AI guardrails", "open source DLP for AI",
    "AI governance Docker Compose", "AI governance Kubernetes",
  ],
});

const INCLUDED = [
  "Every feature — one edition, nothing held back",
  "Your infrastructure, your data",
  "No license fee, no seat cap, no usage limit",
  "Source you can audit line by line",
];

// Three supported ways to run the platform. Commands mirror the repo's own docs (platform/DEPLOY.md and
// platform/deploy/k8s/README.md) and every step a first run needs is shown — if a script is renamed
// there, change it here. `copy` is what the Copy button yields: a single pasteable line that stops on failure.
const MODES: { icon: typeof Server; name: string; blurb: string; lines: string[]; copy?: string }[] = [
  {
    icon: Server,
    name: "Single host",
    blurb: "A VM or bare server. The scripts install prerequisites, generate secrets, migrate the database, build, create the first admin, run CAGIS as systemd services, and put nginx with a Let's Encrypt certificate in front.",
    lines: [
      // /srv, not a home directory: the systemd units run as an unprivileged 'cagis' user from this tree.
      `sudo git clone ${REPO_URL} /srv/CAGIS && sudo chown -R "$(id -un)" /srv/CAGIS && cd /srv/CAGIS`,
      "# bare server? install Node 22, PostgreSQL 16 and nginx first:",
      "sudo ./provision.sh",
      "# secrets, dependencies, database, build, first admin:",
      "./setup.sh",
      "# run the API and dashboard as systemd services:",
      "sudo platform/deploy/systemd/install-systemd.sh",
      "# nginx + Let's Encrypt for your domain (point its DNS here first):",
      "sudo ./setup-nginx.sh <your-domain> --email=you@<your-domain>",
      "# rebuild the web with the public URL, then restart:",
      "(cd platform && npm run build --workspace @cagis/web) && sudo systemctl restart cagis-web cagis-api",
      "# later updates — pull, migrate, build, restart, health-check:",
      "sudo ./deploy.sh",
      "# just trying it out? skip systemd and nginx: ./start.sh --prod",
    ],
    copy: `sudo git clone ${REPO_URL} /srv/CAGIS && sudo chown -R "$(id -un)" /srv/CAGIS && cd /srv/CAGIS && ./setup.sh && sudo platform/deploy/systemd/install-systemd.sh`,
  },
  {
    icon: Container,
    name: "Docker Compose",
    blurb: "One CAGIS image runs the API, dashboard and both gateways, next to stock nginx and Postgres containers, on http://localhost:8080.",
    lines: [
      // Secrets are written ONCE and reused: regenerating SESSION_SECRET on a later `up` would make stored
      // secrets undecryptable and break the audit chain, so they must not be inlined on the command.
      "# one time: stable secrets in .env (Compose reads it automatically)",
      "grep -q '^SESSION_SECRET=' .env 2>/dev/null || printf 'SESSION_SECRET=%s\\nCAGIS_GATEWAY_SECRET=%s\\nCAGIS_CHAIN_KEY=%s\\n' \\",
      '  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >> .env',
      "docker compose -f docker-compose.stack.yml up --build",
      "# then create the first org and admin:",
      "docker compose -f docker-compose.stack.yml exec api node scripts/seed-admin.mjs",
    ],
    // `up` stays in the foreground, so Copy gives the secrets step + `up`; the seed command above is run
    // afterwards from a second terminal.
    copy: "grep -q '^SESSION_SECRET=' .env 2>/dev/null || printf 'SESSION_SECRET=%s\\nCAGIS_GATEWAY_SECRET=%s\\nCAGIS_CHAIN_KEY=%s\\n' \"$(openssl rand -hex 32)\" \"$(openssl rand -hex 32)\" \"$(openssl rand -hex 32)\" >> .env; docker compose -f docker-compose.stack.yml up --build",
  },
  {
    icon: Boxes,
    name: "Kubernetes",
    blurb: "Kustomize manifests for one image: a migrate init container, Services and ingress, plus a one-shot Job that creates the first admin. Works with plain kubectl or GitOps (ArgoCD).",
    lines: [
      "cd platform/deploy/k8s",
      "# build and push the image, set it in kustomization.yaml, then:",
      "kubectl apply -f 00-namespace.yaml",
      "# copy secret.example.yaml to secret.yaml and fill it in (or run ./gen-secret.sh):",
      "kubectl apply -f secret.yaml",
      "kubectl apply -k .",
      // jobs.yaml is applied outside kustomize, so it must be pointed at the pushed image by hand.
      "# create the first admin (run once), with the image you pushed:",
      "sed 's|image: cagis:stack|image: <registry>/cagis:<tag>|' jobs.yaml | kubectl apply -f -",
    ],
    // Chained with && so that a missing secret.yaml stops the run instead of deploying pods that cannot start.
    copy: "cd platform/deploy/k8s && kubectl apply -f 00-namespace.yaml && kubectl apply -f secret.yaml && kubectl apply -k . && sed 's|image: cagis:stack|image: <registry>/cagis:<tag>|' jobs.yaml | kubectl apply -f -",
  },
];

const LICENSE_POINTS = [
  { t: "Use it for anything", d: "Run CAGIS for any purpose, commercial use included, at no cost and with no seat or usage limits." },
  { t: "Read and change it", d: "The full source is yours to audit, modify, and extend — the rule catalog, the gate, the API, the dashboard." },
  { t: "Share alike", d: "If you distribute a modified version, or let other people use one over a network, AGPL-3.0 asks you to make your changes available under the same license." },
  { t: "Bring your own name", d: "The CAGIS name and logo are trademarks. A fork or redistribution needs its own branding, and can say it is based on CAGIS." },
];

const COMMUNITY = [
  { icon: MessagesSquare, href: REPO.discussions, t: "Discussions", d: "Ask a question, compare notes on self-hosting, or float an idea." },
  { icon: Bug, href: REPO.issues, t: "Issues", d: "Report a bug or request a feature, with what you saw and what you expected." },
  { icon: GitPullRequest, href: REPO.contributing, t: "Contributing", d: "Dev setup, the test bar, and the commit sign-off we ask for." },
  { icon: ShieldCheck, href: REPO.security, t: "Security policy", d: "How to report a vulnerability privately, and what happens next." },
];

// Rendered visibly below AND emitted as FAQPage structured data from this one array, so the markup can
// never claim an answer the page doesn't show. `backticks` mark inline code (rendered as <code>, dropped from
// the markup); `link` turns the first occurrence of its text into a link on the page.
type Faq = { q: string; a: string; link?: { text: string; href: string } };
const FAQS: readonly Faq[] = [
  {
    q: "Is CAGIS really free?",
    a: "Yes. CAGIS is open source under AGPL-3.0. There is no license fee, no seat cap, and no usage limit — you run it on your own infrastructure and pay only for the servers you already operate.",
  },
  {
    q: "Is there a paid or enterprise edition?",
    a: "No. There is one edition of CAGIS and it is the open-source one. Everything described on this site — threat detection, DLP, approval policy, audit, SSO, cost control, quality scoring — is in the public repository.",
  },
  {
    q: "Is there a hosted version?",
    a: "No. CAGIS is self-hosted: you deploy it in your own environment, so policy, audit data, and inventory stay under your control. There is no CAGIS-operated cloud to sign up for.",
  },
  {
    q: "What do I need to run it?",
    a: "For the server: a Linux or macOS host with Node.js 22.12 or newer and PostgreSQL 16 — the provision script installs both on a bare server — or Docker, or a Kubernetes cluster. For each endpoint: macOS or Linux with Node.js 22.6 or newer, which is all the dependency-free gate needs.",
  },
  {
    q: "Which AI agents does CAGIS govern?",
    link: { text: "the features page", href: "/features#supported-agents" },
    a: `Two agents are stable: Claude Code (shell commands, file writes and edits, web fetches, sub-agents and MCP tool calls, with allow, ask or deny) and the Codex CLI (shell commands, deny-only, so an ask is enforced as a deny; in beta, ${UNTESTED}: apply_patch file edits, MCP tool calls, prompt DLP, tool-output DLP, and the Codex IDE extension and desktop app). ${BETA_AGENTS.length} more are in beta — ${BETA_MEANING}: Cursor, GitHub Copilot (CLI), Gemini CLI, Google Antigravity, Devin, Windsurf (legacy Cascade hooks), Factory Droid, JetBrains Junie (CLI), Augment Auggie (CLI), Kiro (CLI) and Cline. What CAGIS can enforce differs by agent: most are deny-only, and some have no prompt or tool-output DLP — the features page lists each one. Wire an agent with \`cagis install --agent <id>\`, or every supported agent on the machine with \`cagis install --all-agents\`. An optional MCP gateway checks MCP tool calls from hosted surfaces such as claude.ai and Cowork against the same policy (ask is refused there, since there is no approval prompt); their built-in tools are not gated.`,
  },
  {
    q: "Does my data leave my environment?",
    a: "CAGIS has no vendor cloud: endpoints report only to the server you run — but they do send it content. Each gated action goes to your server for a decision, and by default forensic capture sends every turn's prompt and response text there too (in the Claude Code CLI, audit telemetry also sends the model request and response bodies). Your own CAGIS server tokenizes secrets and masks PII before keeping anything, keeps only bodies with a detection — for 30 days by default — and encrypts them at rest. To stop collecting content, turn off the Forensics capability on the dashboard's People page; CAGIS_NO_OTEL=1 at install, or `cagis otel off`, stops only the CLI telemetry. On Claude Code, a secret typed into a prompt is blocked on the endpoint; on the other agents, prompt DLP differs by agent (on Codex it is in beta, not yet tested against the live agent; the beta agent Augment Auggie has none). A secret in tool output is replaced with a CGS_… token in what Claude reads: for built-in tools on Claude Code 2.1.121 or later, and for MCP tools. On older clients, built-in tool output reaches the model unchanged and the model is told not to repeat the value. For Codex, a secret in shell or MCP output reaches the model as redacted text instead of the result — in beta, not yet tested against the live agent; on the beta agents, tool-output DLP differs by agent, and some have none. Either way the tool has already run, and the CLI's audit telemetry sees the original output. Integrations that call a third party — an LLM provider, a SIEM, the optional AI quality judge — are ones you configure and switch on.",
  },
  {
    q: "What does AGPL-3.0 mean for me?",
    a: "You can use, study, modify, and self-host CAGIS, including commercially. If you distribute a modified version, or let others use one over a network, the license asks you to publish your changes under the same terms. This is a summary, not legal advice — the LICENSE file is authoritative.",
  },
  {
    q: "How do I get help?",
    a: `Ask on GitHub Discussions, open an issue for bugs and feature requests, or email ${CONTACT_EMAIL}. Security vulnerabilities should be reported privately, as described in the security policy.`,
  },
  {
    q: "Can I contribute?",
    a: "Yes. Bug reports, documentation, detection rules, and pull requests are welcome. The contributing guide covers setup, the test bar, and the sign-off we ask for on commits.",
  },
];

/** A plain-text answer with its `code` spans as <code> and its link as a <Link> — JSX only, no HTML strings. */
function FaqAnswer({ faq }: { faq: Faq }) {
  const linked = (text: string, key: number) => {
    const at = faq.link ? text.indexOf(faq.link.text) : -1;
    if (!faq.link || at < 0) return <Fragment key={key}>{text}</Fragment>;
    return (
      <Fragment key={key}>
        {text.slice(0, at)}
        <Link href={faq.link.href} className="font-semibold text-primary hover:underline">{faq.link.text}</Link>
        {text.slice(at + faq.link.text.length)}
      </Fragment>
    );
  };
  return (
    <>
      {faq.a.split("`").map((part, i) => (i % 2
        ? <InlineCode key={i} className="text-xs text-foreground/80">{part}</InlineCode>
        : linked(part, i)))}
    </>
  );
}

export default function OpenSource() {
  return (
    <>
      <JsonLd data={breadcrumbLd([{ name: "Home", path: "/" }, { name: "Open source", path: "/open-source" }])} />
      <JsonLd data={faqLd(FAQS)} />

      {/* Hero */}
      <Section className="text-center !pb-8">
        <Eyebrow className="justify-center">Open source</Eyebrow>
        <Heading as="h1" className="mx-auto mt-4 max-w-3xl text-4xl sm:text-5xl">
          Free, open-source AI agent governance — <span className="text-brand-gradient">on your infrastructure.</span>
        </Heading>
        <Lead className="mx-auto mt-5 max-w-2xl">
          CAGIS is licensed under <strong className="text-foreground">AGPL-3.0</strong>. There is one edition,
          and it is the whole product: no license fee, no seat cap, no features reserved for a higher tier.
          Clone it, run it where your data already lives, and read every line that runs on your endpoints.
        </Lead>
        <div className="mt-7 flex flex-wrap items-center justify-center gap-2.5">
          <Pill tone="success"><Scale className="h-3.5 w-3.5" /> AGPL-3.0</Pill>
          <Pill tone="primary"><Server className="h-3.5 w-3.5" /> Self-hosted</Pill>
          <Pill tone="primary"><ShieldCheck className="h-3.5 w-3.5" /> Every feature included</Pill>
        </div>
        <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
          <a href={REPO_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 rounded-xl bg-brand-gradient px-6 py-3 text-sm font-semibold text-white shadow-card-md transition-transform hover:-translate-y-0.5">
            <Github className="h-4 w-4" /> View on GitHub
          </a>
          <a href="#self-host" className="inline-flex items-center gap-2 rounded-xl border border-border bg-card px-6 py-3 text-sm font-semibold shadow-card transition-colors hover:bg-muted">
            Self-hosting steps <ArrowRight className="h-4 w-4" />
          </a>
        </div>
      </Section>

      {/* What you get */}
      <Section className="!pt-4 !pb-0">
        <div className="rounded-2xl border border-border bg-muted/40 p-6 shadow-card sm:p-8">
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {INCLUDED.map((f) => (
              <li key={f} className="flex gap-2.5 text-sm font-medium"><Check className="mt-0.5 h-4 w-4 shrink-0 text-success" /><span>{f}</span></li>
            ))}
          </ul>
        </div>
      </Section>

      {/* Self-host */}
      <Section id="self-host" className="scroll-mt-20">
        <div className="mx-auto max-w-2xl text-center">
          <Eyebrow className="justify-center">Self-host</Eyebrow>
          <Heading className="mt-4">Three ways to run it</Heading>
          <Lead className="mt-3">
            One codebase and one image, deployed whichever way fits your environment. The single-host
            scripts and the Kubernetes init container apply database migrations on every start; Docker
            Compose creates the schema on a fresh database.
          </Lead>
        </div>
        {/* One full-width row per mode: shell commands need the width — side-by-side columns wrap them
            mid-token and they stop being readable (or copyable by eye). */}
        <div className="mt-12 space-y-5">
          {MODES.map((m) => (
            <div key={m.name} className="grid items-center gap-6 rounded-2xl border border-border bg-card p-6 shadow-card lg:grid-cols-[1fr_1.6fr] lg:p-8">
              <div>
                <div className="flex items-center gap-3">
                  <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary"><m.icon className="h-5 w-5" /></div>
                  <h3 className="font-display text-lg font-bold">{m.name}</h3>
                </div>
                <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{m.blurb}</p>
              </div>
              <div className="min-w-0"><CommandBlock lines={m.lines} copyText={m.copy} /></div>
            </div>
          ))}
        </div>
        <p className="mx-auto mt-8 max-w-2xl text-center text-sm text-muted-foreground">
          Putting it on a server? The{" "}
          <a href={REPO.deploy} target="_blank" rel="noreferrer" className="font-semibold text-primary hover:underline">deployment guide</a>{" "}
          covers systemd units, nginx and TLS, updates, and the environment variables for each mode; the{" "}
          <a href={REPO.k8s} target="_blank" rel="noreferrer" className="font-semibold text-primary hover:underline">Kubernetes README</a>{" "}
          walks through the manifests.
        </p>
      </Section>

      {/* Connect agents */}
      <section className="border-y border-border bg-muted/40">
        <Section>
          <div className="grid items-center gap-8 lg:grid-cols-[1.1fr_1fr]">
            <div>
              <Eyebrow>Then connect your agents</Eyebrow>
              <Heading className="mt-4">One command per endpoint</Heading>
              <Lead className="mt-3">
                Once your server is up, it serves its own installer. Run it on each machine and give it your
                CAGIS URL and an agent token from the dashboard. It wires Claude Code, and Codex if it is
                installed, and verifies the setup — the endpoint talks to your server, not ours. Then restart the
                agents it wired; Codex runs the CAGIS hooks only after you trust them in its{" "}
                <InlineCode className="text-base">/hooks</InlineCode> menu, and again whenever CAGIS changes them. Pass{" "}
                <InlineCode className="text-base">--all-agents</InlineCode> to wire the other supported agents on the machine
                too, beta ones included.
              </Lead>
              <Link href="/how-it-works" className="mt-6 inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline">
                See what the gate does on each action <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
            <div>
              <CommandBlock
                lines={[
                  "# served by your own server — asks for its URL + an agent token",
                  "curl -fsSL https://<your-cagis-host>/install.sh | sh",
                ]}
                copyText={"curl -fsSL https://<your-cagis-host>/install.sh | sh"}
              />
              <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground"><Terminal className="h-3.5 w-3.5" /> macOS and Linux. The gate is dependency-free and needs Node.js 22.6 or newer.</div>
            </div>
          </div>
        </Section>
      </section>

      {/* License */}
      <Section id="license" className="scroll-mt-20">
        <div className="grid gap-10 lg:grid-cols-[1fr_1.2fr]">
          <div>
            <Eyebrow>The license</Eyebrow>
            <Heading className="mt-4">AGPL-3.0, in plain words</Heading>
            <Lead className="mt-4">
              A security tool you cannot inspect is a tool you have to take on faith. The license keeps
              CAGIS inspectable — for you, and for everyone who builds on it.
            </Lead>
            <p className="mt-4 text-sm text-muted-foreground">
              This is a summary, not legal advice. The license text is the authority.
            </p>
            <a href={REPO.license} target="_blank" rel="noreferrer" className="mt-6 inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline">
              Read the license <ArrowRight className="h-4 w-4" />
            </a>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {LICENSE_POINTS.map((x) => (
              <div key={x.t} className="rounded-xl border border-border bg-card p-5 shadow-card">
                <h3 className="font-semibold">{x.t}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{x.d}</p>
              </div>
            ))}
          </div>
        </div>
      </Section>

      {/* Community */}
      <section className="border-y border-border bg-muted/40">
        <Section id="community" className="scroll-mt-20">
          <div className="mx-auto max-w-2xl text-center">
            <Eyebrow className="justify-center">Community</Eyebrow>
            <Heading className="mt-4">Built in the open</Heading>
            <Lead className="mt-3">
              Support, bug reports, and the roadmap all happen on GitHub, where everyone can see the answer.
              For anything private, email{" "}
              <a href={`mailto:${CONTACT_EMAIL}`} className="font-semibold text-primary hover:underline">{CONTACT_EMAIL}</a>.
            </Lead>
          </div>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {COMMUNITY.map((c) => (
              <a key={c.t} href={c.href} target="_blank" rel="noreferrer" className="group rounded-xl border border-border bg-card p-5 shadow-card transition-all hover:-translate-y-0.5 hover:shadow-card-md">
                <div className="grid h-10 w-10 place-items-center rounded-lg bg-primary/10 text-primary transition-colors group-hover:bg-primary group-hover:text-white"><c.icon className="h-5 w-5" /></div>
                <div className="mt-3 font-semibold">{c.t}</div>
                <p className="mt-1 text-sm text-muted-foreground">{c.d}</p>
              </a>
            ))}
          </div>
        </Section>
      </section>

      {/* FAQ */}
      <Section id="faq" className="scroll-mt-20">
        <div className="mx-auto max-w-2xl text-center">
          <Eyebrow className="justify-center">FAQ</Eyebrow>
          <Heading className="mt-4">Questions before you clone</Heading>
        </div>
        <div className="mx-auto mt-10 grid max-w-4xl gap-4 sm:grid-cols-2">
          {FAQS.map((f) => (
            <div key={f.q} className="rounded-xl border border-border bg-card p-5 shadow-card">
              <h3 className="font-semibold">{f.q}</h3>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground"><FaqAnswer faq={f} /></p>
            </div>
          ))}
        </div>
      </Section>

      <CTABand
        title="Clone it. Run it. Govern your first agent today."
        body="No account to create and nothing to buy — the repository is the product."
        primaryHref={REPO_URL}
        primaryLabel="View on GitHub"
        secondaryHref="/features"
        secondaryLabel="Explore the features"
      />
    </>
  );
}
