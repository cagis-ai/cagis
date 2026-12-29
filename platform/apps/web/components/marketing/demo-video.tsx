import { Section, Eyebrow, Heading, Lead } from "@/components/marketing/sections";

// The "How CAGIS.ai works" explainer. Self-hosted MP4 in /public with a poster frame so the page
// paints instantly and only fetches the video on play (preload="metadata").
export function DemoVideo({
  eyebrow = "See it in action",
  heading = "How CAGIS.ai works",
  // The full path the video shows (a human approves, secrets are tokenized) is the Claude Code one: most agents
  // cannot show an approval prompt, and some have no prompt or tool-output DLP.
  lead = "Sixty seconds on the full path, as Claude Code runs it: the gate intercepts a risky action, routes what matters to a human, tokenizes secrets before they leak, and rolls the whole fleet into one console.",
  className,
}: {
  eyebrow?: string;
  heading?: string;
  lead?: string;
  className?: string;
}) {
  return (
    <Section className={className}>
      <div className="mx-auto max-w-2xl text-center">
        <Eyebrow className="justify-center">{eyebrow}</Eyebrow>
        <Heading className="mt-4">{heading}</Heading>
        <Lead className="mt-3">{lead}</Lead>
      </div>
      <div className="mx-auto mt-10 max-w-4xl">
        <div className="relative overflow-hidden rounded-2xl border border-border bg-sidebar shadow-card-lg">
          <div className="pointer-events-none absolute -top-24 left-1/2 h-64 w-[36rem] -translate-x-1/2 rounded-full bg-brand-gradient opacity-20 blur-[110px]" />
          {/* eslint-disable-next-line jsx-a11y/media-has-caption -- narration is burned-in as on-screen captions */}
          <video
            className="relative aspect-video w-full"
            controls
            preload="metadata"
            poster="/cagis-how-it-works-poster.jpg"
            playsInline
          >
            <source src="/cagis-how-it-works.mp4" type="video/mp4" />
            Your browser doesn&apos;t support embedded video —{" "}
            <a href="/cagis-how-it-works.mp4" className="underline">
              download the CAGIS.ai overview
            </a>
            .
          </video>
        </div>
        <p className="mt-3 text-center text-xs text-muted-foreground">
          60 seconds · sound on for the full walkthrough (captions included)
        </p>
      </div>
    </Section>
  );
}
