// agent-gemini-cli.mjs — PLANNED stub for Gemini CLI. It completes the registry (DESIGN §2.1) without claiming any
// governance: no hook capabilities (the gate fails closed if an approval is ever routed here), wire refuses,
// and detect only reports whether Gemini CLI looks installed. The gemini-cli adapter work replaces this file.
import { plannedAdapter } from "./adapter-kit.mjs";

export default plannedAdapter({
  id: "gemini-cli",
  label: "Gemini CLI",
  paths: [".gemini/settings.json", ".gemini/installation_id", ".gemini/oauth_creds.json"],
  bins: ["gemini"],
});
