// HTTP server: per-employee approval API + role-aware multi-tenant dashboard.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { BrokerConfig } from "./config.ts";
import type { ApprovalEngine } from "./engine.ts";
import type { ChannelManager } from "./channels/manager.ts";
import type { ApprovalRequest, Risk } from "./types.ts";
import { log } from "./logger.ts";
import { signSession, verifySession } from "./auth.ts";
import * as Users from "./db/users.ts";
import * as Orgs from "./db/orgs.ts";
import * as Policy from "./db/policy.ts";
import * as Approvals from "./db/approvals.ts";
import * as Channels from "./db/channels.ts";
import * as SlackApi from "./channels/slack-api.ts";
import * as Pages from "./web/pages.ts";

const COOKIE = "aia_session";
const HOOKS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "hooks");
const DOWNLOADABLE = ["claude-approval-hook.mjs", "claude-notify-hook.mjs"];

interface Sess {
  uid: string;
  username: string;
  role: string;
  org_id: string | null;
}

// ---- low-level helpers ----
function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", (c) => {
      d += c;
      if (d.length > 2_000_000) req.destroy();
    });
    req.on("end", () => resolve(d));
    req.on("error", reject);
  });
}
function parseForm(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(body)) out[k] = v;
  return out;
}
function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function sendJson(res: ServerResponse, code: number, obj: unknown): void {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}
function sendHtml(res: ServerResponse, code: number, html: string): void {
  res.writeHead(code, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}
function redirect(res: ServerResponse, location: string): void {
  res.writeHead(303, { location });
  res.end();
}
function tokenFrom(req: IncomingMessage): string {
  const h = req.headers["authorization"];
  if (typeof h === "string" && h.startsWith("Bearer ")) return h.slice(7);
  const x = req.headers["x-broker-token"];
  return typeof x === "string" ? x : "";
}

// ---- session ----
function setSession(res: ServerResponse, cfg: BrokerConfig, user: Users.User): void {
  const val = signSession({ uid: user.id, username: user.username, role: user.role, org_id: user.org_id }, cfg.sessionSecret);
  const secure = cfg.publicUrl.startsWith("https") ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${COOKIE}=${val}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 3600}${secure}`);
}
function clearSession(res: ServerResponse): void {
  res.setHeader("Set-Cookie", `${COOKIE}=; HttpOnly; Path=/; Max-Age=0`);
}
function sessionUser(req: IncomingMessage, secret: string): Sess | null {
  const c = parseCookies(req)[COOKIE];
  const s = c ? verifySession(c, secret) : null;
  if (!s || !s.uid) return null;
  return { uid: String(s.uid), username: String(s.username || ""), role: String(s.role || "member"), org_id: s.org_id ? String(s.org_id) : null };
}

// ---- role/org resolution ----
function resolveOrgId(sess: Sess, requested: string | null): string | null {
  return sess.role === "super_admin" ? requested || sess.org_id : sess.org_id;
}
function buildNav(sess: Sess, orgParamId: string | null): Pages.Nav[] {
  const items: Pages.Nav[] = [{ key: "me", label: "My Agent", href: "/" }];
  if (sess.role === "super_admin") {
    items.push({ key: "tenants", label: "Tenants", href: "/tenants" });
    if (orgParamId) {
      const q = `?org=${orgParamId}`;
      items.push({ key: "team", label: "Team", href: "/team" + q }, { key: "policy", label: "Policy", href: "/policy" + q }, { key: "channels", label: "Integrations", href: "/channels" + q }, { key: "audit", label: "Audit", href: "/audit" + q });
    }
  } else if (sess.role === "tenant_admin") {
    items.push({ key: "team", label: "Team", href: "/team" }, { key: "policy", label: "Policy", href: "/policy" }, { key: "channels", label: "Integrations", href: "/channels" }, { key: "audit", label: "Audit", href: "/audit" });
  }
  return items;
}
function ctxFor(sess: Sess, active: string, orgName: string | null, navOrgId: string | null): Pages.Ctx {
  return { username: sess.username, role: sess.role, orgName, nav: buildNav(sess, navOrgId), active };
}
function orgHidden(sess: Sess, orgId: string): string {
  return sess.role === "super_admin" ? `<input type="hidden" name="org" value="${orgId}">` : "";
}
function backToOrg(res: ServerResponse, sess: Sess, base: string, orgId: string | null): void {
  redirect(res, base + (sess.role === "super_admin" && orgId ? `?org=${orgId}` : ""));
}

// ---- API handlers (per-employee token) ----
async function handleApproval(req: IncomingMessage, res: ServerResponse, cfg: BrokerConfig, engine: ApprovalEngine): Promise<void> {
  const user = await Users.findByToken(tokenFrom(req));
  if (!user) return sendJson(res, 401, { error: "invalid or missing agent token" });
  if (!user.slack_user_id) return sendJson(res, 400, { error: "no Slack target set — set your Slack member id in the dashboard" });

  const data = JSON.parse((await readBody(req)) || "{}");
  const timeoutMs = clamp(Number(data.timeout_ms) || cfg.defaultTimeoutMs, cfg.minTimeoutMs, cfg.maxTimeoutMs);
  const onTimeout = user.org_id ? await Policy.getOnTimeout(user.org_id) : "deny";
  const risk: Risk = ["low", "medium", "high"].includes(data.risk) ? data.risk : "medium";

  const request: ApprovalRequest = {
    id: typeof data.id === "string" && data.id ? data.id : randomUUID().slice(0, 8),
    source: String(data.source || "unknown"),
    sessionId: data.session_id ? String(data.session_id) : undefined,
    cwd: data.cwd ? String(data.cwd) : undefined,
    orgId: user.org_id,
    targetSlackUserId: user.slack_user_id,
    toolName: String(data.tool_name || "unknown"),
    summary: String(data.summary || data.tool_name || "Tool call"),
    subject: data.subject ? String(data.subject) : undefined,
    details: data.details,
    risk,
    createdAt: new Date().toISOString(),
    timeoutMs,
    onTimeout,
  };

  await Approvals.recordRequest(request, user.id, user.org_id);
  log.info(`request ${request.id}  ${user.org_name ?? "?"}/${user.username}/${request.toolName}  risk=${request.risk}`);
  const outcome = await engine.request(request);
  await Approvals.recordResolution(request.id, outcome);
  log.info(`resolve ${request.id}  -> ${outcome.decision}  by ${outcome.by}`);

  sendJson(res, 200, { id: request.id, decision: outcome.decision, reason: outcome.reason, decided_by: outcome.by, decided_at: outcome.at });
}

async function handleEvaluate(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const user = await Users.findByToken(tokenFrom(req));
  if (!user) return sendJson(res, 401, { error: "invalid or missing agent token" });
  const data = JSON.parse((await readBody(req)) || "{}");
  const verdict = user.org_id
    ? await Policy.evaluate(user.org_id, String(data.tool_name || "unknown"), String(data.subject || ""), String(data.risk || "medium"))
    : { effect: "ask" as const };
  sendJson(res, 200, { effect: verdict.effect });
}

async function handleNotify(req: IncomingMessage, res: ServerResponse, engine: ApprovalEngine): Promise<void> {
  const user = await Users.findByToken(tokenFrom(req));
  if (!user) return sendJson(res, 401, { error: "invalid or missing agent token" });
  if (!user.slack_user_id) return sendJson(res, 200, { ok: false, reason: "no Slack target" });
  const data = JSON.parse((await readBody(req)) || "{}");
  const msg = String(data.message || "Claude is waiting for your input.");
  engine.notify(user.org_id, user.slack_user_id, `<@${user.slack_user_id}> 🔔 *Claude needs you*\n${msg}`);
  sendJson(res, 200, { ok: true });
}

export function startServer(cfg: BrokerConfig, engine: ApprovalEngine, manager: ChannelManager) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const path = url.pathname;
      const method = req.method || "GET";

      if (method === "GET" && path === "/healthz") return sendJson(res, 200, { ok: true });
      if (method === "GET" && path.startsWith("/download/")) {
        const file = path.slice("/download/".length);
        if (!DOWNLOADABLE.includes(file)) return sendJson(res, 404, { error: "not found" });
        try {
          res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
          res.end(readFileSync(join(HOOKS_DIR, file), "utf8"));
        } catch {
          sendJson(res, 404, { error: "file unavailable" });
        }
        return;
      }
      if (method === "POST" && path === "/v1/approvals") return await handleApproval(req, res, cfg, engine);
      if (method === "POST" && path === "/v1/notify") return await handleNotify(req, res, engine);
      if (method === "POST" && path === "/v1/policy/evaluate") return await handleEvaluate(req, res);

      // ---- Slack OAuth callback (public; secured by signed state) ----
      if (method === "GET" && path === "/slack/oauth/callback") {
        if (!cfg.slackOAuth) return sendHtml(res, 400, Pages.loginPage("Slack OAuth is not configured on this deployment."));
        const code = url.searchParams.get("code");
        const stateStr = url.searchParams.get("state");
        const decoded = stateStr ? verifySession(stateStr, cfg.sessionSecret) : null;
        const orgId = decoded && decoded.org_id ? String(decoded.org_id) : null;
        if (!code || !orgId) return sendHtml(res, 400, Pages.loginPage("Slack authorization failed (bad state)."));
        const form = new URLSearchParams({
          client_id: cfg.slackOAuth.clientId,
          client_secret: cfg.slackOAuth.clientSecret,
          code,
          redirect_uri: `${cfg.publicUrl.replace(/\/$/, "")}/slack/oauth/callback`,
        });
        const r = await fetch("https://slack.com/api/oauth.v2.access", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
        const data: any = await r.json();
        if (!data.ok || !data.access_token) {
          log.error(`slack oauth exchange failed: ${data.error}`);
          return sendHtml(res, 400, Pages.loginPage(`Slack install failed: ${data.error || "unknown"}`));
        }
        await Channels.upsertOAuth(orgId, data.access_token, data.team?.id || "", data.team?.name || "");
        await manager.reloadOrg(orgId);
        log.info(`slack oauth: installed for org ${orgId} (team ${data.team?.name || data.team?.id})`);
        return redirect(res, `/channels?org=${orgId}`);
      }

      // ---- auth ----
      if (method === "GET" && path === "/login") return sendHtml(res, 200, Pages.loginPage());
      if (method === "POST" && path === "/login") {
        const f = parseForm(await readBody(req));
        const u = await Users.authenticate(f.username || "", f.password || "");
        if (!u) return sendHtml(res, 401, Pages.loginPage("Invalid username or password."));
        setSession(res, cfg, u);
        return redirect(res, "/");
      }
      if (method === "POST" && path === "/logout") {
        clearSession(res);
        return redirect(res, "/login");
      }

      const sess = sessionUser(req, cfg.sessionSecret);
      if (!sess) return redirect(res, "/login");

      // ---- Slack OAuth: begin install (admin) ----
      if (method === "GET" && path === "/slack/install") {
        if (sess.role === "member" || !cfg.slackOAuth) return redirect(res, "/channels");
        const orgId = resolveOrgId(sess, url.searchParams.get("org"));
        if (!orgId) return redirect(res, "/");
        const state = signSession({ org_id: orgId }, cfg.sessionSecret);
        const redirectUri = `${cfg.publicUrl.replace(/\/$/, "")}/slack/oauth/callback`;
        const authUrl = `https://slack.com/oauth/v2/authorize?client_id=${encodeURIComponent(cfg.slackOAuth.clientId)}&scope=${encodeURIComponent(cfg.slackOAuth.scopes)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`;
        return redirect(res, authUrl);
      }

      // ---- My Agent (all roles) ----
      if (method === "GET" && path === "/") {
        const user = await Users.getUser(sess.uid);
        if (!user) {
          clearSession(res);
          return redirect(res, "/login");
        }
        const audit = await Approvals.recentForUser(user.id, 50);
        return sendHtml(res, 200, Pages.myAgentPage(ctxFor(sess, "me", user.org_name, null), user, audit, cfg.publicUrl));
      }
      if (method === "POST" && path === "/me/slack") {
        await Users.setSlackUserId(sess.uid, parseForm(await readBody(req)).slack_user_id || "");
        return redirect(res, "/");
      }
      if (method === "POST" && path === "/me/token") {
        const token = await Users.rotateToken(sess.uid);
        const user = await Users.getUser(sess.uid);
        if (!user) return redirect(res, "/login");
        const audit = await Approvals.recentForUser(user.id, 50);
        return sendHtml(res, 200, Pages.myAgentPage(ctxFor(sess, "me", user.org_name, null), user, audit, cfg.publicUrl, token));
      }
      if (method === "POST" && path === "/me/password") {
        const f = parseForm(await readBody(req));
        if (f.new_password) await Users.updateUser(sess.uid, { password: f.new_password });
        return redirect(res, "/");
      }

      // ---- Tenants (super admin only) ----
      if (path === "/tenants" || path.startsWith("/tenants/")) {
        if (sess.role !== "super_admin") return redirect(res, "/");
        if (method === "GET" && path === "/tenants") {
          return sendHtml(res, 200, Pages.tenantsPage(ctxFor(sess, "tenants", null, null), await Orgs.list()));
        }
        if (method === "POST" && path === "/tenants") {
          const f = parseForm(await readBody(req));
          if (f.name && f.admin_username && f.admin_password) {
            try {
              const org = await Orgs.create(f.name);
              await Users.createUser({ username: f.admin_username, password: f.admin_password, email: f.admin_email, role: "tenant_admin", orgId: org.id });
            } catch (e) {
              const m = e instanceof Error && /unique/i.test(e.message) ? "That admin username already exists." : "Could not create tenant.";
              return sendHtml(res, 400, Pages.tenantsPage(ctxFor(sess, "tenants", null, null), await Orgs.list()).replace("<h2>Create tenant</h2>", `<h2>Create tenant</h2><div class="note bad">${Pages.esc(m)}</div>`));
            }
          }
          return redirect(res, "/tenants");
        }
        if (method === "POST" && path === "/tenants/delete") {
          const f = parseForm(await readBody(req));
          if (f.id && f.id !== sess.org_id) await Orgs.deleteOrg(f.id);
          return redirect(res, "/tenants");
        }
      }

      // Team
      if (path === "/team" || path.startsWith("/team/")) {
        if (sess.role === "member") return redirect(res, "/");
        if (method === "GET" && path === "/team") {
          const orgId = resolveOrgId(sess, url.searchParams.get("org"));
          const org = orgId ? await Orgs.get(orgId) : null;
          if (!org) return sendHtml(res, 404, Pages.messagePage(ctxFor(sess, "team", null, null), "Org not found", "That organization doesn't exist."));
          const members = (await Users.listByOrg(org.id)).filter((u) => u.role !== "super_admin");
          const audit = await Approvals.recentForOrg(org.id, 100);
          return sendHtml(res, 200, Pages.teamPage(ctxFor(sess, "team", org.name, sess.role === "super_admin" ? org.id : null), org, members, audit, orgHidden(sess, org.id)));
        }
        if (method === "POST" && (path === "/team/users" || path === "/team/users/delete" || path === "/team/users/role")) {
          const f = parseForm(await readBody(req));
          const orgId = resolveOrgId(sess, f.org);
          if (!orgId) return redirect(res, "/");
          if (path === "/team/users" && f.username && f.password) {
            const role = f.role === "tenant_admin" ? "tenant_admin" : "member";
            try {
              await Users.createUser({ username: f.username, password: f.password, email: f.email, role, orgId });
            } catch { /* ignore dup */ }
          } else if (path === "/team/users/delete" && f.id && f.id !== sess.uid) {
            await Users.deleteUser(f.id);
          } else if (path === "/team/users/role" && f.id && f.id !== sess.uid) {
            await Users.updateUser(f.id, { role: f.role === "tenant_admin" ? "tenant_admin" : "member" });
          }
          return backToOrg(res, sess, "/team", orgId);
        }
        if (method === "GET" && path === "/team/onboard") {
          const orgId = resolveOrgId(sess, url.searchParams.get("org"));
          const org = orgId ? await Orgs.get(orgId) : null;
          if (!org) return redirect(res, "/");
          const ctx = ctxFor(sess, "team", org.name, sess.role === "super_admin" ? org.id : null);
          const slack = await Channels.getSlack(org.id);
          const botToken = slack?.config?.bot_token;
          if (!botToken) return sendHtml(res, 200, Pages.messagePage(ctx, "Connect Slack first", "Add this org's Slack on the Integrations page, then import teammates."));
          let members: SlackApi.SlackMember[] = [];
          try {
            members = await SlackApi.fetchSlackUsers(botToken);
          } catch (e) {
            return sendHtml(res, 200, Pages.messagePage(ctx, "Slack error", `Could not list users: ${e instanceof Error ? e.message : e}`));
          }
          const existing = new Set((await Users.listByOrg(org.id)).map((u) => u.slack_user_id).filter(Boolean));
          const sug = (m: SlackApi.SlackMember) => (m.email ? m.email.split("@")[0] : m.name || m.id).toLowerCase().replace(/[^a-z0-9._-]/g, "");
          const rows = members.map((m) => ({ id: m.id, label: m.real_name || m.display_name || m.name || m.id, handle: m.name, suggested: sug(m), existing: existing.has(m.id) }));
          return sendHtml(res, 200, Pages.onboardPage(ctx, org, rows, orgHidden(sess, org.id)));
        }
        if (method === "POST" && path === "/team/onboard") {
          const params = new URLSearchParams(await readBody(req));
          const orgId = resolveOrgId(sess, params.get("org"));
          const org = orgId ? await Orgs.get(orgId) : null;
          if (!org) return redirect(res, "/");
          const botToken = (await Channels.getSlack(org.id))?.config?.bot_token;
          const takenUsernames = new Set((await Users.listAll()).map((u) => u.username));
          const takenSlack = new Set((await Users.listByOrg(org.id)).map((u) => u.slack_user_id).filter(Boolean));
          const results: { username: string; status: string; detail: string }[] = [];
          for (const slackId of params.getAll("pick")) {
            const username = (params.get(`user_${slackId}`) || "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "");
            if (!username) { results.push({ username: slackId, status: "error", detail: "no username" }); continue; }
            if (takenSlack.has(slackId)) { results.push({ username, status: "skipped", detail: "already onboarded" }); continue; }
            if (takenUsernames.has(username)) { results.push({ username, status: "skipped", detail: "username taken" }); continue; }
            const pw = "aia-" + randomUUID().slice(0, 8);
            try {
              const u = await Users.createUser({ username, password: pw, role: "member", orgId: org.id });
              await Users.setSlackUserId(u.id, slackId);
              takenUsernames.add(username);
              takenSlack.add(slackId);
              let detail = "DM sent";
              if (botToken) {
                try {
                  await SlackApi.dmUser(botToken, slackId, `:wave: You've been added to *AiActions*.\nSign in: ${cfg.publicUrl}\nUsername: \`${username}\`\nTemporary password: \`${pw}\`\nPlease change it after first login (My Agent → Change password).`);
                } catch (e) {
                  detail = `created, but DM failed: ${e instanceof Error ? e.message : e}`;
                }
              } else {
                detail = "created (Slack not connected — no DM)";
              }
              results.push({ username, status: "created", detail });
            } catch (e) {
              results.push({ username, status: "error", detail: e instanceof Error ? e.message : String(e) });
            }
          }
          return sendHtml(res, 200, Pages.onboardResultPage(ctxFor(sess, "team", org.name, sess.role === "super_admin" ? org.id : null), org, results));
        }
      }

      // Policy
      if (path === "/policy" || path.startsWith("/policy/")) {
        if (sess.role === "member") return redirect(res, "/");
        if (method === "GET" && path === "/policy") {
          const orgId = resolveOrgId(sess, url.searchParams.get("org"));
          const org = orgId ? await Orgs.get(orgId) : null;
          if (!org) return redirect(res, "/");
          return sendHtml(res, 200, Pages.policyPage(ctxFor(sess, "policy", org.name, sess.role === "super_admin" ? org.id : null), org, await Policy.listRules(org.id), await Policy.getDefaultEffect(org.id), await Policy.getOnTimeout(org.id), orgHidden(sess, org.id)));
        }
        if (method === "POST" && path.startsWith("/policy/")) {
          const f = parseForm(await readBody(req));
          const orgId = resolveOrgId(sess, f.org);
          if (!orgId) return redirect(res, "/");
          if (path === "/policy/rules") {
            const effect = (["allow", "deny", "ask"].includes(f.effect) ? f.effect : "ask") as Policy.Effect;
            await Policy.createRule(orgId, { description: f.description, tool_pattern: f.tool_pattern, subject_pattern: f.subject_pattern, max_risk: f.max_risk, effect });
          } else if (path === "/policy/rules/delete" && f.id) {
            await Policy.deleteRule(orgId, f.id);
          } else if (path === "/policy/rules/toggle" && f.id) {
            await Policy.toggleRule(orgId, f.id);
          } else if (path === "/policy/rules/move" && f.id && (f.dir === "up" || f.dir === "down")) {
            await Policy.moveRule(orgId, f.id, f.dir);
          } else if (path === "/policy/default") {
            await Policy.setDefaultEffect(orgId, (["allow", "deny", "ask"].includes(f.effect) ? f.effect : "ask") as Policy.Effect);
          } else if (path === "/policy/timeout") {
            await Policy.setOnTimeout(orgId, f.on_timeout === "allow" ? "allow" : f.on_timeout === "ask" ? "ask" : "deny");
          }
          return backToOrg(res, sess, "/policy", orgId);
        }
      }

      // Audit
      if (method === "GET" && path === "/audit") {
        if (sess.role === "member") return redirect(res, "/");
        const requested = url.searchParams.get("org");
        if (sess.role === "super_admin" && !requested) {
          return sendHtml(res, 200, Pages.auditPage(ctxFor(sess, "audit", null, null), "Audit — all tenants", await Approvals.recentAll(200), { user: true, org: true }));
        }
        const orgId = resolveOrgId(sess, requested);
        const org = orgId ? await Orgs.get(orgId) : null;
        if (!org) return redirect(res, "/");
        return sendHtml(res, 200, Pages.auditPage(ctxFor(sess, "audit", org.name, sess.role === "super_admin" ? org.id : null), `Audit — ${org.name}`, await Approvals.recentForOrg(org.id, 200), { user: true }));
      }

      // Integrations / channels (tenant_admin own org; super via ?org)
      if (path === "/channels" || path.startsWith("/channels/")) {
        if (sess.role === "member") return redirect(res, "/");
        if (method === "GET" && path === "/channels") {
          const orgId = resolveOrgId(sess, url.searchParams.get("org"));
          const org = orgId ? await Orgs.get(orgId) : null;
          if (!org) return redirect(res, "/");
          const slack = await Channels.getSlack(org.id);
          const live = slack ? manager.isChannelLive(slack) : false;
          const oauthHref = cfg.slackOAuth ? (sess.role === "super_admin" ? `/slack/install?org=${org.id}` : "/slack/install") : null;
          return sendHtml(res, 200, Pages.channelsPage(ctxFor(sess, "channels", org.name, sess.role === "super_admin" ? org.id : null), org, slack, live, orgHidden(sess, org.id), oauthHref));
        }
        if (method === "POST" && path.startsWith("/channels/")) {
          const f = parseForm(await readBody(req));
          const orgId = resolveOrgId(sess, f.org);
          if (!orgId) return redirect(res, "/");
          if (path === "/channels/slack" && f.bot_token && f.app_token) {
            await Channels.upsertSlack(orgId, f.bot_token.trim(), f.app_token.trim());
            await manager.reloadOrg(orgId);
          } else if (path === "/channels/slack/toggle" && f.id) {
            const ch = await Channels.get(f.id);
            if (ch && ch.org_id === orgId) {
              await Channels.setEnabled(ch.id, !ch.enabled);
              await manager.reloadOrg(orgId);
            }
          } else if (path === "/channels/slack/delete" && f.id) {
            const ch = await Channels.get(f.id);
            if (ch && ch.org_id === orgId) {
              await Channels.deleteChannel(ch.id);
              await manager.reloadOrg(orgId);
            }
          }
          return backToOrg(res, sess, "/channels", orgId);
        }
      }

      sendHtml(res, 404, Pages.messagePage(ctxFor(sess, "", null, null), "Not found", "That page doesn't exist."));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error(`server error: ${msg}`);
      sendJson(res, 500, { error: "internal", message: msg });
    }
  });

  server.listen(cfg.port, cfg.host, () => log.info(`broker listening on http://${cfg.host}:${cfg.port}  ·  dashboard ${cfg.publicUrl}`));
  return server;
}
