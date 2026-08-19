import { BadRequestException } from "@nestjs/common";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

// SSRF guard for admin-supplied outbound endpoints (OIDC issuer/token/JWKS, client webhook URLs, …).
// Any of these is set by a tenant admin and fetched server-side — without this a URL could point at
// cloud metadata (169.254.169.254), loopback, or internal services. Reject non-public targets.
export function isPrivateAddr(ip: string): boolean {
  const addr = ip.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const fam = isIP(addr);
  if (fam === 4) {
    const o = addr.split(".").map((n) => parseInt(n, 10));
    if (o.length !== 4 || o.some((n) => Number.isNaN(n))) return true;
    if (o[0] === 0 || o[0] === 10 || o[0] === 127) return true;
    if (o[0] === 169 && o[1] === 254) return true;              // link-local incl. cloud metadata
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
    if (o[0] === 192 && o[1] === 168) return true;
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true; // CGNAT 100.64/10
    if (o[0] >= 224) return true;                               // multicast / reserved
    return false;
  }
  if (fam === 6) {
    if (addr === "::1" || addr === "::") return true;
    if (addr.startsWith("fc") || addr.startsWith("fd")) return true;                       // ULA fc00::/7
    if (["fe8", "fe9", "fea", "feb"].some((p) => addr.startsWith(p))) return true;         // link-local fe80::/10
    const m = addr.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);                                    // IPv4-mapped
    if (m) return isPrivateAddr(m[1]);
    return false;
  }
  return true; // not a recognized IP literal → treat as unsafe
}

// Require https + a publicly-routable host. Resolved at call time (right before the fetch) so a
// DNS rebind narrows to a small window rather than being decided once at config time.
export async function assertPublicHttps(u: string, label = "endpoint"): Promise<void> {
  let url: URL;
  try { url = new URL(u); } catch { throw new BadRequestException(`${label} is not a valid URL`); }
  if (url.protocol !== "https:") throw new BadRequestException(`${label} must use https`);
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal"))
    throw new BadRequestException(`${label} host is not allowed`);
  if (isIP(host)) { if (isPrivateAddr(host)) throw new BadRequestException(`${label} resolves to a non-public address`); return; }
  let addrs: { address: string }[];
  try { addrs = await lookup(host, { all: true }); } catch { throw new BadRequestException(`${label} host could not be resolved`); }
  if (!addrs.length || addrs.some((a) => isPrivateAddr(a.address))) throw new BadRequestException(`${label} resolves to a non-public address`);
}
