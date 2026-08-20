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

export const SIEM_KINDS = ["generic", "splunk_hec", "datadog", "syslog"] as const;
export type WebhookKind = (typeof SIEM_KINDS)[number];
export const isKind = (k: any): k is WebhookKind => (SIEM_KINDS as readonly string[]).includes(k);
// HTTP SIEM kinds authenticate with a user-supplied vendor token/key (not a CAGIS-generated secret).
export const isSiemHttpKind = (k: any) => k === "splunk_hec" || k === "datadog";
export const DATADOG_DEFAULT_URL = "https://http-intake.logs.datadoghq.com/api/v2/logs";

const UA = "CAGIS-Webhooks/1";
const clean = (o: Record<string, any>) => { const r: any = {}; for (const k of Object.keys(o)) if (o[k] !== undefined) r[k] = o[k]; return r; };

// Keep only the allowed NON-SECRET config keys per kind (defensive against arbitrary stored JSON).
export function sanitizeConfig(kind: string, config: any): any {
  const c = config && typeof config === "object" ? config : {};
  const s = (v: any, n = 120) => (v == null || v === "" ? undefined : String(v).slice(0, n));
  if (kind === "splunk_hec") return clean({ sourcetype: s(c.sourcetype), index: s(c.index), source: s(c.source) });
  if (kind === "datadog") return clean({ service: s(c.service), tags: s(c.tags, 200) });
  if (kind === "syslog") {
    const port = Number(c.port);
    return clean({ host: s(c.host, 253), port: Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined, tls: c.tls === false ? false : true, appName: s(c.appName, 48) });
  }
  return {};
}

// Build the HTTP request (headers + body) for an HTTP connector. `secret` is the HMAC signing secret
// (generic) or the vendor token/key (splunk HEC token / datadog API key).
export function buildHttpDelivery(kind: string, args: { secret: string; config: any; type: string; eventId: string; payload: any }): { headers: Record<string, string>; body: string } {
  const { secret, config, type, eventId, payload } = args;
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
  // generic: HMAC-signed JSON — unchanged contract (X-CAGIS-Signature: t=<ts>,v1=HMAC(secret,"<ts>.<body>")).
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", secret || "").update(`${ts}.${bodyStr}`).digest("hex");
  return {
    headers: { "content-type": "application/json", "user-agent": UA, "x-cagis-event": type, "x-cagis-delivery": eventId, "x-cagis-signature": `t=${ts},v1=${sig}` },
    body: bodyStr,
  };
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
