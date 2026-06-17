// Server-rendered dashboard UI (no framework). Professional sidebar layout.
import type { User } from "../db/users.ts";
import type { Org } from "../db/orgs.ts";
import type { Rule, Effect } from "../db/policy.ts";
import type { AuditRow } from "../db/approvals.ts";
import type { Channel } from "../db/channels.ts";

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface Nav {
  key: string;
  label: string;
  href: string;
}
export interface Ctx {
  username: string;
  role: string;
  orgName?: string | null;
  nav: Nav[];
  active: string;
}

const CSS = `
:root{
  --bg:#f1f5f9;--panel:#ffffff;--ink:#0f172a;--muted:#64748b;--line:#e2e8f0;
  --side:#0b1220;--side-ink:#cbd5e1;--side-active:#1e293b;
  --accent:#4f46e5;--accent-ink:#ffffff;--ok:#16a34a;--bad:#dc2626;--warn:#d97706;
}
*{box-sizing:border-box}
body{margin:0;font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--ink)}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.app{display:flex;min-height:100vh}
.side{width:230px;background:var(--side);color:var(--side-ink);display:flex;flex-direction:column;position:fixed;inset:0 auto 0 0}
.side .brand{font-weight:700;font-size:16px;color:#fff;padding:18px 20px;letter-spacing:.2px;border-bottom:1px solid #1e293b}
.side nav{flex:1;padding:12px 10px;display:flex;flex-direction:column;gap:2px}
.side nav a{color:var(--side-ink);padding:9px 12px;border-radius:8px;font-weight:500}
.side nav a:hover{background:var(--side-active);text-decoration:none;color:#fff}
.side nav a.active{background:var(--accent);color:#fff}
.side .foot{border-top:1px solid #1e293b;padding:14px 16px;font-size:12px;color:var(--muted)}
.side .foot .u{color:#e2e8f0;font-weight:600}
.main{margin-left:230px;flex:1;display:flex;flex-direction:column;min-width:0}
.topbar{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;padding:24px 32px 8px}
.topbar h1{font-size:22px;margin:0}
.topbar .sub{color:var(--muted);margin-top:2px}
.content{padding:14px 32px 40px;max-width:1000px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:20px 22px;margin:0 0 18px;box-shadow:0 1px 2px rgba(15,23,42,.04)}
.card h2{font-size:13px;margin:0 0 14px;color:var(--muted);text-transform:uppercase;letter-spacing:.7px}
label{display:block;font-size:12px;color:var(--muted);margin:10px 0 4px;font-weight:500}
input[type=text],input[type=password],input[type=email],select{width:100%;padding:9px 11px;background:#fff;border:1px solid var(--line);border-radius:9px;color:var(--ink);font:inherit}
input:focus,select:focus{outline:2px solid var(--accent);outline-offset:-1px;border-color:var(--accent)}
button,.btn{cursor:pointer;border:0;border-radius:9px;padding:9px 16px;background:var(--accent);color:var(--accent-ink);font-weight:600;font:inherit}
button:hover{filter:brightness(1.05)}
button.secondary{background:#eef2ff;color:var(--accent)}button.ghost{background:#f1f5f9;color:var(--ink)}
button.link{background:none;color:var(--accent);padding:0;font-weight:600}button.link.danger{color:var(--bad)}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.5px}
tr:last-child td{border-bottom:0}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
pre{background:#0b1220;color:#e2e8f0;border-radius:10px;padding:14px;overflow:auto;white-space:pre-wrap;word-break:break-all;font-size:12.5px}
.pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:600}
.pill.allow{background:#dcfce7;color:#15803d}.pill.deny{background:#fee2e2;color:#b91c1c}.pill.pending{background:#fef3c7;color:#b45309}
.pill.super{background:#ede9fe;color:#6d28d9}.pill.admin{background:#dbeafe;color:#1d4ed8}.pill.member{background:#f1f5f9;color:#475569}
.muted{color:var(--muted)}.row{display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap}.grow{flex:1;min-width:140px}
.note{background:#eef2ff;border:1px solid #c7d2fe;border-radius:10px;padding:11px 13px;margin:0 0 12px;color:#3730a3}
.note.bad{background:#fef2f2;border-color:#fecaca;color:#b91c1c}
.tiles{display:flex;gap:14px;flex-wrap:wrap;margin:0 0 18px}
.tile{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px 18px;min-width:150px;flex:1}
.tile .n{font-size:26px;font-weight:700}.tile .l{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.5px}
.empty{color:var(--muted);padding:8px 0}
`;

