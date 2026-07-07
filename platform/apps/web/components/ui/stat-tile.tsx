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
  const toneCls = tone === "good" ? "text-emerald-600" : tone === "warn" ? "text-destructive" : "text-muted-foreground";
  return (
    <Card>
      <CardContent className="py-5">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          {Icon && <Icon className="h-4 w-4" />} {label}
        </div>
        <div className="mt-2 text-2xl font-bold tabular-nums">{value}</div>
        {typeof track === "number" && (
          <div className="mt-3 h-1.5 rounded-full bg-secondary overflow-hidden">
            <div className={cn("h-full rounded-full", track >= 100 ? "bg-destructive" : "bg-primary")} style={{ width: `${Math.min(100, Math.max(0, track))}%` }} />
          </div>
        )}
        {sub && <div className={cn("mt-2 text-xs", toneCls)}>{sub}</div>}
      </CardContent>
    </Card>
  );
}
