import { ForbiddenException } from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";

// Gateway-service auth: the request presents CAGIS_GATEWAY_SECRET in the x-cagis-service header
// (timing-safe, fail-closed: no secret configured → never true). Only the trusted gateways hold it.
export function isGatewayService(req: any): boolean {
  const secret = process.env.CAGIS_GATEWAY_SECRET || "";
  const presented = String(req?.headers?.["x-cagis-service"] || "");
  return secret.length > 0 && presented.length === secret.length && timingSafeEqual(Buffer.from(presented), Buffer.from(secret));
}

// Require it on endpoints the trusted gateways call that expose secrets or write trusted state — so a
// bare employee agent token can never reach them.
export function assertGatewayService(req: any): void {
  if (!isGatewayService(req)) throw new ForbiddenException("gateway service secret required");
}
