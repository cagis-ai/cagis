"use client";
import { useMemo } from "react";

// Day-of-week × hour-of-day activity heatmap (7 rows × 24 cols) — the job is "WHEN is this team active?",
// so it uses the same SEQUENTIAL single-hue ramp as the calendar heatmap (brand primary via opacity) over a
// neutral empty cell. Zero deps, pure SVG, theme-tokenized. Fixed-pixel grid inside an overflow-x-auto box
// so it never distorts the labels and simply scrolls on a narrow screen. Native <title> tooltips per cell;
// a Less→More legend keeps identity off color-alone.

export type DowHourCell = { dow: number; hour: number; value: number };
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const RAMP = [0, 0.3, 0.5, 0.72, 1];

export function DowHourHeatmap({ data, className }: { data: DowHourCell[]; className?: string }) {
  const { grid, max } = useMemo(() => {
    const g: number[][] = Array.from({ length: 7 }, () => Array(24).fill(0));
    let mx = 0;
    for (const c of data || []) {
      const d = Number(c.dow), h = Number(c.hour), v = Number(c.value) || 0;
      if (d >= 0 && d < 7 && h >= 0 && h < 24) { g[d][h] += v; if (g[d][h] > mx) mx = g[d][h]; }
    }
    return { grid: g, max: Math.max(1, mx) };
  }, [data]);

  const cell = 14, gap = 2, padL = 32, padT = 16;
  const W = padL + 24 * (cell + gap), H = padT + 7 * (cell + gap);
  const level = (v: number) => (v <= 0 ? 0 : Math.min(4, Math.ceil((v / max) * 4)));
  const fillFor = (v: number) => (v <= 0 ? "hsl(var(--muted))" : `hsl(var(--primary) / ${RAMP[level(v)]})`);

  return (
    <div className={className}>
      <div className="overflow-x-auto">
        <svg width={W} height={H} role="img" aria-label="Activity by day of week and hour of day">
          {[0, 3, 6, 9, 12, 15, 18, 21].map((h) => (
            <text key={h} x={padL + h * (cell + gap)} y={11} style={{ fontSize: 10 }} className="fill-muted-foreground">{h}</text>
          ))}
          {DOW.map((d, r) => (
            <text key={d} x={0} y={padT + r * (cell + gap) + cell - 3} style={{ fontSize: 10 }} className="fill-muted-foreground">{d}</text>
          ))}
          {grid.map((row, r) =>
            row.map((v, h) => (
              <rect key={`${r}-${h}`} x={padL + h * (cell + gap)} y={padT + r * (cell + gap)} width={cell} height={cell} rx={2}
                fill={fillFor(v)} stroke="hsl(var(--border))" strokeWidth={0.5}>
                <title>{`${DOW[r]} ${String(h).padStart(2, "0")}:00 · ${v.toLocaleString()} run${v === 1 ? "" : "s"}`}</title>
              </rect>
            )),
          )}
        </svg>
      </div>
      <div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
        <span>Less</span>
        {[0, 1, 2, 3, 4].map((lv) => (
          <span key={lv} className="inline-block h-3 w-3 rounded-sm" style={{ backgroundColor: lv === 0 ? "hsl(var(--muted))" : `hsl(var(--primary) / ${RAMP[lv]})` }} />
        ))}
        <span>More</span>
      </div>
    </div>
  );
}
