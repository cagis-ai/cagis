import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";

// Reusable KPI tile (label + big value + optional progress track + sub-line). Extracted so the
// usage / adoption / value dashboards share one metric card instead of copy-pasting it.
export function StatTile({
  label, value, sub, icon: Icon, tone = "default", track,
}: {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  icon?: any;
  tone?: "default" | "good" | "warn";
  track?: number; // 0..100 → renders a progress bar (e.g. budget burn)
}) {
  const subCls = tone === "good" ? "text-success" : tone === "warn" ? "text-destructive" : "text-muted-foreground";
  const chipCls =
    tone === "good" ? "bg-success/10 text-success" : tone === "warn" ? "bg-destructive/10 text-destructive" : "bg-primary/10 text-primary";
  return (
    <Card className="transition-shadow hover:shadow-card-md">
      <CardContent className="py-5">
        <div className="flex items-center justify-between">
          <div className="text-sm font-medium text-muted-foreground">{label}</div>
          {Icon && (
            <div className={cn("grid h-8 w-8 place-items-center rounded-lg", chipCls)}>
              <Icon className="h-4 w-4" />
            </div>
          )}
        </div>
        <div className="mt-2 text-[1.7rem] font-bold leading-tight tabular-nums tracking-tight">{value}</div>
        {typeof track === "number" && (
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-muted">
            <div className={cn("h-full rounded-full transition-all", track >= 100 ? "bg-destructive" : track >= 80 ? "bg-warning" : "bg-primary")} style={{ width: `${Math.min(100, Math.max(0, track))}%` }} />
          </div>
        )}
        {sub && <div className={cn("mt-2 text-xs", subCls)}>{sub}</div>}
      </CardContent>
    </Card>
  );
}
