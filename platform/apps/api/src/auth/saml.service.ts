import { BadRequestException, Injectable, UnauthorizedException } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { JwtService } from "@nestjs/jwt";
import { SAML, ValidateInResponseTo } from "@node-saml/node-saml";
import type { CacheItem, CacheProvider } from "@node-saml/node-saml";
import { X509Certificate } from "node:crypto";
import { Org, User } from "../models";
import { generateId } from "../common/crypto";

// SAML 2.0 Service Provider sign-in (SP-initiated, HTTP-Redirect AuthnRequest → HTTP-POST ACS).
// Per-org IdP config; login provisions a MEMBER account just-in-time, gated by an email in an
// admin-allowlisted domain — the exact security model as the OIDC path (see sso.service.ts), reusing
// the same session mint + JIT provisioning. XML-signature validation is delegated to the vetted
// @node-saml/node-saml (guards against signature-wrapping/XSW, canonicalization, audience, recipient,
// conditions/clock-skew, and InResponseTo replay) — NEVER hand-rolled.
//
// Why RelayState (not a cookie) carries the org: the IdP delivers the assertion via a CROSS-SITE POST
// to our ACS, on which a SameSite=Lax cookie is NOT sent. RelayState round-trips in the POST body, so
// we put a SIGNED (SESSION_SECRET) token there; tampering is detected, and even a swapped org fails
// because the assertion signature is validated against THAT org's configured IdP certificate.

// Process-wide InResponseTo cache (request-id issued at /login, consumed at /acs). Single-process, like
// the OIDC discovery cache; a multi-replica deployment would need a shared store (documented tradeoff).
class InResponseToCache implements CacheProvider {
  private m = new Map<string, { v: string; exp: number }>();
  private ttlMs: number;
  constructor(ttlMs = 15 * 60 * 1000) { this.ttlMs = ttlMs; }
  private sweep() { const now = Date.now(); for (const [k, e] of this.m) if (e.exp <= now) this.m.delete(k); }
  async getAsync(key: string): Promise<string | null> { this.sweep(); const e = this.m.get(key); return e && e.exp > Date.now() ? e.v : null; }
  async saveAsync(key: string, value: string): Promise<CacheItem | null> {
    this.sweep();
    if (this.m.has(key)) return null;
    this.m.set(key, { v: value, exp: Date.now() + this.ttlMs });
    return { createdAt: Date.now(), value };
  }
  async removeAsync(key: string): Promise<string | null> { const had = this.m.has(key); this.m.delete(key); return had ? key : null; }
}

export const NAMEID_EMAIL = "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress";
// Common attribute keys IdPs use to convey the email (short + the SAML/WS-Fed claim URIs).
const EMAIL_KEYS = [
  "email", "mail", "emailAddress", "emailaddress", "user.email",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  "urn:oid:0.9.2342.19200300.100.1.3", // RFC4524 mail
];

// Normalize a PEM/base64 cert to the bare base64 body node-saml expects (strips PEM headers/whitespace).
export function normalizeCert(input: any): string {
  const s = String(input || "").trim();
  if (!s) return "";
  return s.replace(/-----BEGIN CERTIFICATE-----/g, "").replace(/-----END CERTIFICATE-----/g, "").replace(/\s+/g, "");
}

// Pull the email from a validated SAML profile: the NameID (when emailAddress-formatted) or a known
// attribute key, falling back to an email-shaped NameID even if the format wasn't declared.
export function extractEmailFromProfile(profile: any): string {
  const fmt = String(profile?.nameIDFormat || "");
  const nid = String(profile?.nameID || "");
  if (fmt.includes("emailAddress") && nid.includes("@")) return nid.trim();
  const attrs = profile?.attributes || profile || {};
  for (const k of EMAIL_KEYS) {
    const v = attrs[k];
    const s = Array.isArray(v) ? v[0] : v;
    if (typeof s === "string" && s.includes("@")) return s.trim();
  }
  if (nid.includes("@")) return nid.trim();
  return "";
}

@Injectable()
export class SamlService {
  private cache = new InResponseToCache();

  constructor(
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(User) private readonly users: typeof User,
    private readonly jwt: JwtService,
  ) {}

