// agent-antigravity.mjs — PLANNED stub for Google Antigravity. It completes the registry (DESIGN §2.1) without claiming any
// governance: no hook capabilities (the gate fails closed if an approval is ever routed here), wire refuses,
// and detect only reports whether Google Antigravity looks installed. The antigravity adapter work replaces this file.
import { plannedAdapter } from "./adapter-kit.mjs";

export default plannedAdapter({
  id: "antigravity",
  label: "Google Antigravity",
  paths: [".gemini/antigravity", ".gemini/antigravity-cli", ".gemini/config/hooks.json"],
  bins: ["agy"],
});
