import type { Metadata } from "next";
import { SITE_NAME } from "@/lib/site";

const TITLE = `Log in · ${SITE_NAME}`;
const DESCRIPTION = "Sign in to your CAGIS workspace.";

// The sign-in page is a client component and can't export metadata itself, so this segment layout does.
// noindex keeps it out of search results (it is linked from every public page); follow lets a crawler
// still pass through to the links on it. Its own openGraph/twitter so a shared /login link isn't previewed
// as the homepage (metadata merges shallowly — the root layout's would otherwise be inherited whole).
export const metadata: Metadata = {
  title: "Log in",
  description: DESCRIPTION,
  robots: { index: false, follow: true },
  openGraph: { type: "website", siteName: SITE_NAME, url: "/login", title: TITLE, description: DESCRIPTION },
  twitter: { card: "summary", title: TITLE, description: DESCRIPTION },
};

export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return children;
}
