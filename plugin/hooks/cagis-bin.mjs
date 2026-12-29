#!/usr/bin/env node
// cagis-bin.mjs — the multi-call binary entrypoint. It STATICALLY imports every governance
// entrypoint so `bun build --compile` embeds them all into ONE self-contained executable, removing
// the Node prerequisite on the endpoint (Claude Code / Codex invoke the hooks as `<binary> hook …`
// instead of `node …`). Dispatch:
//
//   cagis hook <approval|prompt|output|inventory|session-end|usage|forensic|capture> [--agent <id>] [--event <e>]
//                                                       run that hook (stdin→stdout)
//   cagis <config|status|agents|install|unwire|captures|scan|reveal|otel|sync|help>    the CLI (cagis.mjs)
//
// This is the SOLE self-executing entrypoint: it unconditionally dispatches on argv. Every other
// module in the bundle ONLY exports (no `import.meta.main`, no self-run) — so in BOTH plain Node
// (`node cagis-bin.mjs <verb>`) and the compiled binary (`<binary> <verb>`), importing any hook
// runs nothing on its own and only this file drives execution. That removes the reliance on
// `import.meta.main`, which is unreliable inside a Bun `--compile` binary (there every embedded
// module would self-execute on import, so the gate emitted foreign output / ran side effects
// instead of a single decision). See plugin/BINARY.md.
import { main as approval } from "./claude-approval-hook-v2.mjs";
import { main as prompt } from "./cagis-prompt-hook.mjs";
import { main as output } from "./cagis-output-hook.mjs";
import { main as inventory } from "./cagis-inventory.mjs";
import { main as sessionEnd } from "./cagis-session-end.mjs";
import { main as usage } from "./cagis-usage.mjs";
import { main as forensic } from "./cagis-forensic-hook.mjs";
import { main as capture } from "./cagis-capture.mjs";
import { runCli } from "./cagis.mjs";

// hook name → entrypoint. Names match buildHooksConfig() in cagis.mjs and the wired commands; `capture` is
// the exception — never wired by `cagis install`, only by hand to record payloads (cagis-capture.mjs).
export const HOOKS = { approval, prompt, output, inventory, "session-end": sessionEnd, usage, forensic, capture };

export function dispatch(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "hook") {
    const h = HOOKS[rest[0]];
    if (!h) { process.stderr.write(`cagis: unknown hook '${rest[0] ?? ""}'\n  known: ${Object.keys(HOOKS).join(", ")}\n`); process.exit(2); }
    // The args after the hook name (`--agent <id>`, `--event <name>`) go to the hook. Each hook owns its
    // own stdin/stdout/exit (inventory has no exit — natural drain).
    return h(rest.slice(1));
  }
  return runCli(argv);
}

// Unconditional: this module is only ever loaded as the process entrypoint (directly via `node`
// or as the compiled binary) — nothing imports it. No `import.meta.main` guard: that check is
// unreliable in a Bun `--compile` binary, and here it is unnecessary because this is the one and
// only self-executing module. Tests spawn it as a subprocess (`node cagis-bin.mjs <verb>`), never
// import it, so the top-level dispatch runs only for a real invocation.
dispatch(process.argv.slice(2));
