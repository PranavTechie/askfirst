import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentName } from "./extract.js";
import { claudeDir, claudeSettingsPath, cliEntryPath, codexConfigPath, codexHome, codexHooksPath, toPosixish } from "./paths.js";

/**
 * Minimum versions that support `onFailure: "block"` on PreToolUse command hooks.
 * Claude Code: documented at code.claude.com/docs/en/hooks ("Requires Claude Code v2.1.295 or later").
 * Codex: added in openai/codex PR #62831, first released in rust-v0.173.0.
 */
export const ON_FAILURE_MIN: Record<AgentName, string> = {
  "claude-code": "2.1.295",
  codex: "0.173.0",
};

export const STATUS_MESSAGE = "AskFirst: checking action";

export interface HookHandler {
  type: "command";
  command: string;
  timeout: number;
  statusMessage: string;
  onFailure?: "block";
}

export interface AgentTarget {
  agent: AgentName;
  label: string;
  file: string;
  binary: string;
  configDir: string;
}

export function targets(): AgentTarget[] {
  return [
    { agent: "claude-code", label: "Claude Code", file: claudeSettingsPath(), binary: "claude", configDir: claudeDir() },
    { agent: "codex", label: "Codex", file: codexHooksPath(), binary: "codex", configDir: codexHome() },
  ];
}

export function detectVersion(binary: string): string | null {
  try {
    const r = spawnSync(binary, ["--version"], {
      encoding: "utf8",
      timeout: 15_000,
      shell: process.platform === "win32", // npm installs .cmd shims on Windows
      windowsHide: true,
    });
    if (r.status !== 0) return null;
    const m = /(\d+\.\d+\.\d+)/.exec(`${r.stdout ?? ""} ${r.stderr ?? ""}`);
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function supportsOnFailure(agent: AgentName, version: string | null): boolean {
  return version !== null && compareVersions(version, ON_FAILURE_MIN[agent]) >= 0;
}

/**
 * The hook command. `node` plus a double-quoted forward-slash path works in sh, bash,
 * Git Bash, cmd.exe and PowerShell alike (PowerShell only refuses a command that *starts*
 * with a quoted string).
 */
export function hookCommand(agent: AgentName, entry = cliEntryPath()): string {
  return `node "${toPosixish(entry)}" check --agent ${agent}`;
}

export function buildHandler(agent: AgentName, timeoutSeconds: number, onFailure: boolean, entry?: string): HookHandler {
  return {
    type: "command",
    command: hookCommand(agent, entry),
    timeout: timeoutSeconds,
    statusMessage: STATUS_MESSAGE,
    ...(onFailure ? { onFailure: "block" as const } : {}),
  };
}

export function isAskFirstHandler(h: unknown): boolean {
  if (!h || typeof h !== "object") return false;
  const o = h as Record<string, unknown>;
  if (typeof o.statusMessage === "string" && o.statusMessage.startsWith("AskFirst")) return true;
  return typeof o.command === "string" && /\bcheck --agent (?:claude-code|codex)\b/.test(o.command) && /askfirst/i.test(o.command);
}

class SettingsError extends Error {}
export { SettingsError };

function readJsonObject(file: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SettingsError(`cannot read ${file}: ${(e as Error).message}`);
  }
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("top level is not an object");
    return v as Record<string, unknown>;
  } catch (e) {
    throw new SettingsError(`${file} is not valid JSON (${(e as Error).message}). Fix it first; AskFirst did not change it.`);
  }
}

function backup(file: string): string | null {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = `${file}.askfirst-backup-${stamp}`;
  fs.copyFileSync(file, dest);
  return dest;
}

function writeJson(file: string, obj: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.askfirst-tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

/** Remove AskFirst handlers from hooks.PreToolUse. Returns how many were removed. */
function stripOurs(obj: Record<string, unknown>, file: string): number {
  const hooks = obj.hooks;
  if (hooks === undefined) return 0;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) throw new SettingsError(`${file}: "hooks" is not an object`);
  const h = hooks as Record<string, unknown>;
  const pre = h.PreToolUse;
  if (pre === undefined) return 0;
  if (!Array.isArray(pre)) throw new SettingsError(`${file}: "hooks.PreToolUse" is not an array`);
  let removed = 0;
  const kept: unknown[] = [];
  for (const group of pre) {
    const g = group as Record<string, unknown>;
    if (!g || typeof g !== "object" || !Array.isArray(g.hooks)) {
      kept.push(group);
      continue;
    }
    const before = g.hooks.length;
    const remaining = g.hooks.filter((x) => !isAskFirstHandler(x));
    removed += before - remaining.length;
    if (remaining.length === 0 && before > 0) continue; // group existed only for us
    kept.push(remaining.length === before ? group : { ...g, hooks: remaining });
  }
  if (kept.length) h.PreToolUse = kept;
  else delete h.PreToolUse;
  if (Object.keys(h).length === 0) delete obj.hooks;
  return removed;
}

export interface InstallResult {
  file: string;
  backup: string | null;
  replaced: number;
}

/** Merge our PreToolUse hook into a Claude Code settings.json or a Codex hooks.json. */
export function installHook(file: string, handler: HookHandler): InstallResult {
  const obj = readJsonObject(file) ?? {};
  const bak = backup(file);
  const replaced = stripOurs(obj, file);
  const hooks = (obj.hooks as Record<string, unknown> | undefined) ?? {};
  const pre = (hooks.PreToolUse as unknown[] | undefined) ?? [];
  pre.push({ matcher: "*", hooks: [handler] });
  hooks.PreToolUse = pre;
  obj.hooks = hooks;
  writeJson(file, obj);
  return { file, backup: bak, replaced };
}

export interface UninstallResult {
  file: string;
  backup: string | null;
  removed: number;
}

export function uninstallHook(file: string): UninstallResult {
  const obj = readJsonObject(file);
  if (obj === null) return { file, backup: null, removed: 0 };
  const probe = JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
  if (stripOurs(probe, file) === 0) return { file, backup: null, removed: 0 };
  const bak = backup(file);
  const removed = stripOurs(obj, file);
  writeJson(file, obj);
  return { file, backup: bak, removed };
}

/** Settings that would silently stop our hook from running. */
export function hookWarnings(agent: AgentName): string[] {
  const out: string[] = [];
  if (agent === "claude-code") {
    for (const f of [claudeSettingsPath(), path.join(claudeDir(), "settings.local.json")]) {
      try {
        const o = readJsonObject(f);
        if (o && o.disableAllHooks === true) out.push(`${f} sets "disableAllHooks": true, so no hooks run.`);
      } catch {
        /* reported elsewhere */
      }
    }
  } else {
    try {
      const toml = fs.readFileSync(codexConfigPath(), "utf8");
      const features = /^\s*\[features\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(toml);
      if (features && /^\s*(?:hooks|codex_hooks)\s*=\s*false\b/m.test(features[1] ?? "")) {
        out.push(`${codexConfigPath()} turns hooks off ([features] hooks = false).`);
      }
    } catch {
      /* no config.toml */
    }
  }
  return out;
}
