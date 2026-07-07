"use client";

// Zero-dependency responsive bar/trend chart (SVG). The web app has no charting lib and the
// existing pages hand-roll div bars; this keeps that spirit but as a reusable, full-width chart
// for daily time-series (spend / tokens over the window). Colors come from the theme tokens.
export function TrendChart({
  data, height = 150, format = (n: number) => String(n),
}: {
  data: { label: string; value: number }[];
  height?: number;
  format?: (n: number) => string;
}) {
  if (!data.length) {
    return <div className="py-10 text-center text-sm text-muted-foreground">No data for this period.</div>;
  }
  const max = Math.max(...data.map((d) => d.value), 0) || 1;
  const W = 720, H = height, padX = 6, base = H - 18, top = 10;
  const slot = (W - padX * 2) / data.length;
  const barW = Math.max(2, slot * 0.6);
  const n = data.length;
  const ticks = [0, Math.floor(n / 2), n - 1].filter((v, i, a) => a.indexOf(v) === i);
  return (
    <div className="w-full">
      <div className="w-full overflow-hidden">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" width="100%" height={H} role="img" aria-label="Daily trend">
          <line x1={0} y1={base} x2={W} y2={base} stroke="hsl(var(--border))" strokeWidth={1} />
          {data.map((d, i) => {
            const h = (d.value / max) * (base - top);
            const x = padX + i * slot + (slot - barW) / 2;
            const y = base - h;
            return (
              <rect key={i} x={x} y={y} width={barW} height={Math.max(0, h)} rx={1.5} fill="hsl(var(--primary))" opacity={0.85}>
                <title>{`${d.label}: ${format(d.value)}`}</title>
              </rect>
            );
          })}
        </svg>
      </div>
      <div className="mt-1 flex justify-between px-1 text-[10px] tabular-nums text-muted-foreground">
        {ticks.map((t) => <span key={t}>{data[t]?.label}</span>)}
      </div>
    </div>
  );
}
