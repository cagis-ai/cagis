"use client";
import { useEffect, useMemo, useRef, useState } from "react";

// Calendar activity heatmap (GitHub-contribution style) — the job is MAGNITUDE over time, so it uses a
// SEQUENTIAL single-hue ramp (the brand primary, light→dark via opacity) over a neutral empty cell. Zero
// dependencies, pure SVG, theme-tokenized. RESPONSIVE: it measures its container and grows the cells to fill
// the available width (labels are drawn at real pixel sizes, so they never distort). Each cell carries a
// native <title> tooltip (date + value); a "Less→More" legend keeps identity off color-alone.

export type HeatDay = { date: string; value: number }; // date = ISO or YYYY-MM-DD

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const iso = (d: Date) => d.toISOString().slice(0, 10);
const RAMP = [0, 0.3, 0.5, 0.72, 1];

export function CalendarHeatmap({
  data,
  weeks = 13,
  gap = 4,
  minCell = 12,
  maxCellH = 24, // cells stay square until this height; on a wide card they become slightly wider blocks
  unit = "",
  className,
}: {
  data: HeatDay[];
  weeks?: number;
  gap?: number;
  minCell?: number;
  maxCellH?: number;
  unit?: string;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setW(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { grid, max, monthCols } = useMemo(() => {
    const byDate = new Map<string, number>();
    for (const d of data || []) byDate.set(String(d.date).slice(0, 10), (byDate.get(String(d.date).slice(0, 10)) || 0) + (Number(d.value) || 0));
    const dates = (data || []).map((d) => new Date(String(d.date).slice(0, 10)));
    const end = dates.length ? new Date(Math.max(...dates.map((d) => +d))) : new Date();
    end.setUTCHours(0, 0, 0, 0);
    const gridEnd = new Date(end);
    gridEnd.setUTCDate(gridEnd.getUTCDate() + (6 - gridEnd.getUTCDay())); // → Saturday
    const gridStart = new Date(gridEnd);
    gridStart.setUTCDate(gridStart.getUTCDate() - (weeks * 7 - 1)); // Sunday of the first column

    const cols: { date: Date; value: number | null }[][] = [];
    const monthCols: { col: number; label: string }[] = [];
    const cur = new Date(gridStart);
    let lastMonth = -1;
    for (let c = 0; c < weeks; c++) {
      const col: { date: Date; value: number | null }[] = [];
      for (let r = 0; r < 7; r++) {
        const inRange = cur <= end;
        col.push({ date: new Date(cur), value: inRange ? (byDate.get(iso(cur)) ?? 0) : null });
        if (r === 0 && inRange && cur.getUTCMonth() !== lastMonth) { monthCols.push({ col: c, label: MONTHS[cur.getUTCMonth()] }); lastMonth = cur.getUTCMonth(); }
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
      cols.push(col);
    }
    const max = Math.max(1, ...Array.from(byDate.values()));
    return { grid: cols, max, monthCols };
  }, [data, weeks]);

  // Fill the measured width: each week-column takes an equal share of it. Cells are square up to maxCellH,
  // then keep growing wider (a bold "activity strip") so there's no dead space to the right.
  const padLeft = 34, padTop = 18;
  const width = Math.max(240, w || 720);
  const colW = weeks > 0 ? (width - padLeft) / weeks : minCell + gap;
  const cellW = Math.max(minCell, colW - gap);
  const cellH = Math.min(cellW, maxCellH);
  const rowH = cellH + gap;
  const totalH = padTop + 7 * rowH;

  const level = (v: number | null) => (v == null ? -1 : v <= 0 ? 0 : Math.min(4, Math.ceil((v / max) * 4)));
  const fillFor = (lv: number) => (lv < 0 ? "transparent" : lv === 0 ? "hsl(var(--muted))" : `hsl(var(--primary) / ${RAMP[lv]})`);
  const rx = Math.min(4, cellH / 4);

  return (
    // overflow-hidden guards the single pre-measure frame (width defaults to 720 until the ResizeObserver
    // reports the real container width); a block div's clientWidth tracks its PARENT, not the wide SVG child,
    // so the measurement stays correct and after mount width===clientWidth fits exactly (no scrollbar).
    <div className={className} ref={ref} style={{ overflow: "hidden" }}>
      <svg width={width} height={totalH} role="img" aria-label="Activity heatmap by day">
        {monthCols.map((m) => (
          <text key={`${m.col}-${m.label}`} x={padLeft + m.col * colW} y={12} className="fill-muted-foreground" style={{ fontSize: 11 }}>{m.label}</text>
        ))}
        {[1, 3, 5].map((r) => (
          <text key={r} x={0} y={padTop + r * rowH + cellH / 2 + 3} className="fill-muted-foreground" style={{ fontSize: 11 }}>{WEEKDAYS[r]}</text>
        ))}
        {grid.map((col, c) =>
          col.map((d, r) => {
            const lv = level(d.value);
            if (lv < 0) return null;
            return (
              <rect key={`${c}-${r}`} x={padLeft + c * colW} y={padTop + r * rowH} width={cellW} height={cellH} rx={rx}
                fill={fillFor(lv)} stroke="hsl(var(--border))" strokeWidth={0.5}>
                <title>{`${iso(d.date)} · ${Number(d.value).toLocaleString()}${unit ? ` ${unit}` : ""}`}</title>
              </rect>
            );
          }),
        )}
      </svg>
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
