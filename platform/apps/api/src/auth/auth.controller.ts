import { Body, Controller, Get, HttpException, HttpStatus, Post, Req, UnauthorizedException, UseGuards } from "@nestjs/common";
import { AuthService } from "./auth.service";
import { JwtGuard } from "./jwt.guard";
import { RateLimiter } from "../common/rate-limit";
import { clientIp } from "../common/client-ip";

@Controller("auth")
export class AuthController {
  // Brute-force protection for password login (SAML + token-reveal already rate-limit; this was the
  // remaining open door). Per-IP plus per-(IP, username) sliding windows, keyed off the spoof-resistant
  // clientIp() (rightmost X-Forwarded-For). In-memory / per-instance — move to a shared store (Redis)
  // for multi-replica. Deliberately NOT a global per-username limiter: that would let an attacker lock
  // a victim out (login DoS); per-(IP,username) stops single-source credential stuffing without that.
  private static ipLimiter = new RateLimiter(30, 300_000); // 30 attempts / 5 min / IP
  private static userLimiter = new RateLimiter(10, 300_000); // 10 / 5 min / (IP, username)

  constructor(private readonly auth: AuthService) {}

  @Post("login")
  async login(@Req() req: any, @Body() body: { username?: string; password?: string }) {
    const ip = clientIp(req);
    const uname = String(body?.username ?? "").toLowerCase();
    if (!AuthController.ipLimiter.allow(ip) || !AuthController.userLimiter.allow(`${ip}|${uname}`)) {
      throw new HttpException("Too many login attempts — please wait a few minutes and try again.", HttpStatus.TOO_MANY_REQUESTS);
    }
    const result = await this.auth.login(body?.username ?? "", body?.password ?? "");
    if (!result) throw new UnauthorizedException("Invalid username or password");
    return result;
  }

  @Get("me")
  @UseGuards(JwtGuard)
  async me(@Req() req: any) {
    return this.auth.me(req.user.sub);
  }
}
