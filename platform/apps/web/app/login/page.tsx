"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api, apiJson, setToken } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardDescription } from "@/components/ui/card";
import { Logo } from "@/components/brand/logo";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";

// Where to land after auth, by role: admins (tenant/super) get the Insights board; everyone else gets My
// agent (/dashboard). Falls back to /dashboard on any error, and to /dashboard if a super-admin hid Insights
// for this tenant. Runs after the token is set, so /auth/me is authenticated.
async function landingPath(): Promise<string> {
  try {
    const me = await apiJson<{ role?: string; menuConfig?: Record<string, boolean> }>("/auth/me");
    const isAdmin = me?.role === "tenant_admin" || me?.role === "super_admin";
    const insightsHidden = me?.role !== "super_admin" && me?.menuConfig?.insights === false;
    return isAdmin && !insightsHidden ? "/dashboard/insights" : "/dashboard";
  } catch {
    return "/dashboard";
  }
}

export default function LoginPage() {
  const router = useRouter();
  const [username, setU] = useState("");
  const [password, setP] = useState("");
  const [error, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [ssoOrg, setSsoOrg] = useState("");
  const API = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8091";

  // SSO round-trip: the API redirects back to /login#sso=<token> on success (fragment → never sent to
  // a server or leaked in a Referer), or /login?sso_error=… on failure.
  useEffect(() => {
    const err = new URLSearchParams(window.location.search).get("sso_error");
    if (err) setErr(err);
    if (window.location.hash.startsWith("#sso=")) {
      const t = decodeURIComponent(window.location.hash.slice(5));
      window.history.replaceState(null, "", window.location.pathname); // strip the token from the URL
      if (t) { setToken(t); landingPath().then((path) => router.replace(path)); }
    }
  }, [router]);

  function startSso(e: React.FormEvent) {
    e.preventDefault();
    const slug = ssoOrg.trim().toLowerCase();
    if (slug) window.location.href = `${API}/auth/sso/${encodeURIComponent(slug)}/start`;
  }

  function startSaml() {
    const slug = ssoOrg.trim().toLowerCase();
    if (slug) window.location.href = `${API}/auth/saml/${encodeURIComponent(slug)}/login`;
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setLoading(true);
    try {
      const res = await api("/auth/login", { method: "POST", body: JSON.stringify({ username, password }) });
      if (!res.ok) {
        setErr("Invalid username or password");
        setLoading(false);
        return;
      }
      const data = await res.json();
      setToken(data.token);
      router.replace(await landingPath());
    } catch {
      setErr("Could not reach the server");
      setLoading(false);
    }
  }

  return (
    <div className="relative min-h-screen flex items-center justify-center bg-background px-4">
      <div className="pointer-events-none absolute -top-32 left-1/2 h-[32rem] w-[32rem] -translate-x-1/2 rounded-full bg-brand-gradient opacity-[0.14] blur-[120px]" />
      <div className="relative w-full max-w-md">
        <Link href="/" className="mb-4 inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground">
          <ArrowLeft className="h-4 w-4" /> Back to home
        </Link>
        <Card className="shadow-card-lg">
        <CardHeader className="space-y-2">
          <Link href="/" aria-label="CAGIS.ai home"><Logo /></Link>
          <h1 className="text-xl font-semibold leading-none tracking-tight">Sign in to your workspace</h1>
          <CardDescription>Governance, security &amp; cost control for your AI coding agents.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="space-y-4">
            {error && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{error}</div>}
            <div className="space-y-1.5">
              <Label htmlFor="u">Username</Label>
              <Input id="u" value={username} onChange={(e) => setU(e.target.value)} autoFocus required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="p">Password</Label>
              <Input id="p" type="password" value={password} onChange={(e) => setP(e.target.value)} required />
            </div>
            <Button type="submit" className="w-full" disabled={loading}>
              {loading ? "Signing in…" : "Sign in"}
            </Button>
          </form>
          <div className="mt-5 space-y-2 border-t pt-4">
            <Label htmlFor="ssoOrg" className="text-xs text-muted-foreground">Single sign-on — enter your org, then choose your identity provider</Label>
            <form onSubmit={startSso} className="flex gap-2">
              <Input id="ssoOrg" value={ssoOrg} onChange={(e) => setSsoOrg(e.target.value)} placeholder="your-org slug" aria-label="Organization slug for SSO" />
              <Button type="submit" variant="outline" disabled={!ssoOrg.trim()}>OIDC</Button>
              <Button type="button" variant="outline" onClick={startSaml} disabled={!ssoOrg.trim()}>SAML</Button>
            </form>
          </div>
        </CardContent>
      </Card>
      </div>
    </div>
  );
}
