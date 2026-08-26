// Client IP for rate-limiting keys, resistant to X-Forwarded-For spoofing.
//
// The API always sits behind our own reverse proxy (nginx / k8s ingress), which appends the real TCP
// peer to X-Forwarded-For (`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for`). We therefore
// take the RIGHTMOST entry — the hop our trusted proxy added — NOT the leftmost, which a client can
// pre-seed (`X-Forwarded-For: 1.2.3.4`) to land every request in a fresh bucket and defeat the limiter.
// Any client-supplied values sit to the left of the proxy-appended peer and are ignored.
//
// Assumes exactly ONE trusted proxy in front of the API (the documented nginx/ingress deploy). With an
// additional upstream (e.g. a CDN), configure that proxy to emit the true client address and revisit.
export function clientIp(req: any): string {
  const parts = String(req?.headers?.["x-forwarded-for"] || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length) return parts[parts.length - 1];
  return req?.socket?.remoteAddress || req?.ip || "unknown";
}
