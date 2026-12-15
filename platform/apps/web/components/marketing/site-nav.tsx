"use client";
import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Logo } from "@/components/brand/logo";
import { cn } from "@/lib/utils";
import { Menu, X, ArrowRight } from "lucide-react";
import { Github } from "@/components/brand/github-icon";
import { REPO_URL } from "@/lib/site";

const REPO = REPO_URL;
// Where the primary button goes: straight to the self-hosting steps. There is no sales funnel to enter.
const GET_STARTED = "/open-source#self-host";

const LINKS = [
  { href: "/features", label: "Features" },
  { href: "/how-it-works", label: "How it works" },
  { href: "/open-source", label: "Open source" },
  { href: "/about", label: "About" },
  { href: "/contact", label: "Contact" },
];

export function SiteNav() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  return (
    <header className="sticky top-0 z-40 border-b border-border/60 bg-background/85 backdrop-blur-md">
      <nav className="mx-auto flex max-w-6xl items-center justify-between px-6 py-3.5">
        <Link href="/" aria-label="CAGIS.ai home"><Logo /></Link>

        <div className="hidden items-center gap-1 md:flex">
          {LINKS.map((l) => {
            const active = pathname === l.href;
            return (
              <Link key={l.href} href={l.href} aria-current={active ? "page" : undefined} className={cn(
                "rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
              )}>
                {l.label}
              </Link>
            );
          })}
        </div>

        <div className="hidden items-center gap-2 md:flex">
          <a href={REPO} target="_blank" rel="noreferrer" aria-label="CAGIS on GitHub" title="Open source on GitHub" className="rounded-lg p-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
            <Github className="h-5 w-5" />
          </a>
          <Link href="/login" className="rounded-lg px-3.5 py-2 text-sm font-semibold text-foreground transition-colors hover:bg-muted">
            Log in
          </Link>
          <Link href={GET_STARTED} className="inline-flex items-center gap-1.5 rounded-lg bg-brand-gradient px-4 py-2 text-sm font-semibold text-white shadow-card transition-transform hover:-translate-y-0.5">
            Get started <ArrowRight className="h-4 w-4" />
          </Link>
        </div>

        <button className="rounded-lg p-2 text-foreground md:hidden" onClick={() => setOpen((v) => !v)} aria-label="Toggle menu" aria-expanded={open} aria-controls="site-mobile-menu">
          {open ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
        </button>
      </nav>

      {open && (
        <div id="site-mobile-menu" className="border-t border-border bg-background px-6 py-4 md:hidden">
          <div className="flex flex-col gap-1">
            {LINKS.map((l) => {
              const active = pathname === l.href;
              return (
                <Link key={l.href} href={l.href} onClick={() => setOpen(false)} aria-current={active ? "page" : undefined} className={cn(
                  "rounded-lg px-3 py-2.5 text-sm font-medium hover:bg-muted hover:text-foreground",
                  active ? "bg-muted text-foreground" : "text-muted-foreground",
                )}>
                  {l.label}
                </Link>
              );
            })}
            <div className="mt-2 flex flex-col gap-2 border-t border-border pt-3">
              <a href={REPO} target="_blank" rel="noreferrer" onClick={() => setOpen(false)} className="inline-flex items-center justify-center gap-2 rounded-lg border border-border px-4 py-2.5 text-center text-sm font-semibold"><Github className="h-4 w-4" /> Open source on GitHub</a>
              <Link href="/login" onClick={() => setOpen(false)} className="rounded-lg border border-border px-4 py-2.5 text-center text-sm font-semibold">Log in</Link>
              <Link href={GET_STARTED} onClick={() => setOpen(false)} className="rounded-lg bg-brand-gradient px-4 py-2.5 text-center text-sm font-semibold text-white">Get started</Link>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
