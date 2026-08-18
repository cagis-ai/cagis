import "./globals.css";
import type { Metadata } from "next";
import { Inter, Sora, JetBrains_Mono } from "next/font/google";

const inter = Inter({ subsets: ["latin"], variable: "--font-sans", display: "swap" });
const sora = Sora({ subsets: ["latin"], variable: "--font-display", weight: ["500", "600", "700", "800"], display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], variable: "--font-mono", display: "swap" });

const SITE = "https://cagis.ai";

export const metadata: Metadata = {
  metadataBase: new URL(SITE),
  title: {
    default: "CAGIS.ai — AI security, governance & cost control for AI agents",
    template: "%s · CAGIS.ai",
  },
  description:
    "CAGIS.ai is the enterprise control plane for AI coding agents — on-device behavioral threat detection, PII/secret DLP, native approval policy, fleet governance, and AI cost control. Guardrails for AI agents.",
  keywords: [
    "AI governance", "AI security", "AI agent security", "AI coding agent governance",
    "LLM security", "DLP for AI", "data loss prevention AI", "AI compliance",
    "AI cost control", "AI FinOps", "Claude Code security", "AI agent monitoring",
    "AI risk management", "prompt injection protection", "secret detection", "shadow AI governance",
    "enterprise AI security platform", "AI operations governance", "CAGIS",
  ],
  authors: [{ name: "CAGIS.ai" }],
  applicationName: "CAGIS.ai",
  category: "technology",
  openGraph: {
    type: "website", url: SITE, siteName: "CAGIS.ai",
    title: "CAGIS.ai — Govern every move your AI agents make",
    description:
      "The enterprise control plane for AI agents: behavioral threat detection, DLP, native approval, fleet governance, and AI cost control.",
  },
  twitter: {
    card: "summary_large_image",
    title: "CAGIS.ai — Govern every move your AI agents make",
    description: "AI security, governance & cost control for AI coding agents.",
  },
  robots: { index: true, follow: true },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${inter.variable} ${sora.variable} ${mono.variable}`}>
      <body className="font-sans">{children}</body>
    </html>
  );
}
