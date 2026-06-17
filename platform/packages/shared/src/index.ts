// Types shared between the NestJS API and the Next.js web app.

export type Role = "super_admin" | "tenant_admin" | "member";
export type Effect = "allow" | "deny" | "ask";
export type Risk = "low" | "medium" | "high";
export type OnTimeout = "allow" | "deny" | "ask";
export type ChannelType = "slack" | "teams" | "telegram";
export type ApprovalStatus = "pending" | "allow" | "deny" | "ask";

export interface SessionUser {
  id: string;
  username: string;
  role: Role;
  orgId: string | null;
  orgName: string | null;
}
