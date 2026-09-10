"use client";
import { useEffect, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import { api, getToken, clearToken } from "@/lib/api";
import { cn } from "@/lib/utils";
import { ShieldCheck, User, Users, ScrollText, ClipboardList, Building2, LogOut, Boxes, BarChart3, Eye, Cable, Activity, Terminal, TrendingUp, Landmark, Route, Wallet, History, Network, LineChart, FileCheck2, Webhook, ShieldAlert, Gauge, Contact, UsersRound } from "lucide-react";

type NavItem = {
  href: string; label: string; icon: any;
  children?: { href: string; label: string }[];
  min?: "member" | "admin"; // lowest role that sees it (default admin)
  enterprise?: boolean;      // hidden unless plan === enterprise
  superOnly?: boolean;
  teamLead?: boolean;        // shows for any TEAM LEAD (me.leadsTeams), independent of the admin floor
};
type NavGroup = { label: string | null; items: NavItem[] };

// Persona-first information architecture: everyone opens into "You"; a team lead also gets "My team";
// admins (CISO) get the domain groups, risk/cost-first; the platform operator gets "Admin".
const GROUPS: NavGroup[] = [
  { label: "You", items: [
    { href: "/dashboard", label: "My agent", icon: User, min: "member" },
    { href: "/dashboard/my-usage", label: "My usage", icon: LineChart, min: "member" },
  ] },
  { label: "My team", items: [
    { href: "/dashboard/my-team", label: "Team overview", icon: UsersRound, teamLead: true },
  ] },
  { label: "Security", items: [
    { href: "/dashboard/security-overview", label: "Overview", icon: Gauge },
    { href: "/dashboard/threats", label: "Threats", icon: ShieldAlert },
    { href: "/dashboard/dlp", label: "PII / DLP", icon: Eye, children: [{ href: "/dashboard/dlp/detections", label: "Detections" }, { href: "/dashboard/dlp/bodies", label: "Forensic review" }] },
    { href: "/dashboard/inventory", label: "Agent inventory", icon: Boxes },
    { href: "/dashboard/hosted-governance", label: "Hosted governance", icon: ShieldCheck, enterprise: true },
    { href: "/dashboard/activity", label: "Activity", icon: Activity, enterprise: true },
  ] },
  { label: "Cost & usage", items: [
    { href: "/dashboard/usage", label: "Usage & cost", icon: BarChart3 },
    { href: "/dashboard/cc-analytics", label: "Claude Code", icon: Terminal },
    { href: "/dashboard/adoption", label: "Adoption", icon: TrendingUp, enterprise: true },
    { href: "/dashboard/routing", label: "LLM routing", icon: Route },
    { href: "/dashboard/budgets", label: "LLM budgets", icon: Wallet, enterprise: true },
    { href: "/dashboard/connectors", label: "Connectors", icon: Cable },
  ] },
  { label: "Governance", items: [
    { href: "/dashboard/policy", label: "Policy", icon: ScrollText },
    { href: "/dashboard/audit", label: "Decision log", icon: ClipboardList },
    { href: "/dashboard/audit-log", label: "Change history", icon: History },
    { href: "/dashboard/org-governance", label: "Org governance", icon: Landmark, enterprise: true },
    { href: "/dashboard/compliance", label: "Compliance", icon: FileCheck2, enterprise: true },
  ] },
  { label: "Organization", items: [
    { href: "/dashboard/team", label: "People", icon: Contact },
    { href: "/dashboard/teams", label: "Teams", icon: Network },
    { href: "/dashboard/integrations", label: "Webhooks", icon: Webhook },
  ] },
  { label: "Admin", items: [
    { href: "/dashboard/tenants", label: "Tenants", icon: Building2, superOnly: true },
  ] },
];

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [me, setMe] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!getToken()) { router.replace("/login"); return; }
    api("/auth/me")
      .then(async (r) => {
        if (!r.ok) { clearToken(); router.replace("/login"); return; }
        setMe(await r.json());
        setLoading(false);
      })
      .catch(() => router.replace("/login"));
  }, [router]);

  if (loading || !me) {
    return (
      <div className="min-h-screen grid place-items-center bg-background">
        <div className="flex items-center gap-3 text-muted-foreground">
          <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" /> Loading…
        </div>
      </div>
    );
  }

  const isAdmin = me.role === "tenant_admin" || me.role === "super_admin";
  const isEnterprise = me.plan === "enterprise";
  const isTeamLead = !!me.leadsTeams;
  const groups = GROUPS
    .map((g) => ({
      ...g,
      items: g.items.filter((it) => {
        if (it.superOnly) return me.role === "super_admin";       // exclusive: platform-operator only
        if (it.enterprise && !isEnterprise) return false;         // enterprise-plan gate applies to all
        if (it.teamLead) return isTeamLead;                       // team-lead items bypass the admin floor
        if ((it.min || "admin") === "admin" && !isAdmin) return false;
        return true;
      }),
    }))
    .filter((g) => g.items.length > 0);

  const roleLabel = me.role === "super_admin" ? "Super admin" : me.role === "tenant_admin" ? "Tenant admin" : isTeamLead ? "Team lead" : "Member";
  const planLabel = isEnterprise ? "Enterprise" : me.plan === "team" ? "Team" : me.plan;

  return (
    <div className="min-h-screen bg-background">
      <aside className="fixed inset-y-0 left-0 flex w-64 flex-col bg-sidebar text-sidebar-foreground">
        {/* Brand */}
        <div className="flex items-center gap-2.5 border-b border-white/10 px-5 py-4">
          <div className="grid h-8 w-8 place-items-center rounded-lg bg-brand-gradient text-white shadow-card">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <span className="text-[15px] font-bold tracking-tight text-white">CAGIS<span className="text-primary">.ai</span></span>
        </div>

        {/* Grouped nav */}
        <nav className="flex-1 overflow-y-auto px-3 py-4">
          {groups.map((group, gi) => (
            <div key={gi} className={cn(gi > 0 && "mt-5")}>
              {group.label && (
                <div className="px-3 pb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-sidebar-muted">{group.label}</div>
              )}
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = pathname === item.href;
                  const inSection = pathname === item.href || pathname.startsWith(item.href + "/");
                  return (
                    <div key={item.href}>
                      <Link
                        href={item.href}
                        className={cn(
                          "group flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                          active
                            ? "bg-primary text-white shadow-card"
                            : "text-sidebar-foreground hover:bg-sidebar-accent hover:text-white",
                        )}
                      >
                        <Icon className={cn("h-4 w-4 shrink-0", active ? "text-white" : "text-sidebar-muted group-hover:text-white")} />
                        {item.label}
                      </Link>
                      {item.children && inSection && (
                        <div className="ml-[1.35rem] mt-0.5 space-y-0.5 border-l border-white/10 pl-3">
                          {item.children.map((c) => (
                            <Link
                              key={c.href}
                              href={c.href}
                              className={cn(
                                "block rounded-md px-3 py-1.5 text-[13px] transition-colors",
                                pathname === c.href ? "text-white" : "text-sidebar-muted hover:text-white",
                              )}
                            >
                              {c.label}
                            </Link>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        {/* User */}
        <div className="border-t border-white/10 p-4">
          <div className="flex items-center gap-3">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-sidebar-accent text-sm font-semibold text-white">
              {String(me.username || "?").slice(0, 1).toUpperCase()}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold text-white">{me.username}</div>
              <div className="mt-0.5 flex items-center gap-1.5 text-[11px]">
                <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-sidebar-foreground">{roleLabel}</span>
                {planLabel && <span className="text-sidebar-muted">{planLabel}</span>}
              </div>
            </div>
            <button onClick={() => { clearToken(); router.replace("/login"); }} title="Log out" className="rounded-lg p-2 text-sidebar-muted transition-colors hover:bg-sidebar-accent hover:text-white">
              <LogOut className="h-4 w-4" />
            </button>
          </div>
          {me.orgName && <div className="mt-2 truncate px-1 text-[11px] text-sidebar-muted">{me.orgName}</div>}
        </div>
      </aside>

      <main className="ml-64 min-h-screen">
        <div className="mx-auto max-w-6xl animate-fade-in px-8 py-8">{children}</div>
      </main>
    </div>
  );
}
