import { Injectable } from "@nestjs/common";
import { randomBytes } from "node:crypto";

// Bridges an agent's `ask_human` MCP call to the human's typed Slack answer.
// In-memory (single-process) — a question that doesn't get answered before the
// timeout (or an API restart) simply resolves null and the agent moves on.
@Injectable()
export class QuestionsService {
  private readonly pending = new Map<string, (answer: string) => void>();

  create(): string {
    return "q_" + randomBytes(12).toString("hex");
  }

  awaitAnswer(id: string, timeoutMs: number): Promise<string | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, timeoutMs);
      this.pending.set(id, (answer) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(answer);
      });
    });
  }

  resolve(id: string, answer: string): boolean {
    const fn = this.pending.get(id);
    if (!fn) return false;
    fn(answer);
    return true;
  }
}
