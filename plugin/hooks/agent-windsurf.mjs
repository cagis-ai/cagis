// agent-windsurf.mjs — PLANNED stub for Windsurf (legacy Cascade hooks). It completes the registry (DESIGN §2.1) without claiming any
// governance: no hook capabilities (the gate fails closed if an approval is ever routed here), wire refuses,
// and detect only reports whether Windsurf (legacy Cascade hooks) looks installed. The windsurf adapter work replaces this file.
import { plannedAdapter } from "./adapter-kit.mjs";

export default plannedAdapter({
  id: "windsurf",
  label: "Windsurf (legacy Cascade hooks)",
  paths: [".codeium/windsurf"],
  bins: ["windsurf"],
});
