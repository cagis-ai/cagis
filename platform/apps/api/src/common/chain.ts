// Shared tamper-evident hash-chain primitives, used by every per-org evidence chain (the governance
// decision log in approvals.service, the admin-action audit log in audit.service, and any future
// evidence table). Factoring these here keeps ONE keying + hashing definition so a hardening applied
// to one chain can't silently miss another (the exact gap #1 called out).
import { createHash, createHmac } from "node:crypto";

export const GENESIS = "0".repeat(64);
export const CHAIN_ALG = "hmac-sha256";

// #10 — the chain SIGNING key, deliberately separate from SESSION_SECRET (which encrypts secrets at
// rest). Defaults to SESSION_SECRET so existing chains keep verifying; set CAGIS_CHAIN_KEY to a
// DISTINCT value so leaking the at-rest encryption key alone can't forge history. A FRESH deploy
// should set a distinct key from day one; an existing deploy with chained rows must RE-KEY before
// changing it (old rows were signed with the previous key and would otherwise fail verify).
//
// The ideal — a key the server never holds at rest (an external KMS/HSM, or asymmetric signing where
// verification uses only a public key) — is the documented next step. This function is the single seam
// through which that upgrade lands: swap the HMAC below for a KMS sign/verify and every chain inherits
// it. Until then, keeping the signing key distinct from the encryption key is the achievable win.
export function chainKey(): string {
  return process.env.CAGIS_CHAIN_KEY || process.env.SESSION_SECRET || "";
}

// Keyed (HMAC) or unkeyed (legacy sha256) hash over the canonical chain payload. orgId/seq/prevHash are
// the chain linkage; `content` is the per-table immutable-field JSON (each chain supplies its own).
export function hashRow(alg: string, orgId: string, seq: number, prevHash: string, content: string): string {
  const payload = `${orgId}|${seq}|${prevHash}|${content}`;
  return alg === "hmac-sha256"
    ? createHmac("sha256", chainKey()).update(payload).digest("hex")
    : createHash("sha256").update(payload).digest("hex");
}

// Signature over an out-of-band checkpoint statement — proves CAGIS emitted this head record, so a
// later (even secret-holding) attacker can't retroactively alter the already-delivered external copy.
export function signCheckpoint(orgId: string, throughSeq: number, headHash: string, ts: string): string {
  return createHmac("sha256", chainKey()).update(`${orgId}|${throughSeq}|${headHash}|${ts}`).digest("hex");
}