function roleBadge(role: string): string {
  const map: Record<string, [string, string]> = {
    super_admin: ["super", "Super admin"],
    tenant_admin: ["admin", "Tenant admin"],
    member: ["member", "Member"],
  };
  const [k, label] = map[role] || ["member", role];
  return `<span class="pill ${k}">${esc(label)}</span>`;
}

export function layout(ctx: Ctx, title: string, subtitle: string, body: string, actions = ""): string {
  const nav = ctx.nav
    .map((n) => `<a href="${esc(n.href)}" class="${n.key === ctx.active ? "active" : ""}">${esc(n.label)}</a>`)
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · AiActions</title>
<style>${CSS}</style></head><body><div class="app">
  <aside class="side">
    <div class="brand">🔐 AiActions</div>
    <nav>${nav}</nav>
    <div class="foot">
      <div class="u">${esc(ctx.username)}</div>
      <div style="margin:4px 0 8px">${roleBadge(ctx.role)}</div>
      ${ctx.orgName ? `<div class="muted">${esc(ctx.orgName)}</div>` : ""}
      <form method="post" action="/logout" style="margin-top:10px"><button class="ghost" style="width:100%">Log out</button></form>
    </div>
  </aside>
  <div class="main">
    <div class="topbar"><div><h1>${esc(title)}</h1>${subtitle ? `<div class="sub">${esc(subtitle)}</div>` : ""}</div><div>${actions}</div></div>
    <div class="content">${body}</div>
  </div>
</div></body></html>`;
}

export function loginPage(error?: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · AiActions</title>
<style>${CSS}.login{min-height:100vh;display:flex;align-items:center;justify-content:center}.login .card{width:380px;margin:0}</style>
</head><body><div class="login"><div class="card">
  <div style="font-weight:700;font-size:18px;margin-bottom:4px">🔐 AiActions</div>
  <div class="muted" style="margin-bottom:16px">Sign in to your workspace</div>
  ${error ? `<div class="note bad">${esc(error)}</div>` : ""}
  <form method="post" action="/login">
    <label>Username</label><input type="text" name="username" autofocus required>
    <label>Password</label><input type="password" name="password" required>
    <div style="margin-top:18px"><button type="submit" style="width:100%">Sign in</button></div>
  </form>
</div></div></body></html>`;
}

// ---- shared bits ----
function statusPill(s: string): string {
  const k = s === "allow" ? "allow" : s === "deny" ? "deny" : "pending";
  const label = s === "allow" ? "approved" : s === "deny" ? "denied" : s;
  return `<span class="pill ${k}">${esc(label)}</span>`;
}
function effectPill(e: string): string {
  const k = e === "allow" ? "allow" : e === "deny" ? "deny" : "pending";
  const label = e === "allow" ? "auto-approve" : e === "deny" ? "auto-deny" : "ask";
  return `<span class="pill ${k}">${esc(label)}</span>`;
}
function sel(v: string, cur: string): string {
  return v === cur ? " selected" : "";
}
function auditTable(rows: AuditRow[], cols: { user?: boolean; org?: boolean }): string {
  if (!rows.length) return `<p class="empty">No approvals yet.</p>`;
  const head = `<tr><th>When</th>${cols.org ? "<th>Org</th>" : ""}${cols.user ? "<th>Who</th>" : ""}<th>Tool</th><th>Action</th><th>Risk</th><th>Status</th><th>Decided by</th></tr>`;
  const body = rows
    .map(
      (r) => `<tr>
    <td class="muted">${esc(new Date(r.created_at).toLocaleString())}</td>
    ${cols.org ? `<td>${esc(r.org_name ?? "—")}</td>` : ""}
    ${cols.user ? `<td>${esc(r.username ?? "—")}</td>` : ""}
    <td><code>${esc(r.tool_name)}</code></td>
    <td>${esc(r.summary ?? "")}${r.subject ? `<br><span class="muted"><code>${esc(String(r.subject).slice(0, 70))}</code></span>` : ""}</td>
    <td>${esc(r.risk ?? "")}</td>
    <td>${statusPill(r.status)}</td>
    <td class="muted">${esc(r.decided_by ?? "")}</td>
  </tr>`,
    )
    .join("");
  return `<table>${head}${body}</table>`;
}

