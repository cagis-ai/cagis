// Sequelize models mapped onto the EXISTING Postgres tables (underscored columns),
// so the new stack reads the same data — no migration needed for cutover.
import { Table, Column, Model, DataType, PrimaryKey } from "sequelize-typescript";

@Table({ tableName: "orgs", timestamps: false, underscored: true })
export class Org extends Model {
  @PrimaryKey @Column(DataType.UUID) id: string;
  @Column(DataType.TEXT) name: string;
  @Column(DataType.TEXT) slug: string;
  @Column(DataType.TEXT) defaultEffect: string;
  @Column(DataType.TEXT) onTimeout: string;
  @Column(DataType.JSONB) riskPolicy: any; // { low?: effect, medium?: effect, high?: effect }
  // Ordered fallback ladder for escalations, e.g. [{channel:"telegram",windowSec:60},{channel:"voice",windowSec:60}].
  // null/empty → deliver to all enabled channels at once with the org timeout (legacy behavior).
  @Column(DataType.JSONB) escalationChain: any;
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "users", timestamps: false, underscored: true })
export class User extends Model {
  @PrimaryKey @Column(DataType.UUID) id: string;
  @Column(DataType.TEXT) username: string;
  @Column(DataType.TEXT) email: string;
  @Column(DataType.TEXT) passwordHash: string;
  @Column(DataType.TEXT) role: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) slackUserId: string;
  @Column(DataType.TEXT) telegramChatId: string;
  @Column(DataType.TEXT) phone: string;
  @Column(DataType.JSONB) teamsRef: any; // Bot Framework conversation reference {serviceUrl, conversationId}
  @Column(DataType.TEXT) teamsLinkCode: string;
  @Column(DataType.TEXT) apiTokenHash: string;
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "policy_rules", timestamps: false, underscored: true })
export class PolicyRule extends Model {
  @PrimaryKey @Column(DataType.UUID) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.INTEGER) position: number;
  @Column(DataType.TEXT) description: string;
  @Column(DataType.TEXT) toolPattern: string;
  @Column(DataType.TEXT) subjectPattern: string;
  @Column(DataType.TEXT) maxRisk: string;
  @Column(DataType.TEXT) effect: string;
  @Column(DataType.BOOLEAN) enabled: boolean;
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "channels", timestamps: false, underscored: true })
export class Channel extends Model {
  @PrimaryKey @Column(DataType.UUID) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.TEXT) type: string;
  @Column(DataType.JSONB) config: any;
  @Column(DataType.BOOLEAN) enabled: boolean;
  @Column(DataType.DATE) createdAt: Date;
}

@Table({ tableName: "approvals", timestamps: false, underscored: true })
export class Approval extends Model {
  @PrimaryKey @Column(DataType.TEXT) id: string;
  @Column(DataType.UUID) orgId: string;
  @Column(DataType.UUID) userId: string;
  @Column(DataType.TEXT) source: string;
  @Column(DataType.TEXT) toolName: string;
  @Column(DataType.TEXT) summary: string;
  @Column(DataType.TEXT) subject: string;
  @Column(DataType.TEXT) risk: string;
  @Column(DataType.TEXT) cwd: string;
  @Column(DataType.TEXT) sessionId: string;
  @Column(DataType.TEXT) status: string;
  @Column(DataType.TEXT) decidedBy: string;
  @Column(DataType.TEXT) reason: string;
  @Column(DataType.DATE) createdAt: Date;
  @Column(DataType.DATE) resolvedAt: Date;
}

export const ALL_MODELS = [Org, User, PolicyRule, Channel, Approval];
