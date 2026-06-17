import { Body, Controller, Get, Post, Req, UnauthorizedException, UseGuards } from "@nestjs/common";
import { AuthService } from "./auth.service";
import { JwtGuard } from "./jwt.guard";

@Controller("auth")
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post("login")
  async login(@Body() body: { username?: string; password?: string }) {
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
