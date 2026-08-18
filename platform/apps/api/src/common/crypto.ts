import { scryptSync, randomBytes, timingSafeEqual, createHash, randomUUID, createCipheriv, createDecipheriv } from "node:crypto";

// Existing tables have no DB-side UUID default (the lean app minted ids in code),
// so every insert must supply its own id.
export function generateId(): string {
  return randomUUID();
}

export function hashPassword(pw: string): string {
  const salt = randomBytes(16).toString("hex");
  return `scrypt$${salt}$${scryptSync(pw, salt, 64).toString("hex")}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  const [scheme, salt, hash] = (stored || "").split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const test = scryptSync(pw, salt, 64);
  const orig = Buffer.from(hash, "hex");
  return test.length === orig.length && timingSafeEqual(test, orig);
}

export function generateAgentToken(): string {
  return "cagis_" + randomBytes(24).toString("hex");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// AES-256-GCM symmetric encryption for secrets at rest (e.g. connector admin API keys).
// Key = sha256(SESSION_SECRET). Blob = `iv:tag:ciphertext` (base64 parts).
function aesKey(): Buffer {
  return createHash("sha256").update(process.env.SESSION_SECRET || "cagis-dev-secret", "utf8").digest();
}
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", aesKey(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}
export function decryptSecret(blob: string): string {
  const [iv, tag, data] = String(blob || "").split(":");
  if (!iv || !tag || !data) throw new Error("malformed encrypted blob");
  const decipher = createDecipheriv("aes-256-gcm", aesKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}
