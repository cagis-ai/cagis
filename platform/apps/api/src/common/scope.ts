import { BadRequestException, ForbiddenException } from "@nestjs/common";

// Resolves which org a request acts on: super admins may target any org (via the
// `org` query/body field); tenant admins and members are locked to their own.
export function resolveOrg(user: any, requested?: string | null): string | null {
  return user?.role === "super_admin" ? requested || user?.orgId || null : user?.orgId || null;
}

export function isOrgAdmin(user: any): boolean {
  return user?.role === "super_admin" || user?.role === "tenant_admin";
}

// Team-scoped analytics access, centralized so every analytics endpoint enforces the SAME authz (never
// duplicate this): an org admin → the whole org (or a specific `?team=`); a team lead → the union of the
// teams they lead (or one led team); everyone else → 403. Returns the org + the member email set to filter
// by (`emails: null` = whole org, only for an admin with no team filter). `users` is the UsersService.
export async function resolveTeamScope(
  user: any,
  users: { teamsLedBy(orgId: string, userId: string): Promise<string[]>; teamMemberEmails(orgId: string, teamIds: string[]): Promise<string[]> },
  requested?: string | null,
  teamId?: string | null,
): Promise<{ orgId: string; emails: string[] | null; team: boolean }> {
  if (isOrgAdmin(user)) {
    const orgId = resolveOrg(user, requested);
    if (!orgId) throw new BadRequestException("org required: pass ?org=<id> or authenticate as a tenant admin");
    if (teamId) return { orgId, emails: await users.teamMemberEmails(orgId, [teamId]), team: true };
    return { orgId, emails: null, team: false };
  }
  const orgId = user?.orgId;
  if (!orgId) throw new ForbiddenException();
  const led = await users.teamsLedBy(orgId, user.sub);
  const scoped = teamId ? led.filter((t) => t === teamId) : led;
  if (!scoped.length) throw new ForbiddenException(); // not an admin and leads no team → self-service only
  return { orgId, emails: await users.teamMemberEmails(orgId, scoped), team: true };
}
