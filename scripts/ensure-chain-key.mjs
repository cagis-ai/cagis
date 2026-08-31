// Bootstrap the audit-chain signing key (#10) IN-CLUSTER, once, with no external tool — runs inside the
// cagis image via the pod's ServiceAccount and talks to the Kubernetes API directly (no kubectl, no
// extra registry image, air-gap friendly). Designed for GitOps/ArgoCD: idempotent create-if-absent that
// NEVER overwrites an existing key, so CAGIS_CHAIN_KEY stays STABLE across syncs (rotating it would make
// already-chained audit rows fail verify). Runs in an earlier sync-wave than the API so the key exists
// before the first row is ever chained.
//
// Creates a DEDICATED Secret (default cagis-chain-key) with one key (default CAGIS_CHAIN_KEY) — it does
// NOT touch your out-of-band cagis-secrets. RBAC needed: get (that one secret) + create secrets in the ns.
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import https from "node:https";

const SA = process.env.CAGIS_SA_DIR || "/var/run/secrets/kubernetes.io/serviceaccount";
let ns, token, ca;
try {
  ns = process.env.SECRET_NAMESPACE || readFileSync(`${SA}/namespace`, "utf8").trim();
  token = readFileSync(`${SA}/token`, "utf8").trim();
  ca = readFileSync(`${SA}/ca.crt`);
} catch (e) {
  console.error(`[chain-key] not running in-cluster (no ServiceAccount mounted): ${e?.message || e}`);
  process.exit(1);
}
const name = process.env.SECRET_NAME || "cagis-chain-key";
const key = process.env.SECRET_KEY || "CAGIS_CHAIN_KEY";
const host = process.env.KUBERNETES_SERVICE_HOST || "kubernetes.default.svc";
const port = process.env.KUBERNETES_SERVICE_PORT || "443";

function api(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(
      { host, port, path, method, ca,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}),
        } },
      (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode || 0, body: b })); },
    );
    req.setTimeout(15000, () => req.destroy(new Error("Kubernetes API request timed out"))); // never hang the Job
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

const base = `/api/v1/namespaces/${ns}/secrets`;
const got = await api("GET", `${base}/${name}`);

if (got.status === 200) {
  let sec = {};
  try { sec = JSON.parse(got.body); } catch { /* fall through to the missing-key error */ }
  if (sec?.data?.[key]) {
    console.log(`[chain-key] ${ns}/${name} already holds ${key} — leaving it STABLE (no change).`);
    process.exit(0);
  }
  console.error(`[chain-key] ${ns}/${name} exists but has no ${key}. Refusing to guess — delete that Secret to have it regenerated, or add ${key} to it.`);
  process.exit(1);
}

if (got.status === 404) {
  const value = Buffer.from(randomBytes(32).toString("hex")).toString("base64"); // 64-hex key, base64 for Secret.data
  const created = await api("POST", base, { apiVersion: "v1", kind: "Secret", metadata: { name }, type: "Opaque", data: { [key]: value } });
  if (created.status === 201) { console.log(`[chain-key] created ${ns}/${name} with a fresh ${key}.`); process.exit(0); }
  if (created.status === 409) { console.log(`[chain-key] ${ns}/${name} was created concurrently — fine, leaving it.`); process.exit(0); }
  console.error(`[chain-key] create failed (${created.status}): ${created.body.slice(0, 300)}`);
  process.exit(1);
}

console.error(`[chain-key] unexpected response reading ${ns}/${name} (${got.status}): ${got.body.slice(0, 300)}`);
process.exit(1);
