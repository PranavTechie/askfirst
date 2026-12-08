import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
/** Directory that holds AskFirst's config, log and runtime state. */
export function askfirstHome() {
    const override = process.env.ASKFIRST_HOME;
    if (override && override.trim())
        return path.resolve(override);
    return path.join(os.homedir(), ".askfirst");
}
export const configPath = () => path.join(askfirstHome(), "config.json");
export const logPath = () => path.join(askfirstHome(), "log.jsonl");
export const pendingDir = () => path.join(askfirstHome(), "pending");
export const pollerLockPath = () => path.join(askfirstHome(), "poller.lock");
export const telegramStatePath = () => path.join(askfirstHome(), "telegram-state.json");
/** Claude Code user settings directory. Claude Code honours CLAUDE_CONFIG_DIR. */
export function claudeDir() {
    const override = process.env.CLAUDE_CONFIG_DIR;
    if (override && override.trim())
        return path.resolve(override);
    return path.join(os.homedir(), ".claude");
}
export const claudeSettingsPath = () => path.join(claudeDir(), "settings.json");
/** Codex home. Codex honours CODEX_HOME, default ~/.codex (also on Windows: %USERPROFILE%\.codex). */
export function codexHome() {
    const override = process.env.CODEX_HOME;
    if (override && override.trim())
        return path.resolve(override);
    return path.join(os.homedir(), ".codex");
}
export const codexHooksPath = () => path.join(codexHome(), "hooks.json");
export const codexConfigPath = () => path.join(codexHome(), "config.toml");
/** Absolute path of the compiled CLI entry point (dist/src/cli.js). */
export function cliEntryPath() {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return path.join(here, "cli.js");
}
/** Root of the installed AskFirst package (two levels above dist/src). */
export function packageRoot() {
    return path.resolve(path.dirname(cliEntryPath()), "..", "..");
}
/** Forward-slash form, safe to embed in bash, sh, cmd and PowerShell command strings. */
export function toPosixish(p) {
    return p.replace(/\\/g, "/");
}
