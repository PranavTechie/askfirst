import fs from "node:fs";
import path from "node:path";
import { askfirstHome, configPath } from "./paths.js";
import { defaultRules } from "./rules.js";
export const DEFAULT_APPROVAL_TIMEOUT = 300;
/** Margin between the approval wait and the agent's hook timeout. */
export const HOOK_TIMEOUT_MARGIN = 60;
export class ConfigError extends Error {
}
export function defaultConfig() {
    return {
        version: 1,
        approvalTimeoutSeconds: DEFAULT_APPROVAL_TIMEOUT,
        hookTimeoutSeconds: DEFAULT_APPROVAL_TIMEOUT + HOOK_TIMEOUT_MARGIN,
        notifier: null,
        rules: defaultRules(),
    };
}
/** Load config. Missing file returns defaults (no notifier). Invalid file throws ConfigError. */
export function loadConfig() {
    const p = configPath();
    let raw;
    try {
        raw = fs.readFileSync(p, "utf8");
    }
    catch (e) {
        if (e.code === "ENOENT")
            return defaultConfig();
        throw new ConfigError(`cannot read ${p}: ${e.message}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch (e) {
        throw new ConfigError(`${p} is not valid JSON: ${e.message}`);
    }
    return validate(parsed, p);
}
function validate(v, p) {
    if (!v || typeof v !== "object")
        throw new ConfigError(`${p}: expected a JSON object`);
    const o = v;
    const d = defaultConfig();
    const approval = o.approvalTimeoutSeconds ?? d.approvalTimeoutSeconds;
    const hook = o.hookTimeoutSeconds ?? d.hookTimeoutSeconds;
    if (typeof approval !== "number" || !(approval >= 10))
        throw new ConfigError(`${p}: approvalTimeoutSeconds must be a number >= 10`);
    if (typeof hook !== "number" || !(hook >= 30))
        throw new ConfigError(`${p}: hookTimeoutSeconds must be a number >= 30`);
    let notifier = null;
    if (o.notifier !== null && o.notifier !== undefined) {
        const n = o.notifier;
        if (n.provider !== "telegram")
            throw new ConfigError(`${p}: notifier.provider must be "telegram"`);
        const t = n.telegram;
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
    if (!Array.isArray(rules))
        throw new ConfigError(`${p}: rules must be an array`);
    return { version: 1, approvalTimeoutSeconds: approval, hookTimeoutSeconds: hook, notifier, rules: rules };
}
/** Atomically write config with owner-only permissions (best effort on Windows). */
export function saveConfig(cfg) {
    const dir = askfirstHome();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const p = configPath();
    const tmp = path.join(dir, `.config.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, p);
    try {
        fs.chmodSync(p, 0o600);
    }
    catch {
        /* chmod is a no-op on Windows */
    }
}
/** Seconds AskFirst actually waits: never closer than 30s to the agent's hook timeout. */
export function effectiveApprovalSeconds(cfg) {
    return Math.max(10, Math.min(cfg.approvalTimeoutSeconds, cfg.hookTimeoutSeconds - 30));
}
