import { scryptSync, randomBytes, timingSafeEqual, createHash, randomUUID } from "node:crypto";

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
  return "aia_" + randomBytes(24).toString("hex");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
