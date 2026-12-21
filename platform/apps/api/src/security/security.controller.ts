import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, Query, Req, UseGuards } from "@nestjs/common";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { JwtGuard } from "../auth/jwt.guard";
import { isOrgAdmin, resolveOrg } from "../common/scope";
import { attributedAgent } from "../common/agent-source";
import { isGatewayService } from "../common/gateway-secret";
import { SecurityService } from "./security.service";
import { SecurityAnalyticsService } from "./security-analytics.service";
import { SessionAttestationService } from "./session-attestation.service";

const SEVERITIES = ["low", "medium", "high", "critical"];

// Agent-facing ingest for prompt-injection / jailbreak detections found LOCALLY by the prompt &
// output hooks. Metadata only — findings are [{id,severity,count}]; the matched prompt/output text
// never reaches the server (the hooks send rule ids + severities + counts, never the value).
@Controller("v1/security")
@UseGuards(AgentTokenGuard)
export class SecurityIngestController {
  constructor(private readonly security: SecurityService) {}

  @Post("injection")
  async injection(@Req() req: any, @Body() b: any) {
    // Injection detection rides the core gate capability — off → accept-and-drop (work as normal).
    if (!req.agent.capabilities?.gate) return { ok: true, recorded: 0 };
    const surface = String(b?.surface || "prompt").slice(0, 200);
    const raw = Array.isArray(b?.findings) ? b.findings : [];
    // Only accept injection-namespaced rule ids with a known severity; cap the batch.
    const findings = raw
      .filter((f: any) => f && typeof f.id === "string" && f.id.startsWith("injection.") && SEVERITIES.includes(String(f.severity)))
      .slice(0, 20)
      .map((f: any) => ({ id: String(f.id).slice(0, 120), category: "injection", severity: String(f.severity), count: Number(f.count) || 1 }));
    if (!findings.length) return { ok: true, recorded: 0 };
    const user = req.agent.email || req.agent.username || null;
    // `surface` is where the text came from (prompt / output:<tool>); the reporting agent arrives in the
    // separate `agent` field, normalised to AGENT_IDS (missing → claude-code; "mcp-gateway" only from the
    // attested gateway). Attribution only.
    const recorded = await this.security.record(req.agent.orgId, "injection", surface, user, findings, null, attributedAgent(b?.agent, isGatewayService(req)));
    return { ok: true, recorded };
  }
}

// Dashboard-facing read surface. Org-admin only (mirrors the DLP detections / webhooks controllers).
@Controller("security")
@UseGuards(JwtGuard)
export class SecurityController {
  constructor(
    private readonly security: SecurityService,
    private readonly analytics: SecurityAnalyticsService,
    private readonly attestation: SessionAttestationService,
  ) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }

  @Get("findings")
  findings(@Req() req: any, @Query() q: any) {
    return this.security.list(this.orgId(req, q?.org), {
      page: q?.page, pageSize: q?.pageSize, kind: q?.kind, severity: q?.severity,
      surface: q?.surface, employee: q?.employee, from: q?.from, to: q?.to,
    });
  }

  // Consolidated security & compliance posture for the CISO overview page.
  @Get("analytics")
  posture(@Req() req: any, @Query("days") days?: string, @Query("org") org?: string) {
    return this.analytics.posture(this.orgId(req, org), Number(days) || 30);
  }

  // Gate-coverage attestation (#3): enrolled/gated sessions + concrete bypass gaps (ungoverned LLM
  // users, enrolled-but-silent sessions) — turns a stripped hook into a visible, auditable anomaly.
  @Get("coverage")
  coverage(@Req() req: any, @Query("days") days?: string, @Query("org") org?: string) {
    return this.attestation.coverage(this.orgId(req, org), Number(days) || 14);
  }
}
