// Resolves which org a request acts on: super admins may target any org (via the
// `org` query/body field); tenant admins and members are locked to their own.
export function resolveOrg(user: any, requested?: string | null): string | null {
  return user?.role === "super_admin" ? requested || user?.orgId || null : user?.orgId || null;
}

export function isOrgAdmin(user: any): boolean {
  return user?.role === "super_admin" || user?.role === "tenant_admin";
}
