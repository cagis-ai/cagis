// agent-cline.mjs — PLANNED stub for Cline. It completes the registry (DESIGN §2.1) without claiming any
// governance: no hook capabilities (the gate fails closed if an approval is ever routed here), wire refuses,
// and detect only reports whether Cline looks installed. The cline adapter work replaces this file.
import { plannedAdapter } from "./adapter-kit.mjs";

export default plannedAdapter({
  id: "cline",
  label: "Cline",
  paths: [".cline"],
  bins: ["cline"],
});
