import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";

// Every legitimately-minted session carries a UUID subject (users.id = randomUUID()). Reject anything
// else up front so a malformed `sub` never reaches a `findByPk(sub)` on the UUID id column, where the
// Postgres cast would throw and surface as a 500 instead of a clean 401.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class JwtGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    const header: string = req.headers["authorization"] || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) throw new UnauthorizedException();
    try {
      const payload: any = this.jwt.verify(token);
      // Only SESSION tokens authenticate API calls. Transient tokens signed with the same secret
      // (e.g. the SSO state cookie, tagged k:"sso", which carries no subject) must NOT be accepted
      // as a bearer credential.
      if (!payload || !payload.sub || payload.k || !UUID_RE.test(String(payload.sub))) throw new UnauthorizedException();
      req.user = payload;
      return true;
    } catch {
      throw new UnauthorizedException();
    }
  }
}
