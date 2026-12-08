import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Directory that holds AskFirst's config, log and runtime state. */
export function askfirstHome(): string {
  const override = process.env.ASKFIRST_HOME;
  if (override && override.trim()) return path.resolve(override);
  return path.join(os.homedir(), ".askfirst");
}

export const configPath = (): string => path.join(askfirstHome(), "config.json");
export const logPath = (): string => path.join(askfirstHome(), "log.jsonl");
export const pendingDir = (): string => path.join(askfirstHome(), "pending");
export const pollerLockPath = (): string => path.join(askfirstHome(), "poller.lock");
export const telegramStatePath = (): string => path.join(askfirstHome(), "telegram-state.json");

/** Claude Code user settings directory. Claude Code honours CLAUDE_CONFIG_DIR. */
export function claudeDir(): string {
  const override = process.env.CLAUDE_CONFIG_DIR;
  if (override && override.trim()) return path.resolve(override);
  return path.join(os.homedir(), ".claude");
}
export const claudeSettingsPath = (): string => path.join(claudeDir(), "settings.json");

/** Codex home. Codex honours CODEX_HOME, default ~/.codex (also on Windows: %USERPROFILE%\.codex). */
export function codexHome(): string {
  const override = process.env.CODEX_HOME;
  if (override && override.trim()) return path.resolve(override);
  return path.join(os.homedir(), ".codex");
}
export const codexHooksPath = (): string => path.join(codexHome(), "hooks.json");
export const codexConfigPath = (): string => path.join(codexHome(), "config.toml");

/** Absolute path of the compiled CLI entry point (dist/src/cli.js). */
export function cliEntryPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "cli.js");
}

/** Root of the installed AskFirst package (two levels above dist/src). */
export function packageRoot(): string {
  return path.resolve(path.dirname(cliEntryPath()), "..", "..");
}

/** Forward-slash form, safe to embed in bash, sh, cmd and PowerShell command strings. */
export function toPosixish(p: string): string {
  return p.replace(/\\/g, "/");
}
