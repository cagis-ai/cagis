// Turnkey SIEM connectors layered on the webhook delivery path. Same governance event stream, but
// serialized + authenticated in each vendor's native ingest format so a customer doesn't have to
// stand up a custom HTTPS collector. HTTP connectors (generic/splunk_hec/datadog) go out through the
// SSRF-safe ssrfSafeFetch in webhooks.service; syslog uses the SSRF-guarded TCP/TLS sender below.
import { createHmac } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { isIP } from "node:net";
import { BadRequestException } from "@nestjs/common";
import { guardedLookup, isPrivateAddr } from "../common/ssrf";

export const SIEM_KINDS = ["generic", "splunk_hec", "datadog", "syslog", "sentinel", "elastic"] as const;
export type WebhookKind = (typeof SIEM_KINDS)[number];
export const isKind = (k: any): k is WebhookKind => (SIEM_KINDS as readonly string[]).includes(k);
// HTTP SIEM kinds authenticate with a user-supplied vendor token/key (not a CAGIS-generated secret).
export const isSiemHttpKind = (k: any) => k === "splunk_hec" || k === "datadog" || k === "sentinel" || k === "elastic";
export const DATADOG_DEFAULT_URL = "https://http-intake.logs.datadoghq.com/api/v2/logs";

// Human label for the required credential per HTTP SIEM kind (used in "X is required" errors).
export function siemTokenLabel(kind: string): string {
  return kind === "splunk_hec" ? "a Splunk HEC token is required"
    : kind === "datadog" ? "a Datadog API key is required"
    : kind === "sentinel" ? "a Log Analytics primary/secondary key is required"
    : kind === "elastic" ? "an Elasticsearch API key is required"
    : "a vendor credential is required";
}

// Microsoft Sentinel = Azure Monitor "HTTP Data Collector" API. The ingest host is derived from the
// workspace (customer) ID; the domain suffix varies by sovereign cloud, so we allowlist it (never take
// an arbitrary host — that would be an SSRF lever). Commercial default.
const SENTINEL_DOMAINS: Record<string, string> = {
  commercial: "ods.opinsights.azure.com",
  gov: "ods.opinsights.azure.us",
  china: "ods.opinsights.azure.cn",
};
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const isWorkspaceId = (v: any) => typeof v === "string" && GUID_RE.test(v.trim());
export function sentinelUrl(workspaceId: string, cloud?: string): string {
  const domain = SENTINEL_DOMAINS[String(cloud || "commercial")] || SENTINEL_DOMAINS.commercial;
  return `https://${workspaceId.trim().toLowerCase()}.${domain}/api/logs?api-version=2016-04-01`;
}

const UA = "CAGIS-Webhooks/1";
const clean = (o: Record<string, any>) => { const r: any = {}; for (const k of Object.keys(o)) if (o[k] !== undefined) r[k] = o[k]; return r; };

