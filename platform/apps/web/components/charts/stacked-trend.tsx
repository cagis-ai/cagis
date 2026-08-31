"use client";

// Zero-dependency stacked bar chart for categorical daily series (SVG, theme tokens). Mirrors the
// spirit of TrendChart but stacks several series per day (e.g. allow / deny / ask decisions, or
// secret / PII detections) with a legend and per-segment tooltips. Colors are CSS color strings —
// pass theme tokens like "hsl(var(--destructive))" so light/dark both resolve.
function fmtDay(s?: string) {
  if (!s) return "";
  const d = new Date(s);
  return isNaN(+d) ? s : `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

export function StackedTrend({
  data, series, height = 160, format = (n: number) => String(n),
}: {
  data: Record<string, any>[]; // each row: { day: string, [seriesKey]: number }
  series: { key: string; label: string; color: string }[];
  height?: number;
  format?: (n: number) => string;
}) {
  if (!data.length) {
    return <div className="py-10 text-center text-sm text-muted-foreground">No data for this period.</div>;
  }
  const totals = data.map((d) => series.reduce((s, x) => s + (Number(d[x.key]) || 0), 0));
  const max = Math.max(...totals, 0) || 1;
  const W = 720, H = height, padX = 6, base = H - 18, top = 10;
  const slot = (W - padX * 2) / data.length;
  const barW = Math.max(2, slot * 0.62);
  const n = data.length;
  const ticks = [0, Math.floor(n / 2), n - 1].filter((v, i, a) => a.indexOf(v) === i);
  return (
    <div className="w-full">
      <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {series.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm" style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
      </div>
      <div className="w-full overflow-hidden">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" width="100%" height={H} role="img" aria-label="Daily stacked trend">
          <line x1={0} y1={base} x2={W} y2={base} stroke="hsl(var(--border))" strokeWidth={1} />
          {data.map((d, i) => {
            const x = padX + i * slot + (slot - barW) / 2;
            let cursor = base;
            return (
              <g key={i}>
                {series.map((s) => {
                  const v = Number(d[s.key]) || 0;
                  if (!v) return null;
                  const h = (v / max) * (base - top);
                  cursor -= h;
                  return (
                    <rect key={s.key} x={x} y={cursor} width={barW} height={Math.max(0, h)} fill={s.color} opacity={0.9}>
                      <title>{`${fmtDay(d.day)} · ${s.label}: ${format(v)}`}</title>
                    </rect>
                  );
                })}
                {totals[i] > 0 && (
                  <rect x={x} y={top} width={barW} height={base - top} fill="transparent">
                    <title>{`${fmtDay(d.day)}: ${format(totals[i])} total`}</title>
                  </rect>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="mt-1 flex justify-between px-1 text-[10px] tabular-nums text-muted-foreground">
        {ticks.map((t) => <span key={t}>{fmtDay(data[t]?.day)}</span>)}
      </div>
    </div>
  );
}