// ---- pages ----
export function myAgentPage(ctx: Ctx, user: User, audit: AuditRow[], publicUrl: string, newToken?: string): string {
  const base = publicUrl.replace(/\/$/, "");
  const apiUrl = `${base}/v1/approvals`;
  const tokenVal = newToken || "PASTE_YOUR_TOKEN_HERE";
  const settingsJson = `{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|Task|mcp__.*",
        "hooks": [{ "type": "command", "command": "node ~/.aiactions/claude-approval-hook.mjs", "timeout": 300 }] }
    ],
    "Notification": [
      { "hooks": [{ "type": "command", "command": "node ~/.aiactions/claude-notify-hook.mjs", "timeout": 15 }] }
    ]
  },
  "env": {
    "AIACTIONS_BROKER_URL": "${apiUrl}",
    "AIACTIONS_BROKER_TOKEN": "${tokenVal}",
    "AIACTIONS_FAIL_MODE": "ask"
  }
}`;
  const downloadCmd = `mkdir -p ~/.aiactions && \\
curl -fsSL ${base}/download/claude-approval-hook.mjs -o ~/.aiactions/claude-approval-hook.mjs && \\
curl -fsSL ${base}/download/claude-notify-hook.mjs -o ~/.aiactions/claude-notify-hook.mjs`;
  const body = `
  <div class="card">
    <h2>Slack delivery</h2>
    <p class="muted">Your approvals are DM'd to this Slack member id.</p>
    <details style="margin:0 0 8px"><summary style="cursor:pointer;color:var(--accent);font-weight:600">How to find your Slack member id →</summary>
      <ol class="muted" style="margin:8px 0 0;padding-left:18px;line-height:1.8">
        <li>Open Slack → click your <b>profile picture</b> (top-right) → <b>Profile</b>.</li>
        <li>Click the <b>⋯ (More)</b> button → <b>Copy member ID</b>.</li>
        <li>It looks like <code>U01ABCDEF</code>. Paste it below and Save.</li>
      </ol>
    </details>
    <form method="post" action="/me/slack" class="row">
      <div class="grow"><label>Slack member id</label><input type="text" name="slack_user_id" value="${esc(user.slack_user_id ?? "")}" placeholder="U01ABCDEF"></div>
      <button type="submit">Save</button>
    </form>
  </div>
  <div class="card">
    <h2>Connect your agent — laptop setup</h2>
    ${
      newToken
        ? `<div class="note">Here's your token below — it won't be shown again, so finish the steps now.</div>`
        : `<p class="muted">Click <b>Generate token</b>, then follow the 4 steps.${user.has_token ? " (You already have one — regenerating replaces it.)" : ""}</p>`
    }
    <form method="post" action="/me/token" style="margin:6px 0 16px"><button class="secondary" type="submit">${user.has_token ? "Regenerate token" : "Generate token"}</button></form>

    <p style="font-weight:700;margin:0 0 4px">Step 1 — Download the agent files</p>
    <p class="muted" style="margin:0 0 6px">Open the <b>Terminal</b> app (press ⌘-Space, type "Terminal"), paste this and press Enter:</p>
    <pre>${esc(downloadCmd)}</pre>

    <p style="font-weight:700;margin:16px 0 4px">Step 2 — Add the configuration file</p>
    <p class="muted" style="margin:0 0 6px">Open (or create) this file in any text editor:</p>
    <pre>~/.claude/settings.json</pre>
    <p class="muted" style="margin:8px 0 6px">Paste exactly this${newToken ? "" : " (generate your token above first so it appears here)"}. If the file already has text, just merge in the <code>"hooks"</code> and <code>"env"</code> sections:</p>
    <pre>${esc(settingsJson)}</pre>

    <p style="font-weight:700;margin:16px 0 4px">Step 3 — Set your Slack member id</p>
    <p class="muted" style="margin:0 0 6px">Fill the <b>Slack delivery</b> box above so approvals reach your DM.</p>

    <p style="font-weight:700;margin:16px 0 4px">Step 4 — Restart Claude Code</p>
    <p class="muted" style="margin:0">Quit and reopen it. Done — risky actions now pop a dialog on your Mac; if you don't answer, they're sent to your Slack.</p>

    <details style="margin-top:14px"><summary style="cursor:pointer;color:var(--accent);font-weight:600">Even easier: one-command plugin (coming soon) →</summary>
      <p class="muted" style="margin:8px 0 0">Once the plugin is published this replaces Steps 1–2: in Claude Code run <code>/plugin marketplace add astrolabs/aiactions</code> then <code>/plugin install aiactions@aiactions</code>, then just paste the <code>env</code> block from Step 2 and do Step 3.</p>
    </details>
  </div>
  <div class="card"><h2>Change password</h2>
    <form method="post" action="/me/password" class="row">
      <div class="grow"><label>New password</label><input type="password" name="new_password" required></div>
      <button type="submit">Update password</button>
    </form>
  </div>
  <div class="card"><h2>Your recent approvals</h2>${auditTable(audit, {})}</div>`;
  return layout(ctx, "My Agent", "Connect this account's agent and review your activity.", body);
}

