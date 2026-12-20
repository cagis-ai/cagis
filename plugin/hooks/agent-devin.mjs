// agent-devin.mjs — PLANNED stub for Devin. It completes the registry (DESIGN §2.1) without claiming any
// governance: no hook capabilities (the gate fails closed if an approval is ever routed here), wire refuses,
// and detect only reports whether Devin looks installed. The devin adapter work replaces this file.
import { plannedAdapter } from "./adapter-kit.mjs";

export default plannedAdapter({
  id: "devin",
  label: "Devin",
  paths: [".config/devin"],
  bins: ["devin"],
});