// Keep only the allowed NON-SECRET config keys per kind (defensive against arbitrary stored JSON).
export function sanitizeConfig(kind: string, config: any): any {
  const c = config && typeof config === "object" ? config : {};
  const s = (v: any, n = 120) => (v == null || v === "" ? undefined : String(v).slice(0, n));
  if (kind === "splunk_hec") return clean({ sourcetype: s(c.sourcetype), index: s(c.index), source: s(c.source) });
  if (kind === "datadog") return clean({ service: s(c.service), tags: s(c.tags, 200) });
  if (kind === "sentinel") {
    const logType = String(c.logType || "").replace(/[^A-Za-z0-9_]/g, "").slice(0, 100) || undefined; // Sentinel Log-Type charset; appends _CL
    const cloud = SENTINEL_DOMAINS[String(c.cloud || "")] ? String(c.cloud) : undefined;
    return clean({ workspaceId: s(c.workspaceId, 36), logType, cloud });
  }
  if (kind === "elastic") {
    // ES index names: lowercase, no \/*?"<>| space , #, and must not start with -, _, +, or `.`.
    // Stripping leading dots also kills a dot-only value like ".."/"..." (which the URL parser would
    // otherwise normalize into a parent path segment, mis-indexing under a sibling path).
    const index = String(c.index || "").toLowerCase().replace(/[\\/*?"<>|,#\s]/g, "").replace(/^[-_+.]+/, "").slice(0, 200) || undefined;
    const pipeline = String(c.pipeline || "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 100) || undefined;
    return clean({ index, pipeline });
  }
  if (kind === "syslog") {
    const port = Number(c.port);
    return clean({ host: s(c.host, 253), port: Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined, tls: c.tls === false ? false : true, appName: s(c.appName, 48) });
  }
  if (kind === "generic") {
    // How CAGIS authenticates to the customer's endpoint (separate from the HMAC signature): a header
    // NAME (valid HTTP token, default Authorization at delivery) + an optional SCHEME (e.g. Bearer).
    // The key VALUE itself is stored encrypted (auth_key_enc), never in config.
    const authHeader = /^[A-Za-z0-9-]{1,64}$/.test(String(c.authHeader || "")) ? String(c.authHeader) : undefined;
    const authScheme = String(c.authScheme || "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 32) || undefined;
    return clean({ authHeader, authScheme });
  }
  return {};
}

// Build the HTTP request (headers + body) for an HTTP connector. `secret` is the HMAC signing secret
// (generic) or the vendor token/key (splunk HEC token / datadog API key).
export function buildHttpDelivery(kind: string, args: { secret: string; config: any; type: string; eventId: string; payload: any; url?: string; authKey?: string }): { headers: Record<string, string>; body: string; url?: string } {
  const { secret, config, type, eventId, payload, url, authKey } = args;
  const bodyStr = JSON.stringify(payload);
  if (kind === "splunk_hec") {
    const cfg = config || {};
    const body = JSON.stringify({
      time: Math.floor(Date.now() / 1000), host: "cagis", source: cfg.source || "cagis",
      sourcetype: cfg.sourcetype || "cagis:governance", ...(cfg.index ? { index: cfg.index } : {}), event: payload,
    });
    return { headers: { "content-type": "application/json", "user-agent": UA, authorization: `Splunk ${secret}` }, body };
  }
  if (kind === "datadog") {
    const cfg = config || {};
    const d = payload?.data || {};
    const message = [d.decision || type, d.tool, d.reason].filter(Boolean).join(" ").slice(0, 500) || type;
    const body = JSON.stringify([{ ddsource: "cagis", service: cfg.service || "cagis-governance", ...(cfg.tags ? { ddtags: cfg.tags } : {}), message, event: payload }]);
    return { headers: { "content-type": "application/json", "user-agent": UA, "dd-api-key": secret }, body };
  }
  if (kind === "sentinel") {
    // Azure Monitor HTTP Data Collector API. Auth is a per-request SharedKey signature over the exact
    // content length + a canonical string, keyed by the base64-decoded workspace key — see
    // learn.microsoft.com/azure/azure-monitor/logs/data-collector-api. Body is a JSON array of records.
    const cfg = config || {};
    const body = JSON.stringify([payload]);
    const date = new Date().toUTCString(); // RFC1123, echoed in x-ms-date
    const contentLength = Buffer.byteLength(body, "utf8");
    const stringToSign = `POST\n${contentLength}\napplication/json\nx-ms-date:${date}\n/api/logs`;
    const sig = createHmac("sha256", Buffer.from(secret || "", "base64")).update(stringToSign, "utf8").digest("base64");
    return {
      headers: {
        "content-type": "application/json", "user-agent": UA,
        // Content-Length is part of the signed string-to-sign, so it MUST be transmitted (and equal the
        // signed value) or Azure's SharedKey check fails. Our transport (node http, req.write+req.end)
        // would otherwise send the body chunked with no Content-Length. Set it explicitly.
        "content-length": String(contentLength),
        authorization: `SharedKey ${cfg.workspaceId}:${sig}`,
        "log-type": cfg.logType || "CAGISGovernance", // Sentinel appends _CL → CAGISGovernance_CL
        "x-ms-date": date, "time-generated-field": "occurredAt",
      },
      body,
    };
  }
  if (kind === "elastic") {
    // Elasticsearch document index API: POST <base>/<index>/_doc with an API key. We compose the target
    // by appending ONLY the path/query to the admin-guarded base URL (origin unchanged → no SSRF widening;
    // ssrfSafeFetch still re-validates the connected IP). @timestamp added for time-based indices.
    const cfg = config || {};
    const index = cfg.index || "cagis-governance";
    const body = JSON.stringify({ "@timestamp": payload?.occurredAt, ...payload });
    let target = url || "";
    try {
      const u = new URL(url || "");
      u.pathname = `${u.pathname.replace(/\/+$/, "")}/${encodeURIComponent(index)}/_doc`;
      if (cfg.pipeline) u.searchParams.set("pipeline", cfg.pipeline);
      target = u.toString();
    } catch { /* fall back to the base url */ }
    return { headers: { "content-type": "application/json", "user-agent": UA, authorization: `ApiKey ${secret}` }, body, url: target };
  }
  // generic: HMAC-signed JSON — unchanged contract (X-CAGIS-Signature: t=<ts>,v1=HMAC(secret,"<ts>.<body>")).
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", secret || "").update(`${ts}.${bodyStr}`).digest("hex");
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": UA, "x-cagis-event": type, "x-cagis-delivery": eventId, "x-cagis-signature": `t=${ts},v1=${sig}` };
  // Optional customer auth: send the (decrypted) key on the configured header + scheme so an endpoint
  // that requires a bearer/API key accepts the call. Additive — the HMAC signature above still stands.
  if (authKey) headers[config?.authHeader || "Authorization"] = config?.authScheme ? `${config.authScheme} ${authKey}` : authKey;
  return { headers, body: bodyStr };
}

// RFC 5424 syslog message. Severity from the decision (deny→err, ask→warning, else info); facility
// local0 (16). PROCID and STRUCTURED-DATA are nil ("-"); the JSON payload is the MSG.
const SEV: Record<string, number> = { deny: 3, ask: 4 };
export function buildSyslogMessage(config: any, args: { type: string; payload: any }): string {
  const cfg = config || {};
  const { type, payload } = args;
  const d = payload?.data || {};
  const sevName = d.decision || (String(type).includes("blocked") ? "deny" : String(type).includes("flagged") ? "ask" : "");
  const pri = 16 * 8 + (SEV[sevName] ?? 6);
  const app = (String(cfg.appName || "cagis").replace(/[^\x21-\x7e]/g, "").slice(0, 48)) || "cagis";
  const msgid = (String(type).replace(/[^\x21-\x7e]/g, "").slice(0, 32)) || "event";
  return `<${pri}>1 ${new Date().toISOString()} cagis ${app} - ${msgid} - ${JSON.stringify(payload)}`;
}

// SSRF-guarded syslog sender (RFC 6587 octet-counted framing over TCP, TLS by default). Validates the
// connected IP at resolution time via the shared guardedLookup (rebind-proof) and rejects an IP-literal
// private host up front. Success = connected + written + closed (syslog has no application-level ack).
export function sendSyslog(host: string, port: number | undefined, opts: { tls?: boolean; message: string; timeoutMs?: number; allowPrivate?: boolean }): Promise<{ ok: boolean; status: string }> {
  const useTls = opts.tls !== false;
  const p = Number(port) || (useTls ? 6514 : 514);
  const timeoutMs = opts.timeoutMs ?? 5000;
  const allowPrivate = !!opts.allowPrivate;
  return new Promise((resolve, reject) => {
    if (!host) return reject(new BadRequestException("syslog host is required"));
    if (!allowPrivate && isIP(host) && isPrivateAddr(host)) return reject(new BadRequestException("syslog host resolves to a non-public address"));
    const frame = Buffer.from(opts.message, "utf8");
    const framed = Buffer.concat([Buffer.from(`${frame.length} `), frame]); // RFC 6587 octet counting
    let socket: net.Socket;
    let settled = false;
    const fail = (e: any) => { if (settled) return; settled = true; try { socket?.destroy(); } catch { /* ignore */ } reject(e instanceof Error ? e : new Error(String(e))); };
    const done = () => { if (settled) return; settled = true; try { socket.end(); } catch { /* ignore */ } resolve({ ok: true, status: "sent" }); };
    const connectOpts: any = { host, port: p, servername: host, lookup: guardedLookup(allowPrivate), timeout: timeoutMs };
    const onConnect = () => socket.write(framed, (err) => (err ? fail(err) : done()));
    socket = useTls ? tls.connect({ ...connectOpts, rejectUnauthorized: true }, onConnect) : net.connect(connectOpts, onConnect);
    // Idle timeout doubles as a teardown backstop: after a successful half-close (settled), a collector
    // that never closes its side would leave the socket in FIN_WAIT_2 holding an fd — destroy it.
    socket.setTimeout(timeoutMs, () => { if (settled) { try { socket.destroy(); } catch { /* ignore */ } return; } fail(new Error("timeout")); });
    socket.on("error", fail);
  });
}