export function teamPage(ctx: Ctx, org: Org, members: User[], audit: AuditRow[], orgParam: string): string {
  const memberRows = members
    .map(
      (u) => `<tr>
    <td><strong>${esc(u.username)}</strong></td>
    <td>${roleBadge(u.role)}</td>
    <td class="muted">${esc(u.email ?? "")}</td>
    <td>${u.slack_user_id ? "✓" : "—"}</td>
    <td>${u.has_token ? "✓" : "—"}</td>
    <td>
      <form method="post" action="/team/users/role" style="display:inline">${orgParam}<input type="hidden" name="id" value="${esc(u.id)}">
        <select name="role" onchange="this.form.submit()">
          <option value="member"${sel("member", u.role)}>Member</option>
          <option value="tenant_admin"${sel("tenant_admin", u.role)}>Tenant admin</option>
        </select></form>
      <form method="post" action="/team/users/delete" style="display:inline" onsubmit="return confirm('Remove ${esc(u.username)}?')">${orgParam}<input type="hidden" name="id" value="${esc(u.id)}"><button class="link danger">remove</button></form>
    </td>
  </tr>`,
    )
    .join("");
  const onboardHref = ctx.role === "super_admin" ? `/team/onboard?org=${org.id}` : "/team/onboard";
  const body = `
  <div class="tiles">
    <div class="tile"><div class="n">${members.length}</div><div class="l">Employees</div></div>
    <div class="tile"><div class="n">${members.filter((m) => m.has_token).length}</div><div class="l">Connected agents</div></div>
    <div class="tile"><div class="n">${audit.filter((a) => a.status === "pending").length}</div><div class="l">Pending now</div></div>
  </div>
  <div class="card">
    <h2>Add employee &nbsp;·&nbsp; <a href="${onboardHref}" style="font-size:12px;text-transform:none;letter-spacing:0">＋ Import from Slack</a></h2>
    <form method="post" action="/team/users" class="row">${orgParam}
      <div><label>Username</label><input type="text" name="username" required></div>
      <div><label>Temp password</label><input type="text" name="password" required></div>
      <div class="grow"><label>Email</label><input type="email" name="email"></div>
      <div><label>Role</label><select name="role"><option value="member">Member</option><option value="tenant_admin">Tenant admin</option></select></div>
      <button type="submit">Create</button>
    </form>
  </div>
  <div class="card"><h2>Employees</h2><table><tr><th>User</th><th>Role</th><th>Email</th><th>Slack</th><th>Token</th><th></th></tr>${memberRows}</table></div>
  <div class="card"><h2>Recent approvals (org)</h2>${auditTable(audit, { user: true })}</div>`;
  return layout(ctx, `Team — ${org.name}`, "Add, remove, and manage employees in this organization.", body);
}

