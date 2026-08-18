import { cn } from "@/lib/utils";

// CAGIS.ai mark — a rounded shield (the governed boundary) in the brand gradient, holding an open
// containment ring ("C" for CAGIS + a cage that controls without fully restricting) around a governed
// core node. Uses the theme's --primary/--brand-2 tokens so it tracks light/dark.
export function Mark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 40 40" fill="none" className={className} role="img" aria-label="CAGIS.ai">
      <defs>
        <linearGradient id="cagisMark" x1="2" y1="2" x2="38" y2="38" gradientUnits="userSpaceOnUse">
          <stop stopColor="hsl(var(--primary))" />
          <stop offset="1" stopColor="hsl(var(--brand-2))" />
        </linearGradient>
      </defs>
      <rect x="1.5" y="1.5" width="37" height="37" rx="11" fill="url(#cagisMark)" />
      {/* containment ring, open on the right — controlled, not caged shut */}
      <path d="M26.9 14.1 A9 9 0 1 0 26.9 25.9" stroke="white" strokeWidth="3.4" strokeLinecap="round" fill="none" />
      {/* governed core */}
      <circle cx="20" cy="20" r="3.3" fill="white" />
    </svg>
  );
}

export function Logo({
  className, size = "md", showText = true, textClassName,
}: {
  className?: string;
  size?: "sm" | "md" | "lg";
  showText?: boolean;
  textClassName?: string;
}) {
  const mark = size === "lg" ? "h-10 w-10" : size === "sm" ? "h-7 w-7" : "h-8 w-8";
  const text = size === "lg" ? "text-2xl" : size === "sm" ? "text-base" : "text-lg";
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <Mark className={cn(mark, "shrink-0 drop-shadow-sm")} />
      {showText && (
        <span className={cn("font-display font-bold tracking-tight leading-none", text, textClassName)}>
          CAGIS<span className="text-primary">.ai</span>
        </span>
      )}
    </span>
  );
}
