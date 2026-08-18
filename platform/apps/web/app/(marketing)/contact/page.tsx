import type { Metadata } from "next";
import Link from "next/link";
import { Section, Eyebrow, Heading, Lead } from "@/components/marketing/sections";
import { ContactForm } from "@/components/marketing/contact-form";
import { CalendarClock, ShieldCheck, MessageSquare, LogIn } from "lucide-react";

export const metadata: Metadata = {
  title: "Request a demo",
  description:
    "See CAGIS.ai govern a live AI agent — behavioral threat detection, DLP, and approval policy — in a 20-minute walkthrough scoped to your environment and outcomes.",
  alternates: { canonical: "/contact" },
};

const EXPECT = [
  { icon: CalendarClock, t: "20-minute walkthrough", d: "A live demo scoped to your agents and your risks — no slideware." },
  { icon: ShieldCheck, t: "A protection plan", d: "We map CAGIS to what you need to govern and the outcomes you care about." },
  { icon: MessageSquare, t: "Straight answers", d: "Talk to a security engineer, not an SDR reading a script." },
];

export default function Contact() {
  return (
    <Section>
      <div className="grid gap-12 lg:grid-cols-[1fr_1.1fr]">
        <div>
          <Eyebrow>Contact · Request a demo</Eyebrow>
          <Heading as="h1" className="mt-4 text-4xl sm:text-5xl">Bring your AI agents under control.</Heading>
          <Lead className="mt-5">
            Tell us what you're rolling out and what you need to protect. A CAGIS.ai security engineer will
            get back within one business day.
          </Lead>
          <ul className="mt-8 space-y-4">
            {EXPECT.map((x) => (
              <li key={x.t} className="flex gap-4">
                <div className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary"><x.icon className="h-5 w-5" /></div>
                <div>
                  <div className="font-semibold">{x.t}</div>
                  <div className="mt-0.5 text-sm text-muted-foreground">{x.d}</div>
                </div>
              </li>
            ))}
          </ul>
          <div className="mt-8 flex items-center gap-2 rounded-xl border border-border bg-muted/50 px-4 py-3 text-sm">
            <LogIn className="h-4 w-4 text-primary" />
            <span className="text-muted-foreground">Already a customer?</span>
            <Link href="/login" className="font-semibold text-primary hover:underline">Log in to your workspace</Link>
          </div>
        </div>
        <div>
          <ContactForm />
        </div>
      </div>
    </Section>
  );
}
