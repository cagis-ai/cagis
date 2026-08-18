import { ImageResponse } from "next/og";

// Shared 1200×630 Open Graph image renderer, on the CAGIS.ai brand. Used by each marketing route's
// opengraph-image.tsx. Satori (next/og) supports a CSS subset — every multi-child box sets display:flex.
export const ogSize = { width: 1200, height: 630 };
export const ogContentType = "image/png";

export function ogImage(eyebrow: string, title: string) {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: 72,
          background: "linear-gradient(135deg, #0B1220 0%, #171238 55%, #241a52 100%)",
          color: "#FFFFFF",
          fontFamily: "sans-serif",
        }}
      >
        {/* brand row */}
        <div style={{ display: "flex", alignItems: "center" }}>
          <div
            style={{
              width: 68,
              height: 68,
              borderRadius: 20,
              background: "linear-gradient(135deg, #5B4BF0, #9B5CF6)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 40,
              fontWeight: 800,
              color: "#FFFFFF",
            }}
          >
            C
          </div>
          <div style={{ marginLeft: 20, fontSize: 38, fontWeight: 700, display: "flex" }}>
            <span>CAGIS</span>
            <span style={{ color: "#A99FF8" }}>.ai</span>
          </div>
        </div>

        {/* headline */}
        <div style={{ display: "flex", flexDirection: "column" }}>
          <div style={{ fontSize: 24, letterSpacing: 3, textTransform: "uppercase", color: "#A99FF8", display: "flex" }}>
            {eyebrow}
          </div>
          <div style={{ marginTop: 22, fontSize: 68, fontWeight: 800, lineHeight: 1.05, maxWidth: 960, display: "flex" }}>
            {title}
          </div>
        </div>

        {/* footer */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ fontSize: 28, color: "#93A6C4", display: "flex" }}>Guardrails for AI agents.</div>
          <div
            style={{
              display: "flex",
              padding: "10px 22px",
              borderRadius: 999,
              background: "linear-gradient(135deg, #5B4BF0, #9B5CF6)",
              fontSize: 24,
              fontWeight: 600,
            }}
          >
            cagis.ai
          </div>
        </div>
      </div>
    ),
    { ...ogSize }
  );
}
