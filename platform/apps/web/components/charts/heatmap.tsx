"use client";
import { useMemo } from "react";

// Calendar activity heatmap (GitHub-contribution style) — the job is MAGNITUDE over time, so it uses a
// SEQUENTIAL single-hue ramp (the brand primary, light→dark via opacity) over a neutral empty cell. Zero
// dependencies, pure SVG, theme-tokenized (works in light + dark). Each cell carries a native <title>
// tooltip (date + value) so it's interactive by default; a "Less→More" legend keeps identity off color-alone.

export type HeatDay = { date: string; value: number }; // date = ISO or YYYY-MM-DD

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const iso = (d: Date) => d.toISOString().slice(0, 10);

export function CalendarHeatmap({
  data,
  weeks = 13,
  cell = 13,
  gap = 3,
  unit = "",
  className,
}: {
  data: HeatDay[];
  weeks?: number;
  cell?: number;
  gap?: number;
  unit?: string; // e.g. "actions" — used only in the tooltip
  className?: string;
}) {
  const { grid, max, monthCols, totalW, totalH } = useMemo(() => {
    const byDate = new Map<string, number>();
    for (const d of data || []) byDate.set(String(d.date).slice(0, 10), (byDate.get(String(d.date).slice(0, 10)) || 0) + (Number(d.value) || 0));
    // Anchor the grid on the latest date present (else today), and align the last column to that week.
    const dates = (data || []).map((d) => new Date(String(d.date).slice(0, 10)));
    const end = dates.length ? new Date(Math.max(...dates.map((d) => +d))) : new Date();
    end.setUTCHours(0, 0, 0, 0);
    // Walk back to fill `weeks` columns; the grid ends on the Saturday of `end`'s week.
    const gridEnd = new Date(end);
    gridEnd.setUTCDate(gridEnd.getUTCDate() + (6 - gridEnd.getUTCDay())); // → Saturday
    const gridStart = new Date(gridEnd);
    gridStart.setUTCDate(gridStart.getUTCDate() - (weeks * 7 - 1)); // Sunday of the first column

    const cols: { date: Date; value: number | null }[][] = [];
    const monthCols: { col: number; label: string }[] = [];
    let cur = new Date(gridStart);
    let lastMonth = -1;
    for (let c = 0; c < weeks; c++) {
      const col: { date: Date; value: number | null }[] = [];
      for (let r = 0; r < 7; r++) {
        const inRange = cur <= end;
        col.push({ date: new Date(cur), value: inRange ? (byDate.get(iso(cur)) ?? 0) : null });
        // First column whose first in-range day starts a new month → month label.
        if (r === 0 && inRange && cur.getUTCMonth() !== lastMonth) { monthCols.push({ col: c, label: MONTHS[cur.getUTCMonth()] }); lastMonth = cur.getUTCMonth(); }
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
      cols.push(col);
    }
    const max = Math.max(1, ...Array.from(byDate.values()));
    const padLeft = 30, padTop = 16;
    return { grid: cols, max, monthCols, totalW: padLeft + weeks * (cell + gap), totalH: padTop + 7 * (cell + gap) };
  }, [data, weeks, cell, gap]);

  const level = (v: number | null) => (v == null ? -1 : v <= 0 ? 0 : Math.min(4, Math.ceil((v / max) * 4)));
  // Sequential ramp: empty = muted; 1..4 = primary at rising opacity (reads light→dark in both themes).
  const fillFor = (lv: number) => (lv < 0 ? "transparent" : lv === 0 ? "hsl(var(--muted))" : `hsl(var(--primary) / ${[0, 0.3, 0.5, 0.72, 1][lv]})`);
  const padLeft = 30, padTop = 16;
  const swatch = (lv: number) => (
    <span key={lv} className="inline-block h-3 w-3 rounded-sm" style={{ backgroundColor: lv === 0 ? "hsl(var(--muted))" : `hsl(var(--primary) / ${[0, 0.3, 0.5, 0.72, 1][lv]})` }} />
  );

  return (
    <div className={className}>
      <div className="overflow-x-auto">
        <svg width={totalW} height={totalH} role="img" aria-label="Activity heatmap by day">
          {/* month labels */}
          {monthCols.map((m) => (
            <text key={`${m.col}-${m.label}`} x={padLeft + m.col * (cell + gap)} y={11} className="fill-muted-foreground" style={{ fontSize: 10 }}>{m.label}</text>
          ))}
          {/* weekday labels (Mon/Wed/Fri) */}
          {[1, 3, 5].map((r) => (
            <text key={r} x={0} y={padTop + r * (cell + gap) + cell - 3} className="fill-muted-foreground" style={{ fontSize: 10 }}>{WEEKDAYS[r]}</text>
          ))}
          {grid.map((col, c) =>
            col.map((d, r) => {
              const lv = level(d.value);
              if (lv < 0) return null;
              return (
                <rect
                  key={`${c}-${r}`}
                  x={padLeft + c * (cell + gap)}
                  y={padTop + r * (cell + gap)}
                  width={cell}
                  height={cell}
                  rx={3}
                  fill={fillFor(lv)}
                  stroke="hsl(var(--border))"
                  strokeWidth={0.5}
                >
                  <title>{`${iso(d.date)} · ${Number(d.value).toLocaleString()}${unit ? ` ${unit}` : ""}`}</title>
                </rect>
              );
            }),
          )}
        </svg>
      </div>
      <div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
        <span>Less</span>
        {[0, 1, 2, 3, 4].map(swatch)}
        <span>More</span>
      </div>
    </div>
  );
}
