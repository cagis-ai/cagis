// agent-cursor.mjs — PLANNED stub for Cursor. It completes the registry (DESIGN §2.1) without claiming any
// governance: no hook capabilities (the gate fails closed if an approval is ever routed here), wire refuses,
// and detect only reports whether Cursor looks installed. The cursor adapter work replaces this file.
import { plannedAdapter } from "./adapter-kit.mjs";

export default plannedAdapter({
  id: "cursor",
  label: "Cursor",
  paths: [".cursor"],
  bins: ["cursor-agent"],
});