  // The SP identity is stable + global (one SP for all tenants). entityID conventionally == the
  // metadata URL; taken from config, never the request Host (spoofable).
  private base() { return (process.env.SSO_REDIRECT_BASE || "http://127.0.0.1:8091").replace(/\/+$/, ""); }
  private acsUrl() { return this.base() + "/auth/saml/acs"; }
  spEntityId() { return (process.env.SAML_SP_ENTITY_ID || this.base() + "/auth/saml/metadata"); }

  private orgBySlug(slug: string) { return this.orgs.findOne({ where: { slug: String(slug || "").trim() } }); }

  // ---------- admin config (idpCert is the IdP's PUBLIC signing cert — not a secret) ----------
  async getConfig(orgId: string) {
    const org = await this.orgs.findByPk(orgId);
    const c = (org?.samlConfig as any) || {};
    return {
      enabled: !!c.enabled, idpEntityId: c.idpEntityId || "", idpSsoUrl: c.idpSsoUrl || "",
      hasCert: !!c.idpCert, allowedDomains: Array.isArray(c.allowedDomains) ? c.allowedDomains : [],
      buttonLabel: c.buttonLabel || "", nameIdFormat: c.nameIdFormat || NAMEID_EMAIL,
      wantAuthnResponseSigned: !!c.wantAuthnResponseSigned, allowEmailLinking: !!c.allowEmailLinking,
      // Handy for the admin to hand the IdP: SP entityID + ACS + metadata URL.
      spEntityId: this.spEntityId(), acsUrl: this.acsUrl(), metadataUrl: this.base() + "/auth/saml/metadata",
    };
  }

  async setConfig(orgId: string, body: any) {
    const org = await this.orgs.findByPk(orgId);
    const cur = (org?.samlConfig as any) || {};
    // Fall back to the stored value when a field is absent from the body, so a partial update (e.g.
    // {enabled:false} or editing only the domains) doesn't blank the IdP endpoint/entity config.
    const idpEntityId = (body?.idpEntityId !== undefined ? String(body.idpEntityId || "") : String(cur.idpEntityId || "")).trim();
    const idpSsoUrl = (body?.idpSsoUrl !== undefined ? String(body.idpSsoUrl || "") : String(cur.idpSsoUrl || "")).trim();
    if (idpSsoUrl && !/^https:\/\/[^/]+/i.test(idpSsoUrl)) throw new BadRequestException("IdP SSO URL must be an https:// URL");
    // Cert: keep existing unless a fresh (non-masked) one is supplied. Validate it is a real, parseable
    // X.509 certificate at config time (not just base64-shaped) so the enable gate can't accept a cert
    // that would fail at every login; reject a multi-cert PEM (normalizeCert would mangle it into one blob).
    let idpCert = cur.idpCert;
    const rawCert = body?.idpCert;
    if (typeof rawCert === "string" && rawCert.trim() && !/^[•*]+$/.test(rawCert.trim())) {
      if ((rawCert.match(/BEGIN CERTIFICATE/g) || []).length > 1) throw new BadRequestException("provide a single IdP signing certificate (a certificate chain is not supported)");
      const norm = normalizeCert(rawCert);
      if (!/^[A-Za-z0-9+/=\r\n]+$/.test(norm) || norm.length < 64) throw new BadRequestException("IdP certificate is not valid base64/PEM");
      try { new X509Certificate(`-----BEGIN CERTIFICATE-----\n${norm}\n-----END CERTIFICATE-----`); }
      catch { throw new BadRequestException("IdP certificate is not a valid X.509 certificate"); }
      idpCert = norm;
    }
    const allowedDomains = Array.isArray(body?.allowedDomains)
      ? [...new Set(body.allowedDomains.map((d: any) => String(d || "").trim().toLowerCase().replace(/^@/, "")).filter(Boolean))].slice(0, 50)
      : (Array.isArray(cur.allowedDomains) ? cur.allowedDomains : []);
    const nameIdFormat = String(body?.nameIdFormat || cur.nameIdFormat || NAMEID_EMAIL).trim().slice(0, 120);
    const wantAuthnResponseSigned = body?.wantAuthnResponseSigned !== undefined ? !!body.wantAuthnResponseSigned : !!cur.wantAuthnResponseSigned;
    // Opt-in: link a SAML login to a PRE-EXISTING unbound account by email. Off by default because SAML
    // has no email_verified equivalent — auto-linking a mutable/self-asserted email would allow account
    // takeover (see acs()). Admins enable it only when their IdP is authoritative for the email attribute.
    const allowEmailLinking = body?.allowEmailLinking !== undefined ? !!body.allowEmailLinking : !!cur.allowEmailLinking;
    // Preserve on partial update too (a PUT that omits `enabled` must not silently disable SAML).
    const enabled = body?.enabled !== undefined ? !!body.enabled : !!cur.enabled;
    if (enabled && (!idpEntityId || !idpSsoUrl || !idpCert)) throw new BadRequestException("enabling SAML requires the IdP entity ID, SSO URL, and signing certificate");
    // The domain allowlist is the JIT gate — without it, anyone in the IdP could provision into this org.
    if (enabled && !allowedDomains.length) throw new BadRequestException("enabling SAML requires at least one allowed email domain");
    const next = { enabled, idpEntityId, idpSsoUrl, idpCert, allowedDomains, buttonLabel: String(body?.buttonLabel || "").trim().slice(0, 40), nameIdFormat, wantAuthnResponseSigned, allowEmailLinking };
    await this.orgs.update({ samlConfig: next }, { where: { id: orgId } });
    return this.getConfig(orgId);
  }

