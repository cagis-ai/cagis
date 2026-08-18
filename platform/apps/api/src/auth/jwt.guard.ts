import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";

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
      if (!payload || !payload.sub || payload.k) throw new UnauthorizedException();
      req.user = payload;
      return true;
    } catch {
      throw new UnauthorizedException();
    }
  }
}
