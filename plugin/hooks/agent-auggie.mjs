// agent-auggie.mjs — PLANNED stub for Augment Auggie. It completes the registry (DESIGN §2.1) without claiming any
// governance: no hook capabilities (the gate fails closed if an approval is ever routed here), wire refuses,
// and detect only reports whether Augment Auggie looks installed. The auggie adapter work replaces this file.
import { plannedAdapter } from "./adapter-kit.mjs";

export default plannedAdapter({
  id: "auggie",
  label: "Augment Auggie",
  paths: [".augment"],
  bins: ["auggie"],
});
