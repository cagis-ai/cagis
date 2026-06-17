// Core domain types shared by the engine, server, and channel adapters.

export type DecisionValue = "allow" | "deny" | "ask";
export type Risk = "low" | "medium" | "high";

/** A pending request for human approval, dispatched to one or more channels. */
export interface ApprovalRequest {
  /** Short unique id, surfaced in the channel message and used to correlate the reply. */
  id: string;
  /** What is asking, e.g. "claude-code", "cursor", "codex". */
  source: string;
  sessionId?: string;
  cwd?: string;
  /** Owning tenant — routes the request to that org's channel connections. */
  orgId?: string | null;
  /** Slack member id to DM — resolved from the caller's enrolled account. */
  targetSlackUserId?: string;
  /** Canonical tool name, e.g. "Bash", "Write", "Edit". */
  toolName: string;
  /** Human-readable one-liner, e.g. "Run a shell command". */
  summary: string;
  /** The raw thing being approved (command / file path / url) — rendered as a code block. */
  subject?: string;
  /** Full structured tool input, for the curious. */
  details?: unknown;
  risk: Risk;
  createdAt: string;
  timeoutMs: number;
  /** If nobody responds before timeout: "deny" (default), "allow", or "ask"
   *  (fall back to Claude's normal prompt and wait for manual input). */
  onTimeout?: "allow" | "deny" | "ask";
}

/** The resolution of an approval request. */
export interface Decision {
  decision: DecisionValue;
  reason?: string;
  /** Who/what decided, e.g. "slack:dinesh" or "system" (timeout). */
  by?: string;
  at: string;
}

/**
 * A delivery target for approval requests (Slack, Teams, Telegram, ...).
 * Implement this interface to add a new messaging system.
 */
export interface ChannelAdapter {
  readonly name: string;
  /** Connect / authenticate. Called once at startup. */
  start(): Promise<void>;
  /** Show a new approval request to the human. */
  present(req: ApprovalRequest): Promise<void>;
  /** Update the UI once the request has been resolved (by any channel or by timeout). */
  settle(id: string, outcome: Decision): Promise<void>;
  /** Optional: fire-and-forget alert (no decision expected) to a target. */
  notify?(targetSlackUserId: string, text: string): Promise<void>;
  stop?(): Promise<void>;
}

/** Channels call this to record a human decision. Returns false if already settled. */
export type ResolveFn = (id: string, outcome: Decision) => boolean;
