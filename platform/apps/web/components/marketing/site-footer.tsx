import Link from "next/link";
import { Github } from "@/components/brand/github-icon";
import { Logo } from "@/components/brand/logo";
import { REPO, REPO_URL } from "@/lib/site";

const COLS = [
  {
    title: "Product",
    links: [
      { href: "/features", label: "Features" },
      { href: "/how-it-works", label: "How it works" },
      { href: "/open-source", label: "Open source" },
      { href: "/login", label: "Log in" },
    ],
  },
  {
    title: "Source",
    links: [
      { href: REPO_URL, label: "Code on GitHub" },
      { href: REPO.license, label: "License (AGPL-3.0)" },
      { href: REPO.deploy, label: "Self-host guide" },
      { href: REPO.contributing, label: "Contributing" },
      { href: REPO.security, label: "Security policy" },
    ],
  },
  {
    title: "Project",
    links: [
      { href: "/about", label: "About us" },
      { href: "/contact", label: "Contact" },
      { href: REPO.discussions, label: "Discussions" },
      { href: REPO.issues, label: "Report a bug" },
    ],
  },
  {
    title: "Platform",
    links: [
      { href: "/features#security", label: "Security" },
      { href: "/features#governance", label: "Governance" },
      { href: "/features#cost", label: "Cost control" },
      { href: "/features#quality", label: "Quality & ROI" },
      { href: "/how-it-works", label: "Architecture" },
    ],
  },
];

export function SiteFooter() {
  return (
    <footer className="border-t border-border bg-muted/30">
      <div className="mx-auto grid max-w-6xl gap-10 px-6 py-14 md:grid-cols-[1.4fr_repeat(4,1fr)]">
        <div>
          <Logo />
          <p className="mt-4 max-w-xs text-sm text-muted-foreground">
            The open-source control plane for AI agents — guardrails, governance, and cost control,
            without slowing your teams down. Free to self-host under AGPL-3.0.
          </p>
        </div>
        {COLS.map((col) => (
          <div key={col.title}>
            <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{col.title}</div>
            <ul className="mt-3 space-y-2">
              {col.links.map((l, i) => (
                <li key={i}>
                  {l.href.startsWith("http")
                    ? <a href={l.href} target="_blank" rel="noreferrer" className="text-sm text-foreground/80 transition-colors hover:text-primary">{l.label}</a>
                    : <Link href={l.href} className="text-sm text-foreground/80 transition-colors hover:text-primary">{l.label}</Link>}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="border-t border-border">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-3 px-6 py-5 text-sm text-muted-foreground sm:flex-row">
          <span>© {new Date().getFullYear()} CAGIS.ai — Cost · Agent · Governance · Intelligence · Security.</span>
          <div className="flex items-center gap-4">
            <a href={REPO_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 transition-colors hover:text-primary"><Github className="h-4 w-4" /> Open source · AGPL-3.0</a>
            <span>Guardrails for AI agents.</span>
          </div>
        </div>
      </div>
    </footer>
  );
}
