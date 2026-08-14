#!/usr/bin/env node
// aireins-bin.mjs — the multi-call binary entrypoint. It STATICALLY imports every governance
// entrypoint so `bun build --compile` embeds them all into ONE self-contained executable, removing
// the Node prerequisite on the endpoint (Claude Code / Codex invoke the hooks as `<binary> hook …`
// instead of `node …`). Dispatch:
//
//   aireins hook <approval|prompt|output|notify|inventory|session-end>   run that hook (stdin→stdout)
//   aireins mcp                                                          run the ask_human MCP server
//   aireins <config|status|agents|install|scan|reveal|otel|sync|help>    the CLI (aireins.mjs)
//
// Under plain Node the individual scripts still run directly (each keeps its own guarded `main`);
// this file just gives the compiler a single graph to embed. See plugin/BINARY.md.
import { pathToFileURL } from "node:url";
import { main as approval } from "./claude-approval-hook-v2.mjs";
import { main as prompt } from "./aireins-prompt-hook.mjs";
import { main as output } from "./aireins-output-hook.mjs";
import { main as notify } from "./claude-notify-hook.mjs";
import { main as inventory } from "./aireins-inventory.mjs";
import { main as sessionEnd } from "./aireins-session-end.mjs";
import { main as mcp } from "./aireins-ask-mcp.mjs";
import { runCli } from "./aireins.mjs";

// hook name → entrypoint. Names match buildHooksConfig() in aireins.mjs and the wired commands.
export const HOOKS = { approval, prompt, output, notify, inventory, "session-end": sessionEnd };

export function dispatch(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "hook") {
    const h = HOOKS[rest[0]];
    if (!h) { process.stderr.write(`aireins: unknown hook '${rest[0] ?? ""}'\n  known: ${Object.keys(HOOKS).join(", ")}\n`); process.exit(2); }
    return h(); // each hook owns its own stdin/stdout/exit (inventory has no exit — natural drain)
  }
  if (cmd === "mcp") return mcp();
  return runCli(argv);
}

// In a Bun `--compile` standalone binary, import.meta.url is a virtual `$bunfs/…` path that never
// equals process.argv[1] (the real executable), so the argv comparison alone would be false and the
// binary would be a silent no-op — the gate would emit no decision and fail OPEN. import.meta.main
// (true for the entry module in Bun/Deno and Node >= 24.2; undefined on older Node) is the reliable
// entry check; fall back to the argv comparison when it's undefined.
const isMain = import.meta.main ?? (!!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isMain) dispatch(process.argv.slice(2));
