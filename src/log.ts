import fs from "node:fs";
import { askfirstHome, logPath } from "./paths.js";

export type LoggedDecision = "approved" | "rejected" | "timeout" | "error" | "not-configured";

export interface LogEntry {
  ts: string;
  id: string;
  agent: string;
  tool: string;
  cwd: string;
  /** Redacted, content-free summary lines. */
  summary: string[];
  rules: string[];
  decision: LoggedDecision;
  /** Whether the action was allowed to continue to the agent's own permission system. */
  allowed: boolean;
  detail?: string;
  waitedMs?: number;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

export function appendLog(entry: LogEntry): void {
  fs.mkdirSync(askfirstHome(), { recursive: true, mode: 0o700 });
  const p = logPath();
  try {
    if (fs.statSync(p).size > MAX_LOG_BYTES) fs.renameSync(p, `${p}.1`);
  } catch {
    /* no log yet */
  }
  fs.appendFileSync(p, JSON.stringify(entry) + "\n", { mode: 0o600 });
}

export function readLog(limit: number): LogEntry[] {
  let raw = "";
  try {
    raw = fs.readFileSync(logPath(), "utf8");
  } catch {
    return [];
  }
  const out: LogEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as LogEntry);
    } catch {
      /* skip corrupt line */
    }
  }
  return out.slice(-limit);
}
