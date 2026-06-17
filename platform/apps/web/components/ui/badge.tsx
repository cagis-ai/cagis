import { cn } from "@/lib/utils";

const variants: Record<string, string> = {
  default: "bg-secondary text-secondary-foreground",
  primary: "bg-primary/10 text-primary",
  success: "bg-emerald-100 text-emerald-700",
  destructive: "bg-red-100 text-red-700",
  warning: "bg-amber-100 text-amber-700",
  muted: "bg-muted text-muted-foreground",
};

export function Badge({ variant = "default", className, ...props }: any) {
  return (
    <span
      className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium", variants[variant] || variants.default, className)}
      {...props}
    />
  );
}
