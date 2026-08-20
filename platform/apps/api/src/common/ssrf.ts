import { BadRequestException } from "@nestjs/common";
import { lookup as dnsLookupCb } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import http from "node:http";
import https from "node:https";

// SSRF guard for admin-supplied outbound endpoints (OIDC issuer/token/JWKS, client webhook URLs, …).
// Any of these is set by a tenant admin and fetched server-side — without this a URL could point at
// cloud metadata (169.254.169.254), loopback, or internal services. Reject non-public targets.

// Expand an IPv6 literal to its 8 hextets (numbers), or null if unparseable.
function expandV6(input: string): number[] | null {
  const s = input.replace(/^\[|\]$/g, "").split("%")[0];
  const parts = s.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 ? (parts[1] ? parts[1].split(":") : []) : null;
  let hextets: string[];
  if (tail === null) hextets = head;
  else {
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return null;
    hextets = [...head, ...Array(missing).fill("0"), ...tail];
  }
  if (hextets.length !== 8) return null;
  const nums = hextets.map((h) => parseInt(h || "0", 16));
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

// If an IPv6 address embeds an IPv4 (mapped ::ffff:0:0/96, compatible ::/96, NAT64 64:ff9b::/96) —
// in EITHER dotted or hex hextet form — return the embedded IPv4 so it can be range-checked. This
// closes the bypass where e.g. ::ffff:a9fe:a9fe (== 169.254.169.254) routes to an IPv4 target but
// would otherwise read as an unrecognized (public) v6 address.
function embeddedIpv4(addr6: string): string | null {
  const dotted = addr6.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return dotted[1];
  const h = expandV6(addr6);
  if (!h) return null;
  const low32 = () => `${h[6] >> 8}.${h[6] & 0xff}.${h[7] >> 8}.${h[7] & 0xff}`;
  const hi96Zero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  if (hi96Zero && h[5] === 0xffff) return low32();                       // IPv4-mapped ::ffff:0:0/96
  if (hi96Zero && h[5] === 0) return low32();                            // IPv4-compatible ::/96
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return low32(); // NAT64
  return null;
}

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
    const v4 = embeddedIpv4(addr);                                                          // mapped / compat / NAT64
    if (v4) return isPrivateAddr(v4);
    return false;
  }
  return true; // not a recognized IP literal → treat as unsafe
}

// Require https + a publicly-routable host (config-time validation, fast admin feedback).
export async function assertPublicHttps(u: string, label = "endpoint"): Promise<void> {
  let url: URL;
  try { url = new URL(u); } catch { throw new BadRequestException(`${label} is not a valid URL`); }
  if (url.protocol !== "https:") throw new BadRequestException(`${label} must use https`);
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal"))
    throw new BadRequestException(`${label} host is not allowed`);
  if (isIP(host)) { if (isPrivateAddr(host)) throw new BadRequestException(`${label} resolves to a non-public address`); return; }
  let addrs: { address: string }[];
  try { addrs = await dnsLookup(host, { all: true }); } catch { throw new BadRequestException(`${label} host could not be resolved`); }
  if (!addrs.length || addrs.some((a) => isPrivateAddr(a.address))) throw new BadRequestException(`${label} resolves to a non-public address`);
}

// Require a publicly-routable host (no protocol) — config-time validation for a bare host:port
// endpoint such as a syslog collector. Connect-time validation is still enforced by guardedLookup.
export async function assertPublicHost(host: string, label = "host"): Promise<void> {
  const h = String(host || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!h) throw new BadRequestException(`${label} is required`);
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) throw new BadRequestException(`${label} is not allowed`);
  if (isIP(h)) { if (isPrivateAddr(h)) throw new BadRequestException(`${label} resolves to a non-public address`); return; }
  let addrs: { address: string }[];
  try { addrs = await dnsLookup(h, { all: true }); } catch { throw new BadRequestException(`${label} could not be resolved`); }
  if (!addrs.length || addrs.some((a) => isPrivateAddr(a.address))) throw new BadRequestException(`${label} resolves to a non-public address`);
}

// A `lookup` that validates the address the socket will ACTUALLY connect to — closing the
// DNS-rebind TOCTOU (the resolved IP is the one checked, not a separate earlier resolution).
// Exported so the syslog (raw TCP/TLS) sender can reuse the exact same connect-time guard.
export function guardedLookup(allowPrivate: boolean) {
  return (hostname: string, options: any, cb: any) => {
    dnsLookupCb(hostname, options, (err: any, address: any, family?: any) => {
      if (err) return cb(err, address, family);
      const list: string[] = Array.isArray(address) ? address.map((a: any) => a.address) : [address];
      if (!allowPrivate && list.some((a) => isPrivateAddr(a)))
        return cb(new Error("resolves to a non-public address"), address, family);
      cb(null, address, family);
    });
  };
}

export type SafeResponse = { ok: boolean; status: number; text: () => string; json: () => any };

// SSRF-safe outbound request. Validates the connected IP at DNS resolution time (rebind-proof),
// never follows redirects, enforces https unless allowPrivate. Returns status + body text.
export function ssrfSafeFetch(
  u: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; allowPrivate?: boolean; label?: string } = {},
): Promise<SafeResponse> {
  const { method = "GET", headers = {}, body, timeoutMs = 5000, allowPrivate = false, label = "endpoint" } = opts;
  let url: URL;
  try { url = new URL(u); } catch { return Promise.reject(new BadRequestException(`${label} is not a valid URL`)); }
  if (allowPrivate) { if (url.protocol !== "http:" && url.protocol !== "https:") return Promise.reject(new BadRequestException(`${label} must be http(s)`)); }
  else if (url.protocol !== "https:") return Promise.reject(new BadRequestException(`${label} must use https`));
  // IP-LITERAL hosts never trigger the `lookup` callback, so validate them here; hostnames are
  // validated in guardedLookup at connect time (rebind-proof). Together this covers both cases.
  const hostLit = url.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivate && isIP(hostLit) && isPrivateAddr(hostLit)) return Promise.reject(new BadRequestException(`${label} resolves to a non-public address`));
  const mod = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(url, { method, headers, lookup: guardedLookup(allowPrivate) as any, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let total = 0, done = false;
      // Callers need the status + at most a small ack body. Cap accumulation so a huge or slow-drip
      // collector response can't drive the process toward OOM (delivery fans out per governance event).
      const MAX_BODY = 1024 * 1024; // 1 MiB
      const finish = () => {
        if (done) return; done = true;
        const status = res.statusCode || 0;
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ ok: status >= 200 && status < 300, status, text: () => text, json: () => JSON.parse(text) });
      };
      res.on("data", (c) => {
        if (done) return;
        const b = c as Buffer;
        total += b.length;
        if (total > MAX_BODY) { res.destroy(); return; } // stop buffering; 'close' settles with the status
        chunks.push(b);
      });
      res.on("end", finish);
      res.on("close", finish);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
