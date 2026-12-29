import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  BETA_AGENTS, BETA_MEANING, STABLE_AGENTS, SUPPORTED_AGENTS, UNTESTED, betaPartsPhrase, type AgentStatus, type SupportedAgent,
} from "@/lib/supported-agents";

// The supported coding agents, rendered from lib/supported-agents.ts (which mirrors the plugin's adapter
// registry). Beta agents always carry their badge next to the name — the supported-agents spec checks that
// on every public page. All text is plain JSX children (React escapes it).
//
// Badge text colours are one step darker than the semantic tokens: text-success on bg-success/10 is 2.7:1,
// below WCAG AA (4.5:1) for 10–11px text; emerald-800 / amber-800 clear it (e2e contrast spec).

export function StatusBadge({ status }: { status: AgentStatus }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1 ring-inset",
        status === "beta"
          ? "bg-warning/10 text-amber-800 ring-warning/25 dark:text-amber-300"
          : "bg-success/10 text-emerald-800 ring-success/25 dark:text-emerald-300",
      )}
    >
      {status === "beta" ? "Beta" : "Stable"}
    </span>
  );
}

/** The small "beta" mark next to an agent's name, or next to a stable agent's capability that is not yet tested live. */
export function BetaMark() {
  return <span className="rounded-full bg-warning/10 px-1.5 text-[10px] font-semibold uppercase text-amber-800 dark:text-amber-300">beta</span>;
}

const OUTPUT_LABEL: Record<SupportedAgent["outputDlp"], string> = {
  redacted: "Redacted",
  "mcp-only": "MCP results only",
  unconfirmed: "Sent, unconfirmed",
  none: "None",
};

function Cell({ main, note, muted, beta }: { main: string; note?: string; muted?: boolean; beta?: boolean }) {
  const notes = [note, beta ? UNTESTED : undefined].filter(Boolean).join("; ");
  // The spaces keep the cell's text readable where layout is not applied (copy/paste, crawlers, textContent):
  // "Blocks beta not yet tested…", not "Blocksbetanot yet tested…".
  return (
    <td className="px-4 py-3 align-top">
      <div className={cn("flex flex-wrap items-center gap-1.5 font-medium", muted ? "text-muted-foreground" : "text-foreground")}>
        {main}
        {beta && <> <BetaMark /></>}
      </div>
      {notes && <div className="mt-0.5 text-xs leading-snug text-muted-foreground"> {notes}</div>}
    </td>
  );
}

/** Every supported agent with its status and what CAGIS enforces on it — the one place the differences are spelled out. */
export function SupportedAgentsTable() {
  // The agent column stays put while the rest scrolls, so a row can still be told apart on a phone.
  const sticky = "sticky left-0 bg-card shadow-[inset_-1px_0_0_hsl(var(--border))]";
  return (
    <>
      {/* Six columns don't fit a phone: the table scrolls inside its card (never the page), and says so. */}
      <p className="mb-2 text-center text-xs text-muted-foreground lg:hidden">Scroll the table sideways to see every column.</p>
      <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-card">
        {/* A named, focusable region: keyboard users can scroll it even where scrollers aren't focusable (Safari). */}
        <div role="region" aria-label="Supported agents" tabIndex={0} className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          <table className="w-full min-w-[60rem] text-left text-sm">
            <caption className="sr-only">Supported coding agents: status and what CAGIS enforces on each</caption>
            <thead className="bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th scope="col" className={cn(sticky, "z-20 bg-linear-to-r from-muted/40 to-muted/40 px-4 py-3 font-semibold")}>Agent</th>
                <th scope="col" className="px-4 py-3 font-semibold">Status</th>
                <th scope="col" className="px-4 py-3 font-semibold">Approval</th>
                <th scope="col" className="px-4 py-3 font-semibold">Prompt DLP</th>
                <th scope="col" className="px-4 py-3 font-semibold">Tool-output DLP</th>
                <th scope="col" className="px-4 py-3 font-semibold">What is gated</th>
              </tr>
            </thead>
            <tbody>
              {SUPPORTED_AGENTS.map((a) => (
                <tr key={a.id} className="border-t border-border">
                  <th scope="row" className={cn(sticky, "z-10 w-40 px-4 py-3 align-top font-normal sm:w-auto")}>
                    <div className="font-semibold text-foreground">{a.name}</div>
                    <div className="mt-0.5 text-xs text-muted-foreground">{a.surface}</div>
                    {a.betaParts?.surfaces && (
                      <div className="mt-1 text-xs leading-snug text-muted-foreground"> <BetaMark /> {a.betaParts.surfaces}, {UNTESTED}.</div>
                    )}
                    <code className="mt-1 inline-block whitespace-nowrap rounded bg-secondary px-1 py-0.5 font-mono text-[11px] text-foreground/80">--agent {a.id}</code>
                  </th>
                  <td className="px-4 py-3 align-top"><StatusBadge status={a.status} /></td>
                  {a.ask
                    ? <Cell main="Allow, ask or deny" note={a.askNote} />
                    : <Cell main="Deny-only" note={["ask is enforced as deny", a.askNote].filter(Boolean).join("; ")} />}
                  {a.promptDlp ? <Cell main="Blocks" note={a.promptNote} beta={a.betaParts?.prompt} /> : <Cell main="None" muted />}
                  <Cell main={OUTPUT_LABEL[a.outputDlp]} note={a.outputNote} muted={a.outputDlp === "none"} beta={a.betaParts?.output} />
                  <td className="px-4 py-3 align-top text-xs leading-relaxed text-muted-foreground">
                    {a.gated}
                    {a.betaParts?.gated && (
                      <div className="mt-1.5"> <BetaMark /> {a.betaParts.gated}, {UNTESTED}.</div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

/** Compact lists for the home page: the stable agents, then the beta ones, each beta one badged. */
export function AgentLists({ className }: { className?: string }) {
  const item = "inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium shadow-card";
  const partlyBeta = STABLE_AGENTS.filter((a) => a.betaParts);
  return (
    <div className={className}>
      <div className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">Stable</div>
      <ul aria-label="Stable agents" className="mt-2 flex flex-wrap gap-2">
        {STABLE_AGENTS.map((a) => <li key={a.id} className={cn(item, "border-primary/25 bg-primary/10 text-primary")}>{a.shortName}</li>)}
      </ul>
      <div className="mt-4 text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">Beta</div>
      <ul aria-label={`${BETA_AGENTS.length} agents in beta`} className="mt-2 flex flex-wrap gap-2">
        {BETA_AGENTS.map((a) => (
          <li key={a.id} className={item}>
            {a.shortName} <BetaMark />
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
        The beta agents are {BETA_MEANING}.{" "}
        {partlyBeta.map((a) => `On ${a.name}, ${betaPartsPhrase(a)} are in beta too. `).join("")}
        What CAGIS can enforce differs by agent: most are deny-only, and some have no prompt or tool-output DLP.{" "}
        <Link href="/features#supported-agents" className="inline-flex items-center gap-1 font-semibold text-primary hover:underline">
          See what each agent enforces <ArrowRight className="h-3.5 w-3.5" />
        </Link>
      </p>
    </div>
  );
}
