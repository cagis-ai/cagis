"use client";
import { cn } from "@/lib/utils";

// Donut/ring for a small categorical distribution (the job is composition of a whole). Zero-dependency SVG.
// Colors are passed in by the caller so it can use STATUS tokens where the segments are states (allow/ask/
// deny, risk low/med/high) — status color is never left color-alone: every segment is direct-labelled in the
// legend with its value + share, and each arc carries a native <title> tooltip.

export type DonutSeg = { label: string; value: number; color: string }; // color e.g. "hsl(var(--success))"

export function Donut({
  segments,
  size = 128,
  thickness = 16,
  centerValue,
  centerLabel,
  className,
}: {
  segments: DonutSeg[];
  size?: number;
  thickness?: number;
  centerValue?: React.ReactNode;
  centerLabel?: string;
  className?: string;
}) {
  const total = segments.reduce((s, x) => s + Math.max(0, x.value || 0), 0);
  const r = (size - thickness) / 2;
  const circ = 2 * Math.PI * r;
  const cx = size / 2, cy = size / 2;
  const gap = total > 0 && segments.filter((s) => s.value > 0).length > 1 ? 2 : 0; // 2px surface gap between arcs
  let offset = 0;

  return (
    <div className={cn("flex items-center gap-4", className)}>
      <svg width={size} height={size} role="img" aria-label="Distribution donut" className="shrink-0">
        <circle cx={cx} cy={cy} r={r} fill="none" stroke="hsl(var(--muted))" strokeWidth={thickness} />
        {total > 0 && segments.filter((s) => s.value > 0).map((s, i) => {
          const frac = s.value / total;
          const len = Math.max(0, frac * circ - gap);
          const dash = `${len} ${circ - len}`;
          const seg = (
            <circle key={i} cx={cx} cy={cy} r={r} fill="none" stroke={s.color} strokeWidth={thickness}
              strokeDasharray={dash} strokeDashoffset={-offset} transform={`rotate(-90 ${cx} ${cy})`}>
              <title>{`${s.label}: ${Number(s.value).toLocaleString()} (${Math.round(frac * 100)}%)`}</title>
            </circle>
          );
          offset += frac * circ;
          return seg;
        })}
        {(centerValue != null || centerLabel) && (
          <>
            <text x={cx} y={cy} textAnchor="middle" dominantBaseline="middle" className="fill-foreground" style={{ fontSize: 20, fontWeight: 700 }}>{centerValue as any}</text>
            {centerLabel && <text x={cx} y={cy + 16} textAnchor="middle" className="fill-muted-foreground" style={{ fontSize: 10 }}>{centerLabel}</text>}
          </>
        )}
      </svg>
      <ul className="min-w-0 flex-1 space-y-1.5 text-sm">
        {segments.map((s, i) => (
          <li key={i} className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: s.color }} />
            <span className="truncate text-muted-foreground">{s.label}</span>
            <span className="ml-auto tabular-nums font-medium">{Number(s.value).toLocaleString()}</span>
            <span className="w-9 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{total ? Math.round((s.value / total) * 100) : 0}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
