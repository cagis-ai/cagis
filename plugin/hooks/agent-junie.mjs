// agent-junie.mjs — PLANNED stub for JetBrains Junie. It completes the registry (DESIGN §2.1) without claiming any
// governance: no hook capabilities (the gate fails closed if an approval is ever routed here), wire refuses,
// and detect only reports whether JetBrains Junie looks installed. The junie adapter work replaces this file.
import { plannedAdapter } from "./adapter-kit.mjs";

export default plannedAdapter({
  id: "junie",
  label: "JetBrains Junie",
  paths: [".junie"],
  bins: ["junie"],
});
