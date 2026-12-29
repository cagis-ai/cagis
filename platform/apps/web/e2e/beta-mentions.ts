// The word a page uses when it names each beta agent in running text, keyed by adapter id. Every spec that
// looks for beta agents by name builds its list from here (supported-agents, seo, seo-lib), so no spec can
// keep a stale copy. e2e/supported-agents.spec.ts fails until a new beta agent's word is added.
export const MENTION: Readonly<Record<string, string>> = {
  cursor: "Cursor",
  copilot: "Copilot",
  "gemini-cli": "Gemini CLI",
  antigravity: "Antigravity",
  devin: "Devin",
  windsurf: "Windsurf",
  droid: "Droid",
  junie: "Junie",
  auggie: "Auggie",
  kiro: "Kiro",
  cline: "Cline",
};

/** The words for these agents, in their order. A missing word throws, so a spec can't silently skip an agent. */
export function mentionsOf(agents: readonly { id: string }[]): string[] {
  return agents.map(({ id }) => {
    const word = MENTION[id];
    if (!word) throw new Error(`e2e/beta-mentions.ts has no word for the agent "${id}": add the name pages use for it`);
    return word;
  });
}

/** A regex that matches any of these agents' words as a whole word. */
export function mentionsRe(agents: readonly { id: string }[]): RegExp {
  return new RegExp(`\\b(?:${mentionsOf(agents).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`);
}
