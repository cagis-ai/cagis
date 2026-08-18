"use client";
import { useEffect } from "react";

// Inject JSON-LD structured data as a real <script type="application/ld+json"> in <head>. We set
// .textContent (raw assignment — no HTML escaping), so the JSON stays valid; rendering it as a React
// script child would escape the quotes and break it, and the raw-HTML-injection prop is blocked by the
// repo's security hook. Google renders JS and reads DOM-injected JSON-LD. Data is fully static.
export function JsonLd({ data }: { data: object }) {
  useEffect(() => {
    const el = document.createElement("script");
    el.type = "application/ld+json";
    el.setAttribute("data-cagis-ld", "1");
    el.textContent = JSON.stringify(data);
    document.head.appendChild(el);
    return () => { el.remove(); };
  }, [data]);
  return null;
}
