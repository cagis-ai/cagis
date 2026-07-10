"use client";
import { useEffect, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import { api, getToken, clearToken } from "@/lib/api";
import { cn } from "@/lib/utils";
import { ShieldCheck, User, Users, ScrollText, Plug, ClipboardList, Building2, LogOut, Boxes, BarChart3, Eye, Cable, Activity, Terminal, TrendingUp, Landmark, Route, Wallet, History, Network, LineChart } from "lucide-react";

type NavItem = { href: string; label: string; icon: any; children?: { href: string; label: string }[] };
const DLP_ITEM: NavItem = { href: "/dashboard/dlp", label: "PII / DLP", icon: Eye, children: [{ href: "/dashboard/dlp/detections", label: "Detections" }, { href: "/dashboard/dlp/bodies", label: "Forensic review" }] };
const NAV: Record<string, NavItem[]> = {
  member: [
    { href: "/dashboard", label: "My Agent", icon: User },
    { href: "/dashboard/my-usage", label: "My usage", icon: LineChart },
  ],
  tenant_admin: [
    { href: "/dashboard", label: "My Agent", icon: User },
    { href: "/dashboard/inventory", label: "Inventory", icon: Boxes },
    { href: "/dashboard/usage", label: "Usage & cost", icon: BarChart3 },
    { href: "/dashboard/teams", label: "Teams", icon: Network },
    { href: "/dashboard/cc-analytics", label: "Claude Code", icon: Terminal },
    { href: "/dashboard/adoption", label: "Adoption", icon: TrendingUp },
    { href: "/dashboard/connectors", label: "Connectors", icon: Cable },
    { href: "/dashboard/activity", label: "Activity", icon: Activity },
    { href: "/dashboard/org-governance", label: "Org governance", icon: Landmark },
    { href: "/dashboard/hosted-governance", label: "Hosted governance", icon: ShieldCheck },
    { href: "/dashboard/routing", label: "LLM routing", icon: Route },
    { href: "/dashboard/budgets", label: "LLM budgets", icon: Wallet },
    DLP_ITEM,
    { href: "/dashboard/team", label: "Team", icon: Users },
    { href: "/dashboard/policy", label: "Policy", icon: ScrollText },
    { href: "/dashboard/integrations", label: "Integrations", icon: Plug },
    { href: "/dashboard/audit", label: "Audit", icon: ClipboardList },
    { href: "/dashboard/audit-log", label: "Config audit", icon: History },
  ],
  super_admin: [
    { href: "/dashboard", label: "My Agent", icon: User },
    { href: "/dashboard/tenants", label: "Tenants", icon: Building2 },
    { href: "/dashboard/inventory", label: "Inventory", icon: Boxes },
    { href: "/dashboard/usage", label: "Usage & cost", icon: BarChart3 },
    { href: "/dashboard/teams", label: "Teams", icon: Network },
    { href: "/dashboard/cc-analytics", label: "Claude Code", icon: Terminal },
    { href: "/dashboard/adoption", label: "Adoption", icon: TrendingUp },
    { href: "/dashboard/connectors", label: "Connectors", icon: Cable },
    { href: "/dashboard/activity", label: "Activity", icon: Activity },
    { href: "/dashboard/org-governance", label: "Org governance", icon: Landmark },
    { href: "/dashboard/hosted-governance", label: "Hosted governance", icon: ShieldCheck },
    { href: "/dashboard/routing", label: "LLM routing", icon: Route },
    { href: "/dashboard/budgets", label: "LLM budgets", icon: Wallet },
    DLP_ITEM,
  ],
};

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [me, setMe] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!getToken()) {
      router.replace("/login");
      return;
    }
    api("/auth/me")
      .then(async (r) => {
        if (!r.ok) {
          clearToken();
          router.replace("/login");
          return;
        }
        setMe(await r.json());
        setLoading(false);
      })
      .catch(() => router.replace("/login"));
  }, [router]);

  if (loading || !me) {
    return <div className="min-h-screen flex items-center justify-center text-muted-foreground">Loading…</div>;
  }

  // Enterprise-only dashboards (their data comes from Enterprise-plan Analytics/Compliance APIs).
  // Hidden on Team. LLM routing is available on ALL tiers (the gateway + /org/routing aren't
  // plan-gated) — it's the opt-in resilience/metering layer any org can turn on.
  const ENTERPRISE_HREFS = new Set(["/dashboard/adoption", "/dashboard/activity", "/dashboard/org-governance", "/dashboard/hosted-governance", "/dashboard/budgets"]);
  let nav = (NAV[me.role] || NAV.member).filter((item) => me.plan === "enterprise" || !ENTERPRISE_HREFS.has(item.href));
  // A member who leads a team gets team-scoped analytics (backend scope()) — surface it in nav.
  if (me.role === "member" && me.leadsTeams) nav = [...nav, { href: "/dashboard/usage", label: "Team usage", icon: BarChart3 }];
  const roleLabel = me.role === "super_admin" ? "Super admin" : me.role === "tenant_admin" ? "Tenant admin" : "Member";

  return (
    <div className="min-h-screen">
      <aside className="w-64 fixed inset-y-0 left-0 bg-sidebar text-sidebar-foreground flex flex-col">
        <div className="px-5 py-4 flex items-center gap-2 text-white border-b border-white/10">
          <ShieldCheck className="h-5 w-5" />
          <span className="font-bold tracking-tight">Reins</span>
        </div>
        <nav className="flex-1 p-3 space-y-1">
          {nav.map((item) => {
            const Icon = item.icon;
            const active = pathname === item.href;
            const inSection = pathname === item.href || pathname.startsWith(item.href + "/");
            return (
              <div key={item.href}>
                <Link
                  href={item.href}
                  className={cn(
                    "flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                    active ? "bg-primary text-white" : "text-sidebar-foreground hover:bg-white/10 hover:text-white",
                  )}
                >
                  <Icon className="h-4 w-4" />
                  {item.label}
                </Link>
                {item.children && inSection && (
                  <div className="ml-7 mt-1 space-y-1 border-l border-white/10 pl-3">
                    {item.children.map((c) => (
                      <Link
                        key={c.href}
                        href={c.href}
                        className={cn(
                          "block rounded-md px-3 py-1.5 text-sm transition-colors",
                          pathname === c.href ? "bg-primary/80 text-white" : "text-sidebar-foreground hover:bg-white/10 hover:text-white",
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
        </nav>
        <div className="border-t border-white/10 p-4 text-xs">
          <div className="text-white font-semibold">{me.username}</div>
          <div className="mt-1 inline-block rounded-full bg-white/10 px-2 py-0.5">{roleLabel}</div>
          {me.orgName && <div className="mt-1 opacity-70">{me.orgName}</div>}
          <button
            onClick={() => {
              clearToken();
              router.replace("/login");
            }}
            className="mt-3 flex items-center gap-2 opacity-80 hover:text-white"
          >
            <LogOut className="h-3.5 w-3.5" />
            Log out
          </button>
        </div>
      </aside>
      <main className="ml-64 p-8 max-w-5xl">{children}</main>
    </div>
  );
}
