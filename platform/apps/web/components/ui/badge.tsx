import { cn } from "@/lib/utils";

const variants: Record<string, string> = {
  default: "bg-secondary text-secondary-foreground",
  primary: "bg-primary/10 text-primary ring-1 ring-inset ring-primary/20",
  success: "bg-success/10 text-success ring-1 ring-inset ring-success/20",
  destructive: "bg-destructive/10 text-destructive ring-1 ring-inset ring-destructive/20",
  warning: "bg-warning/10 text-amber-700 ring-1 ring-inset ring-warning/25",
  muted: "bg-muted text-muted-foreground",
  outline: "text-foreground ring-1 ring-inset ring-border",
  // severity — for threat / risk display
  critical: "bg-critical/10 text-critical ring-1 ring-inset ring-critical/25",
  high: "bg-destructive/10 text-destructive ring-1 ring-inset ring-destructive/20",
  medium: "bg-warning/10 text-amber-700 ring-1 ring-inset ring-warning/25",
  low: "bg-muted text-muted-foreground",
};

export function Badge({ variant = "default", className, ...props }: any) {
  return (
    <span
      className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium", variants[variant] || variants.default, className)}
      {...props}
    />
  );
}
