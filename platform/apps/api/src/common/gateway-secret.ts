import { ForbiddenException } from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";

// Gateway-service auth: require CAGIS_GATEWAY_SECRET in the x-cagis-service header (timing-safe,
// fail-closed). Used by endpoints the trusted gateways call that expose secrets or write trusted
// state — so a bare employee agent token can never reach them.
export function assertGatewayService(req: any): void {
  const secret = process.env.CAGIS_GATEWAY_SECRET || "";
  const presented = String(req.headers?.["x-cagis-service"] || "");
  const ok = secret.length > 0 && presented.length === secret.length && timingSafeEqual(Buffer.from(presented), Buffer.from(secret));
  if (!ok) throw new ForbiddenException("gateway service secret required");
}
