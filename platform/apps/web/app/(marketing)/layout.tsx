import { SiteNav } from "@/components/marketing/site-nav";
import { SiteFooter } from "@/components/marketing/site-footer";
import { JsonLd } from "@/components/marketing/json-ld";

const SITE = "https://cagis.ai";
const LD = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": `${SITE}/#org`,
      name: "CAGIS.ai",
      url: SITE,
      slogan: "Guardrails for AI agents.",
      description: "Enterprise AI security, governance, and cost control for AI coding agents.",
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
        "The control plane for AI coding agents: on-device behavioral threat detection, PII and secret DLP, native approval policy, fleet governance, AI cost control, and first-party session-quality scoring with an ROI & value view (plus an opt-in, privacy-preserving AI judge).",
      offers: { "@type": "Offer", category: "Outcome-based enterprise pricing" },
      publisher: { "@id": `${SITE}/#org` },
    },
  ],
};

export default function MarketingLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-background">
      <JsonLd data={LD} />
      <SiteNav />
      <main className="flex-1">{children}</main>
      <SiteFooter />
    </div>
  );
}