export function onboardPage(
  ctx: Ctx,
  org: Org,
  rows: { id: string; label: string; handle: string; suggested: string; existing: boolean }[],
  orgParam: string,
): string {
  const list = rows
    .map((r) =>
      r.existing
        ? `<tr><td>${esc(r.label)}<br><span class="muted">${esc(r.handle)}</span></td><td class="muted" colspan="2">already onboarded</td></tr>`
        : `<tr>
            <td>${esc(r.label)}<br><span class="muted">${esc(r.handle)} · ${esc(r.id)}</span></td>
            <td><input type="checkbox" name="pick" value="${esc(r.id)}" checked style="width:auto"></td>
            <td><input type="text" name="user_${esc(r.id)}" value="${esc(r.suggested)}"></td>
          </tr>`,
    )
    .join("");
  return layout(
    ctx,
    `Onboard from Slack — ${org.name}`,
    "Pick teammates to create accounts for — each gets a Slack DM with their login + temporary password.",
    `<div class="card">
      <form method="post" action="/team/onboard">${orgParam}
        <table><tr><th>Slack user</th><th>Add</th><th>Username</th></tr>${list || `<tr><td colspan="3" class="empty">No Slack users found (is Slack connected?).</td></tr>`}</table>
        <div style="margin-top:16px"><button type="submit">Create accounts &amp; DM credentials</button> &nbsp; <a href="/team${ctx.role === "super_admin" ? "?org=" + org.id : ""}">Cancel</a></div>
      </form>
    </div>`,
  );
}

