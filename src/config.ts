import fs from "node:fs";
import path from "node:path";
import { askfirstHome, configPath } from "./paths.js";
import { defaultRules, type Rule } from "./rules.js";

export interface TelegramSettings {
  botToken: string;
  chatId: string;
  /** Bot API base URL. Only change this for a self-hosted Bot API server. */
  apiBase?: string;
}

export interface NotifierSettings {
  provider: "telegram";
  telegram: TelegramSettings;
}

export interface Config {
  version: 1;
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
    if (n.provider !== "telegram") throw new ConfigError(`${p}: notifier.provider must be "telegram"`);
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
  const rules = o.rules === undefined ? d.rules : o.rules;
  if (!Array.isArray(rules)) throw new ConfigError(`${p}: rules must be an array`);
  return { version: 1, approvalTimeoutSeconds: approval, hookTimeoutSeconds: hook, notifier, rules: rules as Rule[] };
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
