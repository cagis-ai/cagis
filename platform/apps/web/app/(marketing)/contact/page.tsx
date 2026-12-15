import type { Metadata } from "next";
import Link from "next/link";
import { Section, Eyebrow, Heading, Lead } from "@/components/marketing/sections";
import { JsonLd } from "@/components/marketing/json-ld";
import { MessagesSquare, Bug, Mail, LogIn } from "lucide-react";
import { pageMetadata } from "@/lib/seo";
import { breadcrumbLd } from "@/lib/structured-data";
import { CONTACT_EMAIL, REPO } from "@/lib/site";

export const metadata: Metadata = pageMetadata({
  title: "Contact & community support",
  description:
    "Questions about self-hosting CAGIS, the open-source control plane for AI agents? Ask on GitHub Discussions, open an issue, or email the maintainers.",
  path: "/contact",
  keywords: ["CAGIS support", "CAGIS community", "self-hosting help", "contact CAGIS", "open source AI governance support"],
});

const LINK = "font-semibold text-primary hover:underline";

export default function Contact() {
  return (
    <Section>
      <JsonLd data={breadcrumbLd([{ name: "Home", path: "/" }, { name: "Contact", path: "/contact" }])} />
      {/* No message form on purpose: this site is served by every self-hosted CAGIS server, and a form would
          post to THAT server's API, where nothing reads the messages. These channels reach the maintainers. */}
      <div className="mx-auto max-w-3xl">
        <div>
          <Eyebrow>Contact</Eyebrow>
          <Heading as="h1" className="mt-4 text-4xl sm:text-5xl">Talk to the people who build CAGIS.</Heading>
          <Lead className="mt-5">
            CAGIS is free and open source, so there is nothing to buy and no call to book. Ask a question,
            get help self-hosting, or tell us what you need it to do — whichever channel suits you.
          </Lead>
          <ul className="mt-8 space-y-4">
            <li className="flex gap-4">
              <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary"><MessagesSquare className="h-5 w-5" /></div>
              <div>
                <div className="font-semibold">Ask the community</div>
                <div className="mt-0.5 text-sm text-muted-foreground">
                  Questions, how-tos, and ideas are answered in the open on{" "}
                  <a href={REPO.discussions} target="_blank" rel="noreferrer" className={LINK}>GitHub Discussions</a>, so the next person finds them too.
                </div>
              </div>
            </li>
            <li className="flex gap-4">
              <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary"><Bug className="h-5 w-5" /></div>
              <div>
                <div className="font-semibold">Report a bug or request a feature</div>
                <div className="mt-0.5 text-sm text-muted-foreground">
                  <a href={REPO.issues} target="_blank" rel="noreferrer" className={LINK}>Open an issue</a> with what you saw and what you expected. Pull requests are welcome.
                </div>
              </div>
            </li>
            <li className="flex gap-4">
              <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary"><Mail className="h-5 w-5" /></div>
              <div>
                <div className="font-semibold">Email the team</div>
                <div className="mt-0.5 text-sm text-muted-foreground">
                  For anything private, write to <a href={`mailto:${CONTACT_EMAIL}`} className={LINK}>{CONTACT_EMAIL}</a>. Vulnerability reports go there too —
                  see the <a href={REPO.security} target="_blank" rel="noreferrer" className={LINK}>security policy</a>.
                </div>
              </div>
            </li>
          </ul>
          <div className="mt-8 flex items-center gap-2 rounded-xl border border-border bg-muted/50 px-4 py-3 text-sm">
            <LogIn className="h-4 w-4 text-primary" />
            <span className="text-muted-foreground">Already running CAGIS? Your dashboard is on your own server.</span>
            <Link href="/login" className={LINK}>Log in to this server</Link>
          </div>
        </div>
      </div>
    </Section>
  );
}
