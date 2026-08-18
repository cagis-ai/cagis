import { SiteNav } from "@/components/marketing/site-nav";
import { SiteFooter } from "@/components/marketing/site-footer";

// JSON-LD structured data for SEO. Rendered as a script TEXT child (not via a raw-HTML prop): the
// object is fully static and controlled and contains no <, >, or & characters, so React emits it
// verbatim and there is no injection surface.
const SITE = "https://cagis.ai";
const jsonLd = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": `${SITE}/#org`,
      name: "CAGIS.ai",
      url: SITE,
      slogan: "Guardrails for AI agents.",
      description:
        "Enterprise AI security, governance, and cost control for AI coding agents.",
    },
    {
      "@type": "WebSite",
      "@id": `${SITE}/#website`,
      url: SITE,
      name: "CAGIS.ai",
      publisher: { "@id": `${SITE}/#org` },
    },
    {
      "@type": "SoftwareApplication",
      name: "CAGIS.ai",
      applicationCategory: "SecurityApplication",
      operatingSystem: "macOS, Linux",
      description:
        "The control plane for AI coding agents: on-device behavioral threat detection, PII and secret DLP, native approval policy, fleet governance, and AI cost control.",
      offers: { "@type": "Offer", category: "Outcome-based enterprise pricing" },
      publisher: { "@id": `${SITE}/#org` },
    },
  ],
});

export default function MarketingLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-background">
      <script type="application/ld+json" suppressHydrationWarning>{jsonLd}</script>
      <SiteNav />
      <main className="flex-1">{children}</main>
      <SiteFooter />
    </div>
  );
}
