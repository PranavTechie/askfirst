/**
 * Small provider interface so other channels can be added later.
 * Implemented: Telegram and a native desktop popup.
 */

export interface ApprovalRequest {
  /** Random id, unique per request. */
  id: string;
  agent: string;
  tool: string;
  cwd: string;
  /** Already redacted, content-free description lines. */
  summary: string[];
  /** Rule descriptions that matched. */
  reasons: string[];
  /** Epoch ms after which the request is rejected automatically. */
  expiresAt: number;
}

export type Decision = "approved" | "rejected" | "timeout";

export interface DecisionResult {
  decision: Decision;
  /** Who decided, e.g. Telegram user id. */
  by?: string;
}

export interface Notifier {
  readonly name: string;
  /** Check credentials. Returns a human readable identity (e.g. "@my_bot"). Throws on failure. */
  verify(): Promise<string>;
  /** Send a plain test message. Throws on failure. */
  sendTest(text: string): Promise<void>;
  /**
   * Ask for approval and wait until a decision arrives or the request expires.
   * Must throw on any delivery or network failure so the caller blocks.
   */
  requestApproval(req: ApprovalRequest): Promise<DecisionResult>;
}
