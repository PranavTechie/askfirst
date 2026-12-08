import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { claudeDir, claudeSettingsPath, cliEntryPath, codexConfigPath, codexHome, codexHooksPath, toPosixish } from "./paths.js";
/**
 * Minimum versions that support `onFailure: "block"` on PreToolUse command hooks.
 * Claude Code: documented at code.claude.com/docs/en/hooks ("Requires Claude Code v2.1.295 or later").
 * Codex: added in openai/codex PR #62831, first released in rust-v0.173.0.
 */
export const ON_FAILURE_MIN = {
    "claude-code": "2.1.295",
    codex: "0.173.0",
};
export const STATUS_MESSAGE = "AskFirst: checking action";
export function targets() {
    return [
        { agent: "claude-code", label: "Claude Code", file: claudeSettingsPath(), binary: "claude", configDir: claudeDir() },
        { agent: "codex", label: "Codex", file: codexHooksPath(), binary: "codex", configDir: codexHome() },
    ];
}
export function detectVersion(binary) {
    try {
        const r = spawnSync(binary, ["--version"], {
            encoding: "utf8",
            timeout: 15_000,
            shell: process.platform === "win32", // npm installs .cmd shims on Windows
            windowsHide: true,
        });
        if (r.status !== 0)
            return null;
        const m = /(\d+\.\d+\.\d+)/.exec(`${r.stdout ?? ""} ${r.stderr ?? ""}`);
        return m ? m[1] : null;
    }
    catch {
        return null;
    }
}
export function compareVersions(a, b) {
    const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
    const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (d !== 0)
            return d;
    }
    return 0;
}
export function supportsOnFailure(agent, version) {
    return version !== null && compareVersions(version, ON_FAILURE_MIN[agent]) >= 0;
}
/**
 * The hook command. `node` plus a double-quoted forward-slash path works in sh, bash,
 * Git Bash, cmd.exe and PowerShell alike (PowerShell only refuses a command that *starts*
 * with a quoted string).
 */
export function hookCommand(agent, entry = cliEntryPath()) {
    return `node "${toPosixish(entry)}" check --agent ${agent}`;
}
export function buildHandler(agent, timeoutSeconds, onFailure, entry) {
    return {
        type: "command",
        command: hookCommand(agent, entry),
        timeout: timeoutSeconds,
        statusMessage: STATUS_MESSAGE,
        ...(onFailure ? { onFailure: "block" } : {}),
    };
}
export function isAskFirstHandler(h) {
    if (!h || typeof h !== "object")
        return false;
    const o = h;
    if (typeof o.statusMessage === "string" && o.statusMessage.startsWith("AskFirst"))
        return true;
    return typeof o.command === "string" && /\bcheck --agent (?:claude-code|codex)\b/.test(o.command) && /askfirst/i.test(o.command);
}
class SettingsError extends Error {
}
export { SettingsError };
function readJsonObject(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, "utf8");
    }
    catch (e) {
        if (e.code === "ENOENT")
            return null;
        throw new SettingsError(`cannot read ${file}: ${e.message}`);
    }
    if (!raw.trim())
        return {};
    try {
        const v = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
        if (!v || typeof v !== "object" || Array.isArray(v))
            throw new Error("top level is not an object");
        return v;
    }
    catch (e) {
        throw new SettingsError(`${file} is not valid JSON (${e.message}). Fix it first; AskFirst did not change it.`);
    }
}
function backup(file) {
    if (!fs.existsSync(file))
        return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dest = `${file}.askfirst-backup-${stamp}`;
    fs.copyFileSync(file, dest);
    return dest;
}
function writeJson(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.askfirst-tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
    fs.renameSync(tmp, file);
}
/** Remove AskFirst handlers from hooks.PreToolUse. Returns how many were removed. */
function stripOurs(obj, file) {
    const hooks = obj.hooks;
    if (hooks === undefined)
        return 0;
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks))
        throw new SettingsError(`${file}: "hooks" is not an object`);
    const h = hooks;
    const pre = h.PreToolUse;
    if (pre === undefined)
        return 0;
    if (!Array.isArray(pre))
        throw new SettingsError(`${file}: "hooks.PreToolUse" is not an array`);
    let removed = 0;
    const kept = [];
    for (const group of pre) {
        const g = group;
        if (!g || typeof g !== "object" || !Array.isArray(g.hooks)) {
            kept.push(group);
            continue;
        }
        const before = g.hooks.length;
        const remaining = g.hooks.filter((x) => !isAskFirstHandler(x));
        removed += before - remaining.length;
        if (remaining.length === 0 && before > 0)
            continue; // group existed only for us
        kept.push(remaining.length === before ? group : { ...g, hooks: remaining });
    }
    if (kept.length)
        h.PreToolUse = kept;
    else
        delete h.PreToolUse;
    if (Object.keys(h).length === 0)
        delete obj.hooks;
    return removed;
}
/** Merge our PreToolUse hook into a Claude Code settings.json or a Codex hooks.json. */
export function installHook(file, handler) {
    const obj = readJsonObject(file) ?? {};
    const bak = backup(file);
    const replaced = stripOurs(obj, file);
    const hooks = obj.hooks ?? {};
    const pre = hooks.PreToolUse ?? [];
    pre.push({ matcher: "*", hooks: [handler] });
    hooks.PreToolUse = pre;
    obj.hooks = hooks;
    writeJson(file, obj);
    return { file, backup: bak, replaced };
}
export function uninstallHook(file) {
    const obj = readJsonObject(file);
    if (obj === null)
        return { file, backup: null, removed: 0 };
    const probe = JSON.parse(JSON.stringify(obj));
    if (stripOurs(probe, file) === 0)
        return { file, backup: null, removed: 0 };
    const bak = backup(file);
    const removed = stripOurs(obj, file);
    writeJson(file, obj);
    return { file, backup: bak, removed };
}
/** Settings that would silently stop our hook from running. */
export function hookWarnings(agent) {
    const out = [];
    if (agent === "claude-code") {
        for (const f of [claudeSettingsPath(), path.join(claudeDir(), "settings.local.json")]) {
            try {
                const o = readJsonObject(f);
                if (o && o.disableAllHooks === true)
                    out.push(`${f} sets "disableAllHooks": true, so no hooks run.`);
            }
            catch {
                /* reported elsewhere */
            }
        }
    }
    else {
        try {
            const toml = fs.readFileSync(codexConfigPath(), "utf8");
            const features = /^\s*\[features\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(toml);
            if (features && /^\s*(?:hooks|codex_hooks)\s*=\s*false\b/m.test(features[1] ?? "")) {
                out.push(`${codexConfigPath()} turns hooks off ([features] hooks = false).`);
            }
        }
        catch {
            /* no config.toml */
        }
    }
    return out;
}