  // Build a per-org node-saml instance. wantAssertionsSigned is ALWAYS on (the security floor: the
  // assertion carrying identity must be signed); response signing is optionally required on top.
  private samlFor(c: any): SAML {
    return new SAML({
      callbackUrl: this.acsUrl(),
      entryPoint: c.idpSsoUrl,
      issuer: this.spEntityId(),
      idpCert: c.idpCert,
      idpIssuer: c.idpEntityId,          // validate the assertion Issuer matches the configured IdP
      audience: this.spEntityId(),        // validate AudienceRestriction targets this SP
      wantAssertionsSigned: true,
      wantAuthnResponseSigned: !!c.wantAuthnResponseSigned,
      acceptedClockSkewMs: 5000,
      validateInResponseTo: ValidateInResponseTo.always, // SP-initiated only; replay/CSRF defense via the cache
      cacheProvider: this.cache,
      identifierFormat: c.nameIdFormat || NAMEID_EMAIL,
      disableRequestedAuthnContext: true,
    });
  }

  // SP-initiated start: return the IdP redirect URL. RelayState is a signed, short-lived token carrying
  // the org slug (round-trips through the IdP; verified on the ACS).
  async login(slug: string): Promise<{ location: string }> {
    const org = await this.orgBySlug(slug);
    const c = (org?.samlConfig as any) || {};
    if (!org || !c.enabled) throw new BadRequestException("SAML is not enabled for this organization");
    const relayState = this.jwt.sign({ k: "saml", o: org.slug }, { expiresIn: "10m" });
    const location = await this.samlFor(c).getAuthorizeUrlAsync(relayState, undefined as any, {} as any);
    return { location };
  }

