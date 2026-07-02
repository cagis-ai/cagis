import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { UsersService } from "../users/users.service";
import { hashToken } from "./crypto";

// Authenticates the hook/agent (NOT a dashboard user): a per-employee agent token
// (raw `aia_…`) presented as a Bearer token or `x-aiactions-token` header, matched
// against `users.api_token_hash`. Populates `req.agent = { id, orgId, ... }`.
@Injectable()
export class AgentTokenGuard implements CanActivate {
  constructor(private readonly users: UsersService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const auth = req.headers["authorization"];
    const headerTok = req.headers["x-aiactions-token"] || req.headers["x-broker-token"];
    let raw = "";
    if (typeof auth === "string" && auth.startsWith("Bearer ")) raw = auth.slice(7).trim();
    else if (typeof headerTok === "string") raw = headerTok.trim();
    if (!raw) throw new UnauthorizedException("Missing agent token");

    const user = await this.users.findByTokenHash(hashToken(raw));
    if (!user) throw new UnauthorizedException("Invalid agent token");

    req.agent = { id: user.id, orgId: user.orgId, username: user.username, email: user.email || null, slackUserId: user.slackUserId || null, capabilities: await this.users.effectiveCapabilities(user) };
    return true;
  }
}
