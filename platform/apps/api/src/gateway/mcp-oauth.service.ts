import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { QueryTypes } from "sequelize";
import { McpOauthCode } from "../models";
import { encryptSecret, decryptSecret } from "../common/crypto";

// Persistence for the MCP gateway's OAuth authorization codes. The gateway stores a code at
// /authorize and consumes it (once) at /token. agent token is encrypted at rest.
@Injectable()
export class McpOauthService {
  constructor(@InjectModel(McpOauthCode) private readonly codes: typeof McpOauthCode) {}

  async store(code: string, agentToken: string, challenge: string, redirectUri: string, ttlSec: number): Promise<void> {
    const ttl = Math.min(Math.max(Number(ttlSec) || 300, 30), 900);
    await this.codes.upsert({
      code,
      agentTokenEnc: encryptSecret(agentToken),
      challenge: challenge || null,
      redirectUri: redirectUri || null,
      expiresAt: new Date(Date.now() + ttl * 1000),
      createdAt: new Date(),
    } as any);
  }

  // One-time consume: atomically DELETE ... RETURNING so a code can't be replayed (even across
  // replicas). Returns the decrypted record, or null if unknown/expired.
  async consume(code: string): Promise<{ agentToken: string; challenge: string; redirectUri: string } | null> {
    if (!code) return null;
    const rows = (await this.codes.sequelize!.query(
      'DELETE FROM mcp_oauth_codes WHERE code = :code RETURNING agent_token_enc, challenge, redirect_uri, expires_at',
      { replacements: { code }, type: QueryTypes.SELECT },
    )) as any[];
    const r = rows?.[0];
    if (!r) return null;
    if (new Date(r.expires_at).getTime() < Date.now()) return null; // expired
    try {
      return { agentToken: decryptSecret(r.agent_token_enc), challenge: r.challenge || "", redirectUri: r.redirect_uri || "" };
    } catch {
      return null;
    }
  }

  // Housekeeping: drop expired codes (called opportunistically).
  async sweep(): Promise<void> {
    try {
      await this.codes.sequelize!.query('DELETE FROM mcp_oauth_codes WHERE expires_at < now()');
    } catch {
      /* best-effort */
    }
  }
}
