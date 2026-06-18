"use client";
import { useEffect, useState } from "react";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import { api, getToken, clearToken } from "@/lib/api";
import { cn } from "@/lib/utils";
import { ShieldCheck, User, Users, ScrollText, Plug, ClipboardList, Building2, LogOut, Boxes, BarChart3, Eye } from "lucide-react";

const NAV: Record<string, { href: string; label: string; icon: any }[]> = {
  member: [{ href: "/dashboard", label: "My Agent", icon: User }],
  tenant_admin: [
    { href: "/dashboard", label: "My Agent", icon: User },
    { href: "/dashboard/inventory", label: "Inventory", icon: Boxes },
    { href: "/dashboard/usage", label: "Usage & cost", icon: BarChart3 },
    { href: "/dashboard/dlp", label: "PII / DLP", icon: Eye },
    { href: "/dashboard/team", label: "Team", icon: Users },
    { href: "/dashboard/policy", label: "Policy", icon: ScrollText },
    { href: "/dashboard/integrations", label: "Integrations", icon: Plug },
    { href: "/dashboard/audit", label: "Audit", icon: ClipboardList },
  ],
  super_admin: [
    { href: "/dashboard", label: "My Agent", icon: User },
    { href: "/dashboard/tenants", label: "Tenants", icon: Building2 },
    { href: "/dashboard/inventory", label: "Inventory", icon: Boxes },
    { href: "/dashboard/usage", label: "Usage & cost", icon: BarChart3 },
    { href: "/dashboard/dlp", label: "PII / DLP", icon: Eye },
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

  const nav = NAV[me.role] || NAV.member;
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
            return (
              <Link
                key={item.href}
                href={item.href}
                className={cn(
                  "flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                  active ? "bg-primary text-white" : "text-sidebar-foreground hover:bg-white/10 hover:text-white",
                )}
              >
                <Icon className="h-4 w-4" />
                {item.label}
              </Link>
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
