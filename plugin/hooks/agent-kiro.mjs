// agent-kiro.mjs — PLANNED stub for Kiro. It completes the registry (DESIGN §2.1) without claiming any
// governance: no hook capabilities (the gate fails closed if an approval is ever routed here), wire refuses,
// and detect only reports whether Kiro looks installed. The kiro adapter work replaces this file.
import { plannedAdapter } from "./adapter-kit.mjs";

export default plannedAdapter({
  id: "kiro",
  label: "Kiro",
  paths: [".kiro"],
  bins: ["kiro-cli"],
});