  // ACS: validate the signed assertion, enforce the domain allowlist, JIT-provision within THIS org,
  // and issue a session JWT. Org is resolved from the signed RelayState (see class note).
  async acs(samlResponse: string, relayState: string): Promise<{ token: string }> {
    if (!samlResponse) throw new UnauthorizedException("missing SAMLResponse");
    let st: any;
    try { st = this.jwt.verify(String(relayState || "")); } catch { throw new UnauthorizedException("invalid or expired SAML relay state"); }
    if (st.k !== "saml" || !st.o) throw new UnauthorizedException("SAML relay state mismatch");
    const org = await this.orgBySlug(st.o);
    const c = (org?.samlConfig as any) || {};
    if (!org || !c.enabled) throw new UnauthorizedException("SAML is not enabled");

    let profile: any;
    try {
      // Bound the validation so a flood of large/complex responses can't hold a request open indefinitely
      // (rate limiting on the public route is the primary DoS control; this is a backstop).
      let timer: any;
      const res: any = await Promise.race([
        this.samlFor(c).validatePostResponseAsync({ SAMLResponse: samlResponse, RelayState: relayState }),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("SAML validation timed out")), 8000); }),
      ]).finally(() => clearTimeout(timer));
      profile = res?.profile;
    } catch (e: any) {
      // Log the library's detailed reason server-side; return an OPAQUE message so node-saml's internal
      // signature/cert/canonicalization diagnostics aren't reflected into the redirect query string.
      console.warn(`[saml] assertion validation failed for org ${st.o}: ${String(e?.message || e).slice(0, 300)}`);
      throw new UnauthorizedException("the SAML assertion could not be validated");
    }
    if (!profile) throw new UnauthorizedException("the identity provider returned no assertion profile");

    // node-saml does NOT compare the assertion Issuer to idpIssuer on the login path (only for logout),
    // so enforce it here: the assertion MUST be issued by THIS org's configured IdP entityID. Together
    // with the per-org signing cert this is the tenant-isolation boundary (holds even if two orgs share
    // a signing cert — the entityID still differs).
    const issuer = String(profile.issuer || "").trim();
    if (c.idpEntityId && issuer !== String(c.idpEntityId).trim()) throw new UnauthorizedException("the assertion issuer does not match the configured IdP");

    // Replay defense that does NOT rely on node-saml's inconsistent InResponseTo consumption (it only
    // removes the cached request-id when the signed SubjectConfirmationData carries InResponseTo). Consume
    // the top-level InResponseTo ourselves so a replay fails node-saml's own presence check next time.
    const irt = (Buffer.from(samlResponse, "base64").toString("utf8").match(/<(?:[A-Za-z0-9]+:)?Response\b[^>]*\bInResponseTo="([^"]+)"/) || [])[1];
    if (irt) await this.cache.removeAsync(irt).catch(() => {});

    // NameID is the stable subject we bind the account to.
    const nameId = String(profile.nameID || "").trim();
    if (!nameId) throw new UnauthorizedException("the assertion has no NameID");
    const email = extractEmailFromProfile(profile).toLowerCase();
    if (!email.includes("@")) throw new UnauthorizedException("the assertion did not include an email address");
    const domain = email.split("@").pop() || "";
    const allowed = (c.allowedDomains || []).map((d: string) => String(d).toLowerCase());
    if (!allowed.includes(domain)) throw new UnauthorizedException(`email domain @${domain} is not allowed for this organization`);

    // JIT provision/link — STRICTLY scoped to this org; bound to the IdP subject (NameID).
    const samlSub = `saml:${nameId}`;
    let user = await this.users.findOne({ where: { orgId: org.id, email } });
    if (user) {
      if (user.ssoSub === samlSub) {
        // already bound to this exact SAML subject — normal returning login
      } else if (user.ssoSub) {
        throw new UnauthorizedException("this account is linked to a different SSO identity"); // takeover guard
      } else {
        // A PRE-EXISTING unbound account (password/invite/other). SAML has no email_verified equivalent
        // (unlike OIDC), so the asserted email may be self-asserted/mutable — silently binding it would
        // let a user who can edit their IdP email take over a colleague's (possibly admin) account. Only
        // link when an admin has vouched the IdP is authoritative for email (allowEmailLinking).
        if (!c.allowEmailLinking) throw new UnauthorizedException("an account with this email already exists and is not linked to SAML — an administrator must enable email-based account linking");
        await this.users.update({ ssoSub: samlSub }, { where: { id: user.id } });
      }
    } else {
      const local = (email.split("@")[0] || "user").replace(/[^a-z0-9._-]/gi, "").slice(0, 38) || "user";
      let username = local, n = 1;
      while (await this.users.findOne({ where: { orgId: org.id, username } })) username = `${local}${++n}`.slice(0, 40);
      user = await this.users.create({ id: generateId(), username, email, role: "member", orgId: org.id, ssoSub: samlSub, createdAt: new Date() } as any);
    }
    return { token: this.jwt.sign({ sub: user.id, username: user.username, role: user.role, orgId: user.orgId }) };
  }

  // SP metadata for the IdP admin to import. Public; no secrets (we neither sign requests nor decrypt).
  async metadata(): Promise<string> {
    // A minimal instance is enough to render entityID + ACS + NameIDFormat.
    const saml = new SAML({ callbackUrl: this.acsUrl(), issuer: this.spEntityId(), idpCert: "unused", entryPoint: "https://placeholder.invalid", wantAssertionsSigned: true, identifierFormat: NAMEID_EMAIL });
    return saml.generateServiceProviderMetadata(null, null);
  }
}
