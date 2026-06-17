// The approval engine: holds pending requests and routes them through a
// Dispatcher (the ChannelManager), which fans out to the right tenant's
// channel connections. Transport-agnostic on purpose.

import type { ApprovalRequest, Decision } from "./types.ts";
import { log } from "./logger.ts";

interface PendingEntry {
  req: ApprovalRequest;
  resolve: (outcome: Decision) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Routes presentation/resolution to the appropriate tenant channels. */
export interface Dispatcher {
  present(req: ApprovalRequest): Promise<void> | void;
  settle(id: string, outcome: Decision): Promise<void> | void;
  notify(orgId: string | null, targetSlackUserId: string, text: string): Promise<void> | void;
}

export class ApprovalEngine {
  private pending = new Map<string, PendingEntry>();
  private dispatcher: Dispatcher | null = null;

  setDispatcher(d: Dispatcher): void {
    this.dispatcher = d;
  }

  request(req: ApprovalRequest): Promise<Decision> {
    return new Promise<Decision>((resolve) => {
      const timer = setTimeout(() => {
        const decision = req.onTimeout === "allow" ? "allow" : req.onTimeout === "ask" ? "ask" : "deny";
        this.resolve(req.id, {
          decision,
          reason: `Approval timed out before anyone responded (policy: ${decision} on timeout).`,
          by: "system",
          at: new Date().toISOString(),
        });
      }, req.timeoutMs);

      this.pending.set(req.id, { req, resolve, timer });

      if (this.dispatcher) {
        Promise.resolve(this.dispatcher.present(req)).catch((e) => log.error(`present failed for ${req.id}: ${e?.message ?? e}`));
      }
    });
  }

  resolve(id: string, outcome: Decision): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.resolve(outcome);
    if (this.dispatcher) {
      Promise.resolve(this.dispatcher.settle(id, outcome)).catch((e) => log.error(`settle failed for ${id}: ${e?.message ?? e}`));
    }
    return true;
  }

  notify(orgId: string | null, targetSlackUserId: string, text: string): void {
    if (this.dispatcher) {
      Promise.resolve(this.dispatcher.notify(orgId, targetSlackUserId, text)).catch((e) => log.error(`notify failed: ${e?.message ?? e}`));
    }
  }
}
