// Canonical dashboard menu — the single source of truth shared by the sidebar (app/dashboard/layout.tsx)
// and the super-admin per-tenant "Menu visibility" editor (app/dashboard/tenants/[id]). Each item has a
// stable `key`; a super admin can hide an item for a tenant (orgs.menuConfig[key] = false), and the
// layout renders accordingly. Keep icons OUT of here (layout maps key → icon) so this stays plain data.

export type MenuItem = {
  key: string;
  href: string;
  label: string;
  min?: "member" | "admin"; // lowest role that sees it (default admin)
  // Hidden unless the org's CLAUDE plan is Enterprise. Only for dashboards that read Anthropic's
  // Enterprise-only Analytics / Compliance APIs and so have nothing to show without them. This is NOT a
  // CAGIS tier — CAGIS has one edition; never use it to hold back a first-party feature.
  enterprise?: boolean;
  superOnly?: boolean; // platform operator only — never tenant-configurable
  teamLead?: boolean; // shows for any team lead (me.leadsTeams), bypassing the admin floor
  children?: { href: string; label: string }[];
};
export type MenuGroup = { label: string | null; items: MenuItem[] };

export const MENU_GROUPS: MenuGroup[] = [
  { label: "You", items: [
    { key: "my-agent", href: "/dashboard", label: "My agent", min: "member" },
    { key: "my-usage", href: "/dashboard/my-usage", label: "My usage", min: "member" },
    { key: "coach", href: "/dashboard/coach", label: "Coach", min: "member" },
  ] },
  { label: "My team", items: [
    { key: "my-team", href: "/dashboard/my-team", label: "Team overview", teamLead: true },
    { key: "team-usage", href: "/dashboard/team-usage", label: "Team usage", teamLead: true },
  ] },
  { label: "Security", items: [
    { key: "insights", href: "/dashboard/insights", label: "Insights" },
    { key: "security-overview", href: "/dashboard/security-overview", label: "Overview" },
    { key: "threats", href: "/dashboard/threats", label: "Threats" },
    { key: "dlp", href: "/dashboard/dlp", label: "PII / DLP", children: [{ href: "/dashboard/dlp/detections", label: "Detections" }, { href: "/dashboard/dlp/bodies", label: "Forensic review" }] },
    { key: "agent-inventory", href: "/dashboard/inventory", label: "Agent inventory" },
    { key: "hosted-governance", href: "/dashboard/hosted-governance", label: "Hosted governance", enterprise: true },
    { key: "activity", href: "/dashboard/activity", label: "Activity", enterprise: true },
  ] },
  { label: "Cost & usage", items: [
    { key: "usage", href: "/dashboard/usage", label: "Usage & cost" },
    { key: "cc-analytics", href: "/dashboard/cc-analytics", label: "Claude Code" },
    { key: "quality", href: "/dashboard/quality", label: "Quality" },
    { key: "roi", href: "/dashboard/roi", label: "ROI & value" },
    { key: "adoption", href: "/dashboard/adoption", label: "Adoption", enterprise: true },
    { key: "routing", href: "/dashboard/routing", label: "LLM routing" },
    { key: "budgets", href: "/dashboard/budgets", label: "LLM budgets" },
    { key: "connectors", href: "/dashboard/connectors", label: "Connectors" },
  ] },
  { label: "Governance", items: [
    { key: "policy", href: "/dashboard/policy", label: "Policy" },
    { key: "decision-log", href: "/dashboard/audit", label: "Decision log" },
    { key: "change-history", href: "/dashboard/audit-log", label: "Change history" },
    { key: "org-governance", href: "/dashboard/org-governance", label: "Org governance" },
    { key: "compliance", href: "/dashboard/compliance", label: "Compliance" },
  ] },
  { label: "Organization", items: [
    { key: "people", href: "/dashboard/team", label: "People" },
    { key: "teams", href: "/dashboard/teams", label: "Teams" },
    { key: "webhooks", href: "/dashboard/integrations", label: "Webhooks" },
  ] },
  { label: "Admin", items: [
    { key: "tenants", href: "/dashboard/tenants", label: "Tenants", superOnly: true },
    { key: "packages", href: "/dashboard/packages", label: "Packages", superOnly: true },
  ] },
];

// The items a super admin may show/hide per tenant — everything except platform-operator-only items
// (which a super admin sees regardless, and menuConfig never gates a super_admin).
export const MENU_CATALOG: (MenuItem & { group: string | null })[] = MENU_GROUPS.flatMap((g) =>
  g.items.filter((it) => !it.superOnly).map((it) => ({ ...it, group: g.label })),
);

// A menu item is hidden for a tenant when the super admin set its key to false.
export const isMenuHidden = (menuConfig: Record<string, boolean> | undefined | null, key: string) =>
  !!menuConfig && menuConfig[key] === false;
