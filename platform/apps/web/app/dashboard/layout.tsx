"use client";
import { useEffect, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import { api, getToken, clearToken } from "@/lib/api";
import { cn } from "@/lib/utils";
import { ShieldCheck, User, ScrollText, ClipboardList, Building2, LogOut, Boxes, BarChart3, Eye, Cable, Activity, Terminal, TrendingUp, Landmark, Route, Wallet, History, Network, LineChart, FileCheck2, Webhook, ShieldAlert, Gauge, Contact, UsersRound, Sparkles, Lightbulb } from "lucide-react";
import { MENU_GROUPS, isMenuHidden } from "@/lib/menu";

// key → icon. The menu DATA (keys, labels, gates) lives in lib/menu so the super-admin per-tenant
// visibility editor shares one source of truth; icons stay here to keep that catalog plain data.
const ICONS: Record<string, any> = {
  "my-agent": User, "my-usage": LineChart, coach: Lightbulb, "my-team": UsersRound,
  insights: Sparkles, "security-overview": Gauge, threats: ShieldAlert, dlp: Eye, "agent-inventory": Boxes,
  "hosted-governance": ShieldCheck, activity: Activity,
  usage: BarChart3, "cc-analytics": Terminal, adoption: TrendingUp, routing: Route, budgets: Wallet, connectors: Cable,
  policy: ScrollText, "decision-log": ClipboardList, "change-history": History, "org-governance": Landmark, compliance: FileCheck2,
  people: Contact, teams: Network, webhooks: Webhook, tenants: Building2, packages: Boxes,
};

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
  const isSuper = me.role === "super_admin";
  const isEnterprise = me.plan === "enterprise";
  const isTeamLead = !!me.leadsTeams;
  const menuConfig = (me.menuConfig || {}) as Record<string, boolean>;
  const groups = MENU_GROUPS
    .map((g) => ({
      ...g,
      items: g.items.filter((it) => {
        if (it.superOnly) return isSuper;                         // exclusive: platform-operator only
        // Per-tenant visibility set by a super admin — hides the item for this tenant's users, but NEVER
        // for a super admin (so they can't lock themselves out of Tenants / the menu editor).
        if (!isSuper && isMenuHidden(menuConfig, it.key)) return false;
        if (it.enterprise && !isEnterprise) return false;         // needs the org's Claude Enterprise APIs
        if (it.teamLead) return isTeamLead;                       // team-lead items bypass the admin floor
        if ((it.min || "admin") === "admin" && !isAdmin) return false;
        return true;
      }),
    }))
    .filter((g) => g.items.length > 0);

  const roleLabel = me.role === "super_admin" ? "Super admin" : me.role === "tenant_admin" ? "Tenant admin" : isTeamLead ? "Team lead" : "Member";
  // The org's CLAUDE plan (it decides which Anthropic APIs the connectors can read) — not a CAGIS tier.
  const planLabel = isEnterprise ? "Claude Enterprise" : me.plan === "team" ? "Claude Team / Pro" : me.plan;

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
                  const Icon = ICONS[item.key] || Boxes;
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
