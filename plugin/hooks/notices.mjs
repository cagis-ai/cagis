// notices.mjs — governance notices a `cagis install` run could not show. Self-update re-runs `install --no-config`
// detached with its output discarded, so "Codex does not run the CAGIS hooks until you trust them" (and a wiring
// that failed) reached nobody. Such an install keeps them in ~/.cagis/pending-notices.json (saveNotices); the next
// SessionStart that can show the user a message shows the ones still true (pendingNoticeText) and clears the file.
//
//   { agent: <adapter id>, kind: "needs-trust" | "failed" | "kept-trusted", text }
//   needs-trust / failed  still true only while detect() says the agent is installed and not governed
//   kept-trusted          informational (trusted hooks left as they are, an update is available): shown once
//
// Best-effort everywhere: a file that cannot be read, parsed or written means no notice, never a failed hook.
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";

const KINDS = new Set(["needs-trust", "failed", "kept-trusted"]);
const MAX_NOTICES = 20;
const MAX_TEXT = 600;

export const noticesFile = (home) => join(home, ".cagis", "pending-notices.json");

const valid = (n) => n !== null && typeof n === "object" && typeof n.agent === "string" && /^[a-z0-9-]{1,64}$/.test(n.agent)
  && KINDS.has(n.kind) && typeof n.text === "string" && n.text.trim() !== "";
const clean = (n) => ({ agent: n.agent, kind: n.kind, text: n.text.trim().slice(0, MAX_TEXT) });

// Replace the pending notices with `notices` (an install reports the state it left; [] clears). 0600.
export function saveNotices(home, notices) {
  const file = noticesFile(home);
  const list = (Array.isArray(notices) ? notices : []).filter(valid).map(clean).slice(0, MAX_NOTICES);
  try {
    if (!list.length) { rmSync(file, { force: true }); return; }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(list, null, 2) + "\n", { mode: 0o600 });
  } catch { /* best-effort: the notice is lost, as it was before */ }
}

export function readNotices(home) {
  try {
    const list = JSON.parse(readFileSync(noticesFile(home), "utf8"));
    return Array.isArray(list) ? list.filter(valid).map(clean) : [];
  } catch { return []; }
}

// The pending notices that are still true, as one message ("" when none). Reads only: the caller clears the file
// (clearNotices) once the message is shown — or when "" says nothing is left to show. `adapters` is the registry
// (an id it does not know is dropped).
export function pendingNoticeText(home, adapters) {
  const still = readNotices(home).filter((n) => {
    const a = adapters && Object.prototype.hasOwnProperty.call(adapters, n.agent) ? adapters[n.agent] : null;
    if (!a) return false;
    if (n.kind === "kept-trusted") return true;
    try {
      const d = a.detect({ home });
      return d?.installed === true && d.governed !== true;
    } catch { return true; } // detect never throws; if it did, the notice may still hold
  });
  return [...new Set(still.map((n) => n.text))].join(" ");
}

export const clearNotices = (home) => saveNotices(home, []);
