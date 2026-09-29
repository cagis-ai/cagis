import Link from "next/link";
import { Logo } from "@/components/brand/logo";

const COLS = [
  {
    title: "Product",
    links: [
      { href: "/features", label: "Features" },
      { href: "/how-it-works", label: "How it works" },
      { href: "/pricing", label: "Pricing" },
      { href: "/login", label: "Log in" },
    ],
  },
  {
    title: "Company",
    links: [
      { href: "/about", label: "About us" },
      { href: "/contact", label: "Contact" },
      { href: "/contact", label: "Request a demo" },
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
      <div className="mx-auto grid max-w-6xl gap-10 px-6 py-14 md:grid-cols-[1.4fr_repeat(3,1fr)]">
        <div>
          <Logo />
          <p className="mt-4 max-w-xs text-sm text-muted-foreground">
            The enterprise control plane for AI agents — guardrails, governance, and cost control,
            without slowing your teams down.
          </p>
        </div>
        {COLS.map((col) => (
          <div key={col.title}>
            <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{col.title}</div>
            <ul className="mt-3 space-y-2">
              {col.links.map((l, i) => (
                <li key={i}>
                  <Link href={l.href} className="text-sm text-foreground/80 transition-colors hover:text-primary">{l.label}</Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="border-t border-border">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-2 px-6 py-5 text-sm text-muted-foreground sm:flex-row">
          <span>© {new Date().getFullYear()} CAGIS.ai — Cost · Agent · Governance · Intelligence · Security.</span>
          <span>Guardrails for AI agents.</span>
        </div>
      </div>
    </footer>
  );
}
