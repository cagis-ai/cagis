// agent-copilot.mjs — PLANNED stub for GitHub Copilot. It completes the registry (DESIGN §2.1) without claiming any
// governance: no hook capabilities (the gate fails closed if an approval is ever routed here), wire refuses,
// and detect only reports whether GitHub Copilot looks installed. The copilot adapter work replaces this file.
import { plannedAdapter } from "./adapter-kit.mjs";

export default plannedAdapter({
  id: "copilot",
  label: "GitHub Copilot",
  paths: [".copilot"],
  bins: ["copilot"],
});
