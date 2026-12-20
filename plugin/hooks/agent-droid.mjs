// agent-droid.mjs — PLANNED stub for Factory Droid. It completes the registry (DESIGN §2.1) without claiming any
// governance: no hook capabilities (the gate fails closed if an approval is ever routed here), wire refuses,
// and detect only reports whether Factory Droid looks installed. The droid adapter work replaces this file.
import { plannedAdapter } from "./adapter-kit.mjs";

export default plannedAdapter({
  id: "droid",
  label: "Factory Droid",
  paths: [".factory"],
  bins: ["droid"],
});
