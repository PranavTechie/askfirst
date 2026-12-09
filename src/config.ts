import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { askfirstHome, configPath } from "./paths.js";
import { defaultRules, RULES_VERSION, type Rule } from "./rules.js";

/** sha256 of JSON.stringify(defaultRules()) as shipped in rules version 1 (askfirst-cli 0.1.0). */
const V1_DEFAULT_RULES_SHA256 = "2fef07cb7cd08d940e0708a6f8be039d83599c63aa77337df554d8be96dd8529";

/**
 * Upgrade rules saved by an older version.
 * - Untouched v1 defaults are replaced by the current defaults.
 * - Edited v1 rules are kept; every check on "shell" also gets "code", because in v1 "shell"
 *   meant the raw command text, which is what "code" covers now. Nothing gets weaker.
 */
export function migrateRules(rules: Rule[], fromVersion: number): Rule[] {
  if (fromVersion >= RULES_VERSION) return rules;
  const hash = crypto.createHash("sha256").update(JSON.stringify(rules)).digest("hex");
  if (hash === V1_DEFAULT_RULES_SHA256) return defaultRules();
  return rules.map((r) => ({
    ...r,
    checks: Array.isArray(r.checks)
      ? r.checks.map((c) => (Array.isArray(c.on) && c.on.includes("shell") && !c.on.includes("code") ? { ...c, on: [...c.on, "code" as const] } : c))
      : r.checks,
  }));
}

export interface TelegramSettings {
  botToken: string;
  chatId: string;
  /** Bot API base URL. Only change this for a self-hosted Bot API server. */
  apiBase?: string;
}

export type NotifierSettings =
  | { provider: "telegram"; telegram: TelegramSettings }
  /** Native Approve / Reject popup on this computer. */
  | { provider: "desktop" };

/** Values that must never appear in messages or logs. */
export function notifierSecrets(n: NotifierSettings | null): string[] {
  return n?.provider === "telegram" ? [n.telegram.botToken] : [];
}

export interface Config {
  version: 1;
  /** Version of the rule format/defaults the rules were written for. */
  rulesVersion: number;
  /** How long to wait for Approve/Reject before blocking. */
  approvalTimeoutSeconds: number;
  /**
   * Hook timeout written into the agents' hook config by `askfirst init`.
   * The approval wait is always clamped below this so the agent never kills the hook first.
   */
  hookTimeoutSeconds: number;
  notifier: NotifierSettings | null;
  rules: Rule[];
}

export const DEFAULT_APPROVAL_TIMEOUT = 300;
/** Margin between the approval wait and the agent's hook timeout. */
export const HOOK_TIMEOUT_MARGIN = 60;

export class ConfigError extends Error {}

export function defaultConfig(): Config {
  return {
    version: 1,
    rulesVersion: RULES_VERSION,
    approvalTimeoutSeconds: DEFAULT_APPROVAL_TIMEOUT,
    hookTimeoutSeconds: DEFAULT_APPROVAL_TIMEOUT + HOOK_TIMEOUT_MARGIN,
    notifier: null,
    rules: defaultRules(),
  };
}

/** Load config. Missing file returns defaults (no notifier). Invalid file throws ConfigError. */
export function loadConfig(): Config {
  const p = configPath();
  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return defaultConfig();
    throw new ConfigError(`cannot read ${p}: ${(e as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new ConfigError(`${p} is not valid JSON: ${(e as Error).message}`);
  }
  return validate(parsed, p);
}

function validate(v: unknown, p: string): Config {
  if (!v || typeof v !== "object") throw new ConfigError(`${p}: expected a JSON object`);
  const o = v as Record<string, unknown>;
  const d = defaultConfig();
  const approval = o.approvalTimeoutSeconds ?? d.approvalTimeoutSeconds;
  const hook = o.hookTimeoutSeconds ?? d.hookTimeoutSeconds;
  if (typeof approval !== "number" || !(approval >= 10)) throw new ConfigError(`${p}: approvalTimeoutSeconds must be a number >= 10`);
  if (typeof hook !== "number" || !(hook >= 30)) throw new ConfigError(`${p}: hookTimeoutSeconds must be a number >= 30`);
  let notifier: NotifierSettings | null = null;
  if (o.notifier !== null && o.notifier !== undefined) {
    const n = o.notifier as Record<string, unknown>;
    if (n.provider === "desktop") {
      notifier = { provider: "desktop" };
    } else {
    if (n.provider !== "telegram") throw new ConfigError(`${p}: notifier.provider must be "telegram" or "desktop"`);
    const t = n.telegram as Record<string, unknown> | undefined;
    if (!t || typeof t.botToken !== "string" || !t.botToken || (typeof t.chatId !== "string" && typeof t.chatId !== "number")) {
      throw new ConfigError(`${p}: notifier.telegram needs botToken and chatId`);
    }
    notifier = {
      provider: "telegram",
      telegram: {
        botToken: t.botToken,
        chatId: String(t.chatId),
        ...(typeof t.apiBase === "string" && t.apiBase ? { apiBase: t.apiBase } : {}),
      },
    };
    }
  }
  const rules = o.rules === undefined ? d.rules : o.rules;
  if (!Array.isArray(rules)) throw new ConfigError(`${p}: rules must be an array`);
  const fromVersion = typeof o.rulesVersion === "number" ? o.rulesVersion : o.rules === undefined ? RULES_VERSION : 1;
  return {
    version: 1,
    rulesVersion: RULES_VERSION,
    approvalTimeoutSeconds: approval,
    hookTimeoutSeconds: hook,
    notifier,
    rules: migrateRules(rules as Rule[], fromVersion),
  };
}

/** Atomically write config with owner-only permissions (best effort on Windows). */
export function saveConfig(cfg: Config): void {
  const dir = askfirstHome();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = configPath();
  const tmp = path.join(dir, `.config.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, p);
  try {
    fs.chmodSync(p, 0o600);
  } catch {
    /* chmod is a no-op on Windows */
  }
}

/** Seconds AskFirst actually waits: never closer than 30s to the agent's hook timeout. */
export function effectiveApprovalSeconds(cfg: Config): number {
  return Math.max(10, Math.min(cfg.approvalTimeoutSeconds, cfg.hookTimeoutSeconds - 30));
}