export function onboardResultPage(
  ctx: Ctx,
  org: Org,
  results: { username: string; status: string; detail: string }[],
): string {
  const rows = results
    .map(
      (r) =>
        `<tr><td>${esc(r.username)}</td><td>${
          r.status === "created" ? `<span class="pill allow">created + DM'd</span>` : r.status === "skipped" ? `<span class="pill pending">skipped</span>` : `<span class="pill deny">error</span>`
        }</td><td class="muted">${esc(r.detail)}</td></tr>`,
    )
    .join("");
  return layout(
    ctx,
    `Onboarding result — ${org.name}`,
    "",
    `<div class="card"><table><tr><th>User</th><th>Status</th><th>Detail</th></tr>${rows}</table>
      <div style="margin-top:16px"><a class="btn" href="/team${ctx.role === "super_admin" ? "?org=" + org.id : ""}">Back to Team</a></div></div>`,
  );
}

export function policyPage(ctx: Ctx, org: Org, rules: Rule[], defaultEffect: Effect, onTimeout: "allow" | "deny" | "ask", orgParam: string): string {
  const ruleRows = rules.length
    ? rules
        .map(
          (r, i) => `<tr>
    <td class="muted">${i + 1}</td>
    <td>${esc(r.description ?? "")}${r.enabled ? "" : ` <span class="muted">(off)</span>`}</td>
    <td><code>${esc(r.tool_pattern ?? "any")}</code></td>
    <td><code>${esc(r.subject_pattern ?? "any")}</code></td>
    <td>${esc(r.max_risk ?? "any")}</td>
    <td>${effectPill(r.effect)}</td>
    <td style="white-space:nowrap">
      <form method="post" action="/policy/rules/move" style="display:inline">${orgParam}<input type="hidden" name="id" value="${esc(r.id)}"><input type="hidden" name="dir" value="up"><button class="link">↑</button></form>
      <form method="post" action="/policy/rules/move" style="display:inline">${orgParam}<input type="hidden" name="id" value="${esc(r.id)}"><input type="hidden" name="dir" value="down"><button class="link">↓</button></form>
      <form method="post" action="/policy/rules/toggle" style="display:inline">${orgParam}<input type="hidden" name="id" value="${esc(r.id)}"><button class="link">${r.enabled ? "off" : "on"}</button></form>
      <form method="post" action="/policy/rules/delete" style="display:inline" onsubmit="return confirm('Delete rule?')">${orgParam}<input type="hidden" name="id" value="${esc(r.id)}"><button class="link danger">del</button></form>
    </td>
  </tr>`,
        )
        .join("")
    : `<tr><td colspan="7" class="empty">No rules — everything falls through to the default below (dialog → Slack).</td></tr>`;
  const body = `
  <div class="card">
    <h2>Auto-approval rules — first match wins</h2>
    <table><tr><th>#</th><th>Description</th><th>Tool</th><th>Pattern</th><th>Max risk</th><th>Effect</th><th></th></tr>${ruleRows}</table>
  </div>
  <div class="card">
    <h2>Add rule</h2>
    <form method="post" action="/policy/rules" class="row">${orgParam}
      <div class="grow"><label>Description</label><input type="text" name="description" placeholder="Read-only MCP"></div>
      <div><label>Tool regex</label><input type="text" name="tool_pattern" placeholder="^mcp__.*"></div>
      <div><label>Pattern regex</label><input type="text" name="subject_pattern" placeholder="rm -rf"></div>
      <div><label>Max risk</label><select name="max_risk"><option value="">any</option><option value="low">low</option><option value="medium">medium</option><option value="high">high</option></select></div>
      <div><label>Effect</label><select name="effect"><option value="allow">Auto-approve</option><option value="deny">Auto-deny</option><option value="ask">Ask</option></select></div>
      <button type="submit">Add</button>
    </form>
    <p class="muted" style="margin-top:8px">Conditions are ANDed; a blank field matches anything.</p>
  </div>
  <div class="row" style="align-items:stretch">
    <div class="card grow"><h2>Default (no rule matches)</h2>
      <form method="post" action="/policy/default" class="row">${orgParam}
        <div class="grow"><select name="effect"><option value="ask"${sel("ask", defaultEffect)}>Ask</option><option value="allow"${sel("allow", defaultEffect)}>Auto-approve</option><option value="deny"${sel("deny", defaultEffect)}>Auto-deny</option></select></div>
        <button type="submit">Save</button>
      </form>
    </div>
    <div class="card grow"><h2>On timeout (nobody responds)</h2>
      <form method="post" action="/policy/timeout" class="row">${orgParam}
        <div class="grow"><select name="on_timeout"><option value="deny"${sel("deny", onTimeout)}>Deny (recommended)</option><option value="allow"${sel("allow", onTimeout)}>Allow</option><option value="ask"${sel("ask", onTimeout)}>Defer to the AI tool's own prompt (wait for manual input)</option></select></div>
        <button type="submit">Save</button>
      </form>
    </div>
  </div>`;
  return layout(ctx, `Policy — ${org.name}`, "Configure what auto-approves vs. routes to dialog → Slack.", body);
}

export function tenantsPage(ctx: Ctx, orgs: Org[]): string {
  const totalUsers = orgs.reduce((n, o) => n + (o.user_count ?? 0), 0);
  const rows = orgs
    .map(
      (o) => `<tr>
    <td><strong>${esc(o.name)}</strong><br><span class="muted">${esc(o.slug)}</span></td>
    <td>${o.user_count ?? 0}</td>
    <td class="muted">${esc(new Date(o.created_at).toLocaleDateString())}</td>
    <td style="white-space:nowrap">
      <a class="btn secondary" href="/team?org=${esc(o.id)}" style="padding:6px 12px">Manage</a>
      <form method="post" action="/tenants/delete" style="display:inline" onsubmit="return confirm('Delete ${esc(o.name)} and all its data?')"><input type="hidden" name="id" value="${esc(o.id)}"><button class="link danger">delete</button></form>
    </td>
  </tr>`,
    )
    .join("");
  const body = `
  <div class="tiles">
    <div class="tile"><div class="n">${orgs.length}</div><div class="l">Tenants</div></div>
    <div class="tile"><div class="n">${totalUsers}</div><div class="l">Total users</div></div>
  </div>
  <div class="card">
    <h2>Create tenant</h2>
    <form method="post" action="/tenants" class="row">
      <div class="grow"><label>Organization name</label><input type="text" name="name" placeholder="Acme Corp" required></div>
      <div><label>Admin username</label><input type="text" name="admin_username" required></div>
      <div><label>Admin password</label><input type="text" name="admin_password" required></div>
      <div class="grow"><label>Admin email</label><input type="email" name="admin_email"></div>
      <button type="submit">Create tenant</button>
    </form>
  </div>
  <div class="card"><h2>All tenants</h2><table><tr><th>Organization</th><th>Users</th><th>Created</th><th></th></tr>${rows || `<tr><td colspan="4" class="empty">No tenants yet.</td></tr>`}</table></div>`;
  return layout(ctx, "Tenants", "Every organization on the platform.", body);
}

export function auditPage(ctx: Ctx, title: string, rows: AuditRow[], cols: { user?: boolean; org?: boolean }): string {
  return layout(ctx, title, "Full approval history.", `<div class="card">${auditTable(rows, cols)}</div>`);
}

export function channelsPage(ctx: Ctx, org: Org, slack: Channel | null, connected: boolean, orgParam: string, oauthInstallHref: string | null): string {
  const cfg: any = slack?.config || {};
  const status = !slack
    ? `<span class="pill member">not configured</span>`
    : !slack.enabled
      ? `<span class="pill pending">disabled</span>`
      : connected
        ? `<span class="pill allow">connected</span>`
        : `<span class="pill deny">not connected — check tokens</span>`;
  const manage = slack
    ? `<div class="muted" style="margin-top:12px">Bot token ${cfg.bot_token ? "set ✓" : "—"} · App token ${cfg.app_token ? "set ✓" : "—"}
        &nbsp;·&nbsp;<form method="post" action="/channels/slack/toggle" style="display:inline">${orgParam}<input type="hidden" name="id" value="${esc(slack.id)}"><button class="link">${slack.enabled ? "disable" : "enable"}</button></form>
        &nbsp;·&nbsp;<form method="post" action="/channels/slack/delete" style="display:inline" onsubmit="return confirm('Remove Slack for ${esc(org.name)}?')">${orgParam}<input type="hidden" name="id" value="${esc(slack.id)}"><button class="link danger">remove</button></form></div>`
    : "";
  const body = `
  <div class="card">
    <h2>Slack &nbsp; ${status}</h2>
    ${
      oauthInstallHref
        ? `<p style="margin:2px 0 14px"><a class="btn" href="${esc(oauthInstallHref)}" style="display:inline-block">Add to Slack — one click</a></p><div class="muted" style="margin:0 0 12px">— or connect manually —</div>`
        : `<div class="note">One-click "Add to Slack" isn't enabled on this deployment yet. Connect manually below.</div>`
    }
    <p class="muted">Manual: create a Slack app, then paste its tokens. Employees set their own Slack member id on <a href="/">My Agent</a>.</p>
    <details style="margin:0 0 14px"><summary style="cursor:pointer;color:var(--accent);font-weight:600">How to get these Slack tokens →</summary>
      <ol class="muted" style="margin:10px 0 0;padding-left:18px;line-height:1.8">
        <li>Go to <code>api.slack.com/apps</code> → <b>Create New App</b> → <b>From scratch</b> → choose your workspace.</li>
        <li><b>Socket Mode</b> (left sidebar) → turn <b>Enable Socket Mode</b> on.</li>
        <li><b>OAuth &amp; Permissions</b> → <b>Bot Token Scopes</b> → add <code>chat:write</code>, <code>im:write</code>, <code>users:read</code>.</li>
        <li><b>Install to Workspace</b> → copy the <b>Bot User OAuth Token</b> (<code>xoxb-…</code>) → paste as <b>Bot token</b> below.</li>
        <li><b>Basic Information → App-Level Tokens</b> → <b>Generate Token and Scopes</b> → add scope <code>connections:write</code> → copy the <code>xapp-…</code> token → paste as <b>App-level token</b> below.</li>
        <li><b>Interactivity &amp; Shortcuts</b> → toggle <b>Interactivity</b> on (no Request URL needed with Socket Mode).</li>
      </ol>
    </details>
    <form method="post" action="/channels/slack" class="row">${orgParam}
      <div class="grow"><label>Bot token (xoxb-…)</label><input type="text" name="bot_token" placeholder="xoxb-…" autocomplete="off"></div>
      <div class="grow"><label>App-level token (xapp-…)</label><input type="text" name="app_token" placeholder="xapp-…" autocomplete="off"></div>
      <button type="submit">Save &amp; connect</button>
    </form>
    ${manage}
  </div>
  <div class="card"><h2>More channels</h2><p class="muted">Microsoft Teams and Telegram — coming soon. Each tenant connects its own.</p></div>`;
  return layout(ctx, `Integrations — ${org.name}`, "Connect this organization's notification channels.", body);
}

export function messagePage(ctx: Ctx | null, title: string, msg: string): string {
  const body = `<div class="card">${esc(msg)}</div>`;
  if (ctx) return layout(ctx, title, "", body);
  return loginPage(msg);
}
