import { BadRequestException, Injectable, UnauthorizedException } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { JwtService } from "@nestjs/jwt";
import { randomBytes, createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { jwtVerify, createRemoteJWKSet } from "jose";
import { Org, User } from "../models";
import { encryptSecret, decryptSecret, generateId } from "../common/crypto";

const b64url = (buf: Buffer) => buf.toString("base64url");
const sha256 = (s: string) => createHash("sha256").update(s).digest();

// SSRF guard for admin-supplied / discovery-derived endpoints. The issuer (and therefore the
// server-fetched token & JWKS endpoints) is set by a tenant admin — without this, it could point at
// cloud metadata (169.254.169.254), loopback, or internal services, and the token exchange would
// ship the client secret there. Reject non-public targets.
function isPrivateAddr(ip: string): boolean {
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
// rebind narrows to a small window rather than being decided once at config time.
async function assertPublicHttps(u: string): Promise<void> {
  let url: URL;
  try { url = new URL(u); } catch { throw new BadRequestException("SSO endpoint is not a valid URL"); }
  if (url.protocol !== "https:") throw new BadRequestException("SSO endpoints must use https");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal"))
    throw new BadRequestException("SSO endpoint host is not allowed");
  if (isIP(host)) { if (isPrivateAddr(host)) throw new BadRequestException("SSO endpoint resolves to a non-public address"); return; }
  let addrs: { address: string }[];
  try { addrs = await lookup(host, { all: true }); } catch { throw new BadRequestException("SSO endpoint host could not be resolved"); }
  if (!addrs.length || addrs.some((a) => isPrivateAddr(a.address))) throw new BadRequestException("SSO endpoint resolves to a non-public address");
}

// OIDC SSO (authorization-code + PKCE). Per-org IdP config; login provisions a MEMBER account
// just-in-time, gated by a verified email in an admin-allowlisted domain. Security controls:
// state (CSRF) + nonce (replay) + PKCE (code interception), ID-token verified against the IdP JWKS
// with issuer/audience/exp/nonce checks, exact redirect_uri, and JIT strictly scoped to one org.
@Injectable()
export class SsoService {
  private disco = new Map<string, { doc: any; exp: number }>();
  private jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

  constructor(
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(User) private readonly users: typeof User,
    private readonly jwt: JwtService,
  ) {}

  // ---------- admin config (secret never returned; masked as hasSecret) ----------
  async getConfig(orgId: string) {
    const org = await this.orgs.findByPk(orgId);
    const c = (org?.ssoConfig as any) || {};
    return {
      enabled: !!c.enabled, issuer: c.issuer || "", clientId: c.clientId || "",
      hasSecret: !!c.clientSecretEnc, allowedDomains: Array.isArray(c.allowedDomains) ? c.allowedDomains : [],
      buttonLabel: c.buttonLabel || "",
    };
  }

  async setConfig(orgId: string, body: any) {
    const org = await this.orgs.findByPk(orgId);
    const cur = (org?.ssoConfig as any) || {};
    const issuer = String(body?.issuer || "").trim().replace(/\/+$/, "");
    if (issuer && !/^https:\/\/[^/]+/i.test(issuer)) throw new BadRequestException("issuer must be an https:// URL");
    const clientId = String(body?.clientId || "").trim();
    const allowedDomains = Array.isArray(body?.allowedDomains)
      ? [...new Set(body.allowedDomains.map((d: any) => String(d || "").trim().toLowerCase().replace(/^@/, "")).filter(Boolean))].slice(0, 50)
      : (Array.isArray(cur.allowedDomains) ? cur.allowedDomains : []);
    let clientSecretEnc = cur.clientSecretEnc; // keep existing unless a fresh (non-masked) secret is supplied
    const sk = body?.clientSecret;
    if (typeof sk === "string" && sk.trim() && !/^[•*]+$/.test(sk.trim())) clientSecretEnc = encryptSecret(sk.trim());
    const enabled = !!body?.enabled;
    if (enabled && (!issuer || !clientId || !clientSecretEnc)) throw new BadRequestException("enabling SSO requires issuer, clientId, and a client secret");
    // The domain allowlist is the JIT gate — without it, anyone with an account at the IdP could
    // provision into this org. Require it to enable.
    if (enabled && !allowedDomains.length) throw new BadRequestException("enabling SSO requires at least one allowed email domain");
    const next = { enabled, issuer, clientId, clientSecretEnc, allowedDomains, buttonLabel: String(body?.buttonLabel || "").trim().slice(0, 40) };
    await this.orgs.update({ ssoConfig: next }, { where: { id: orgId } });
    return this.getConfig(orgId);
  }

  // ---------- OIDC discovery + JWKS (cached) ----------
  private async discover(issuer: string) {
    const key = issuer.replace(/\/+$/, "");
    const hit = this.disco.get(key);
    if (hit && hit.exp > Date.now()) return hit.doc;
    const discoveryUrl = key + "/.well-known/openid-configuration";
    await assertPublicHttps(discoveryUrl);
    // redirect:"manual" → a 3xx becomes a non-ok response we reject, rather than being followed to an
    // arbitrary (possibly internal) location.
    const r = await fetch(discoveryUrl, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new BadRequestException(`OIDC discovery failed (${r.status})`);
    const doc: any = await r.json();
    if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri || !doc.issuer) throw new BadRequestException("OIDC discovery document is missing required endpoints");
    // The discovered issuer MUST equal the configured issuer (OIDC spec §4.3) — binds discovery to the
    // admin's configured issuer so a doc can't relocate token/JWKS trust elsewhere.
    if (String(doc.issuer).replace(/\/+$/, "") !== key) throw new BadRequestException("OIDC issuer mismatch in discovery document");
    // Server-fetched endpoints must also be public https (token_endpoint carries the client secret).
    await assertPublicHttps(doc.token_endpoint);
    await assertPublicHttps(doc.jwks_uri);
    this.disco.set(key, { doc, exp: Date.now() + 3600_000 });
    return doc;
  }
  private jwksFor(jwksUri: string) {
    let s = this.jwks.get(jwksUri);
    if (!s) { s = createRemoteJWKSet(new URL(jwksUri)); this.jwks.set(jwksUri, s); }
    return s;
  }
  private orgBySlug(slug: string) { return this.orgs.findOne({ where: { slug: String(slug || "").trim() } }); }

  // Build the IdP authorization URL + a short-lived signed cookie carrying nonce + PKCE verifier.
  async start(orgSlug: string, redirectUri: string): Promise<{ location: string; stateCookie: string }> {
    const org = await this.orgBySlug(orgSlug);
    const c = (org?.ssoConfig as any) || {};
    if (!org || !c.enabled) throw new BadRequestException("SSO is not enabled for this organization");
    const doc = await this.discover(c.issuer);
    const state = b64url(randomBytes(24));
    const nonce = b64url(randomBytes(24));
    const codeVerifier = b64url(randomBytes(48));
    const codeChallenge = b64url(sha256(codeVerifier));
    // Signed (SESSION_SECRET) + short-lived; delivered as an httpOnly cookie → bound to this browser.
    const stateCookie = this.jwt.sign({ k: "sso", o: org.slug, n: nonce, v: codeVerifier, s: state }, { expiresIn: "10m" });
    const p = new URLSearchParams({
      client_id: c.clientId, response_type: "code", scope: "openid email profile",
      redirect_uri: redirectUri, state, nonce, code_challenge: codeChallenge, code_challenge_method: "S256",
    });
    return { location: `${doc.authorization_endpoint}?${p.toString()}`, stateCookie };
  }

  // Handle the IdP redirect back: verify the state cookie, exchange the code (PKCE), verify the
  // id_token, enforce the domain allowlist, JIT-provision within THIS org, and issue a session JWT.
  async callback(code: string, stateParam: string, cookieJwt: string, redirectUri: string): Promise<{ token: string }> {
    if (!code || !stateParam || !cookieJwt) throw new UnauthorizedException("missing SSO code/state");
    let st: any;
    try { st = this.jwt.verify(cookieJwt); } catch { throw new UnauthorizedException("invalid or expired SSO session"); }
    if (st.k !== "sso" || st.s !== stateParam) throw new UnauthorizedException("SSO state mismatch");
    const org = await this.orgBySlug(st.o);
    const c = (org?.ssoConfig as any) || {};
    if (!org || !c.enabled) throw new UnauthorizedException("SSO is not enabled");
    const doc = await this.discover(c.issuer);

    // Exchange the authorization code (client secret + PKCE verifier) for tokens. Re-check the
    // endpoint right before sending the secret (narrows the DNS-rebind window since discovery cached).
    await assertPublicHttps(doc.token_endpoint);
    const secret = c.clientSecretEnc ? decryptSecret(c.clientSecretEnc) : "";
    const tr = await fetch(doc.token_endpoint, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code", code, redirect_uri: redirectUri,
        client_id: c.clientId, client_secret: secret, code_verifier: st.v,
      }).toString(),
    });
    if (!tr.ok) throw new UnauthorizedException(`SSO token exchange failed (${tr.status})`);
    const tok: any = await tr.json();
    if (!tok.id_token) throw new UnauthorizedException("no id_token from the identity provider");

    // Verify the ID token: signature via the IdP JWKS + issuer + audience + exp; then our nonce.
    let claims: any;
    try {
      const { payload } = await jwtVerify(tok.id_token, this.jwksFor(doc.jwks_uri), { issuer: doc.issuer, audience: c.clientId });
      claims = payload;
    } catch { throw new UnauthorizedException("id_token verification failed"); }
    if (claims.nonce !== st.n) throw new UnauthorizedException("SSO nonce mismatch");

    const sub = String(claims.sub || "").trim();
    if (!sub) throw new UnauthorizedException("the identity provider did not return a subject");
    const email = String(claims.email || "").trim().toLowerCase();
    if (!email.includes("@")) throw new UnauthorizedException("the identity provider did not return an email");
    // email_verified must be an EXPLICIT true. Absent/undefined is not trusted: some IdPs (e.g.
    // Azure AD) omit the claim while allowing mutable/self-asserted emails — accepting absence would
    // let an attacker claim a colleague's address (and, via the link below, inherit their account).
    const ev = claims.email_verified;
    if (ev !== true && ev !== "true") throw new UnauthorizedException("email is not verified by the identity provider");
    const domain = email.split("@").pop() || "";
    const allowed = (c.allowedDomains || []).map((d: string) => String(d).toLowerCase());
    if (!allowed.includes(domain)) throw new UnauthorizedException(`email domain @${domain} is not allowed for this organization`);

    // JIT provision/link — STRICTLY scoped to this org (never links a user from another tenant), and
    // bound to the IdP subject: an account already bound to a different subject is refused (blocks an
    // email-reassignment takeover); an unbound match (e.g. a pre-existing password account) is bound
    // on this first SSO login.
    let user = await this.users.findOne({ where: { orgId: org.id, email } });
    if (user) {
      if (user.ssoSub && user.ssoSub !== sub) throw new UnauthorizedException("this account is linked to a different SSO identity");
      if (!user.ssoSub) await this.users.update({ ssoSub: sub }, { where: { id: user.id } });
    } else {
      const local = (email.split("@")[0] || "user").replace(/[^a-z0-9._-]/gi, "").slice(0, 38) || "user";
      let username = local, n = 1;
      while (await this.users.findOne({ where: { orgId: org.id, username } })) username = `${local}${++n}`.slice(0, 40);
      user = await this.users.create({ id: generateId(), username, email, role: "member", orgId: org.id, ssoSub: sub, createdAt: new Date() } as any);
    }
    return { token: this.jwt.sign({ sub: user.id, username: user.username, role: user.role, orgId: user.orgId }) };
  }
}
