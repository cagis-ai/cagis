import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { ChevronRight } from "lucide-react";

// Reusable KPI tile (label + big value + optional progress track + sub-line). Extracted so the
// usage / adoption / value dashboards share one metric card instead of copy-pasting it.
// Pass `onClick` to make it a drill-down: the whole tile becomes a keyboard-focusable button with a
// hover chevron, so a data point opens its underlying detail.
export function StatTile({
  label, value, sub, icon: Icon, tone = "default", track, onClick,
}: {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  icon?: any;
  tone?: "default" | "good" | "warn";
  track?: number; // 0..100 → renders a progress bar (e.g. budget burn)
  onClick?: () => void;
}) {
  const subCls = tone === "good" ? "text-success" : tone === "warn" ? "text-destructive" : "text-muted-foreground";
  const chipCls =
    tone === "good" ? "bg-success/10 text-success" : tone === "warn" ? "bg-destructive/10 text-destructive" : "bg-primary/10 text-primary";
  return (
    <Card
      className={cn("group transition-shadow hover:shadow-card-md", onClick && "cursor-pointer focus-within:ring-2 focus-within:ring-primary/40")}
      {...(onClick
        ? { role: "button", tabIndex: 0, onClick, onKeyDown: (e: any) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick(); } }, "aria-label": `${label} — view details` }
        : {})}
    >
      <CardContent className="py-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1 text-sm font-medium text-muted-foreground">{label}{onClick && <ChevronRight className="h-3.5 w-3.5 opacity-0 transition-opacity group-hover:opacity-70" />}</div>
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
