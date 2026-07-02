import { BadRequestException, Body, Controller, Post, Req } from "@nestjs/common";
import { McpOauthService } from "./mcp-oauth.service";
import { assertGatewayService } from "../common/gateway-secret";

// MCP-gateway OAuth authorization-code persistence. NOT under AgentTokenGuard: at /token time there
// is no agent token yet (that's what's being issued), so these are gated ONLY by the shared gateway
// service secret. The agent token inside a code is encrypted at rest by the service.
@Controller("v1/mcp/oauth")
export class McpOauthController {
  constructor(private readonly mcpOauth: McpOauthService) {}

  @Post("code")
  async store(@Req() req: any, @Body() b: any) {
    assertGatewayService(req);
    if (!b?.code || !b?.agentToken) throw new BadRequestException("code and agentToken required");
    await this.mcpOauth.store(String(b.code), String(b.agentToken), String(b.challenge || ""), String(b.redirectUri || ""), Number(b.ttlSec) || 300);
    return { ok: true };
  }

  @Post("code/consume")
  async consume(@Req() req: any, @Body() b: any) {
    assertGatewayService(req);
    const rec = await this.mcpOauth.consume(String(b?.code || ""));
    if (Math.random() < 0.02) void this.mcpOauth.sweep(); // opportunistic cleanup of expired codes
    return rec ? { found: true, ...rec } : { found: false };
  }
}
