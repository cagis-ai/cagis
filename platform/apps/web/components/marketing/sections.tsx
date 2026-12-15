import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { REPO_URL } from "@/lib/site";

// Shared marketing building blocks so every public page uses the same rhythm, type scale, and spacing.

export function Section({ id, className, children }: { id?: string; className?: string; children: React.ReactNode }) {
  return (
    <section id={id} className={cn("mx-auto max-w-6xl px-6 py-16 sm:py-20", className)}>
      {children}
    </section>
  );
}

export function Eyebrow({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("flex items-center gap-2.5 text-xs font-semibold uppercase tracking-[0.14em] text-primary", className)}>
      <span className="h-px w-6 bg-primary/50" />
      {children}
    </div>
  );
}

export function Heading({ children, className, as: As = "h2" }: { children: React.ReactNode; className?: string; as?: any }) {
  return <As className={cn("font-display text-3xl font-bold tracking-tight text-balance sm:text-4xl", className)}>{children}</As>;
}

export function Lead({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={cn("text-lg leading-relaxed text-muted-foreground", className)}>{children}</p>;
}

export function Pill({ children, tone = "muted" }: { children: React.ReactNode; tone?: "muted" | "success" | "primary" }) {
  const cls = tone === "success" ? "border-success/25 bg-success/10 text-success"
    : tone === "primary" ? "border-primary/25 bg-primary/10 text-primary"
    : "border-border bg-card text-muted-foreground";
  return <span className={cn("inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium shadow-card", cls)}>{children}</span>;
}

export function FeatureCard({ icon: Icon, title, children, className }: { icon: any; title: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("group rounded-xl border border-border bg-card p-6 shadow-card transition-all hover:-translate-y-0.5 hover:shadow-card-md", className)}>
      <div className="grid h-11 w-11 place-items-center rounded-lg bg-primary/10 text-primary transition-colors group-hover:bg-primary group-hover:text-white">
        <Icon className="h-5 w-5" />
      </div>
      <h3 className="mt-4 font-semibold">{title}</h3>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{children}</p>
    </div>
  );
}

export function Stat({ value, label, sub }: { value: string; label: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-6 text-center shadow-card">
      <div className="font-display text-3xl font-bold tabular-nums text-brand-gradient sm:text-4xl">{value}</div>
      <div className="mt-1.5 text-sm font-medium">{label}</div>
      {sub && <div className="mt-0.5 text-xs text-muted-foreground">{sub}</div>}
    </div>
  );
}

// A link that is internal (client-side <Link>) or external (new tab) depending on its href, so a CTA can
// point at a site page or at the GitHub repo without the caller caring which.
function SmartLink({ href, className, children }: { href: string; className?: string; children: React.ReactNode }) {
  return /^https?:\/\//.test(href)
    ? <a href={href} target="_blank" rel="noreferrer" className={className}>{children}</a>
    : <Link href={href} className={className}>{children}</Link>;
}

// Closing call-to-action band. CAGIS is open source with no sales funnel, so the default actions are the
// two things a visitor can actually do next: self-host it, or read the code.
export function CTABand({
  title, body, primaryHref = "/open-source#self-host", primaryLabel = "Self-host for free", secondaryHref = REPO_URL, secondaryLabel = "View on GitHub",
}: {
  title: string; body: string; primaryHref?: string; primaryLabel?: string; secondaryHref?: string; secondaryLabel?: string;
}) {
  return (
    <Section>
      <div className="relative overflow-hidden rounded-2xl bg-sidebar px-8 py-14 text-center shadow-card-lg">
        <div className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full bg-brand-gradient opacity-30 blur-[110px]" />
        <div className="pointer-events-none absolute -bottom-24 -left-24 h-72 w-72 rounded-full bg-brand-gradient opacity-20 blur-[110px]" />
        <div className="relative mx-auto max-w-2xl">
          <h2 className="font-display text-3xl font-bold tracking-tight text-white text-balance">{title}</h2>
          <p className="mx-auto mt-3 text-sidebar-foreground">{body}</p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <SmartLink href={primaryHref} className="inline-flex items-center gap-2 rounded-xl bg-white px-6 py-3 text-sm font-semibold text-sidebar transition-transform hover:-translate-y-0.5">
              {primaryLabel} <ArrowRight className="h-4 w-4" />
            </SmartLink>
            <SmartLink href={secondaryHref} className="inline-flex items-center gap-2 rounded-xl border border-white/20 px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-white/10">
              {secondaryLabel}
            </SmartLink>
          </div>
        </div>
      </div>
    </Section>
  );
}
