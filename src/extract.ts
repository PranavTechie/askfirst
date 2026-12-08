import path from "node:path";
import os from "node:os";
import type { Action } from "./rules.js";
import { analyzeCommand } from "./analyze.js";
import type { Dialect } from "./shellparse.js";
import { stripHeredocs } from "./redact.js";

export type AgentName = "claude-code" | "codex";

export interface HookPayload {
  tool_name?: unknown;
  tool_input?: unknown;
  cwd?: unknown;
  session_id?: unknown;
  hook_event_name?: unknown;
  tool_use_id?: unknown;
}

export interface Extracted {
  tool: string;
  cwd: string;
  actions: Action[];
  /** Lines describing the action for a human. Not yet redacted. Never contains file contents. */
  summary: string[];
}

// Argument names whose values are file contents or large text bodies. Never shown.
const CONTENT_KEYS = /^(?:content|contents|text|body|data|file_text|new_string|old_string|new_str|old_str|patch|diff|source|code|edits|cell|new_source|payload|blob|bytes|base64)$/i;

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function normPath(p: string, cwd: string): string {
  let q = p;
  if (q === "~" || q.startsWith("~/") || q.startsWith("~\\")) q = path.join(os.homedir(), q.slice(1));
  const abs = path.isAbsolute(q) ? q : path.resolve(cwd, q);
  return abs.replace(/\\/g, "/");
}

/** Quote one argv element for a POSIX shell. */
function shQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
}

function dialectsFor(agent: AgentName, tool: string): Dialect[] {
  if (tool === "PowerShell") return ["powershell"];
  // Codex runs shell commands through PowerShell on Windows in many setups; check both readings.
  if (agent === "codex" && process.platform === "win32") return ["bash", "powershell"];
  return ["bash"];
}

/** A short, content-free description of MCP / unknown tool arguments. */
export function describeArgs(input: unknown, depth = 0): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return JSON.stringify(input.length > 200 ? `${input.slice(0, 200)}…` : input);
  if (typeof input === "number" || typeof input === "boolean") return String(input);
  if (Array.isArray(input)) {
    if (depth > 2) return `[${input.length} items]`;
    return `[${input.slice(0, 5).map((v) => describeArgs(v, depth + 1)).join(", ")}${input.length > 5 ? ", …" : ""}]`;
  }
  if (typeof input === "object") {
    if (depth > 2) return "{…}";
    const parts: string[] = [];
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (CONTENT_KEYS.test(k)) {
        parts.push(`${k}: [omitted]`);
      } else {
        parts.push(`${k}: ${describeArgs(v, depth + 1)}`);
      }
    }
    return `{${parts.join(", ")}}`;
  }
  return "";
}

/** Text that rules see for MCP calls: tool name plus all string argument values (including contents, never sent). */
function flattenForMatching(input: unknown, acc: string[] = [], depth = 0): string[] {
  if (depth > 6) return acc;
  if (typeof input === "string") acc.push(input);
  else if (typeof input === "number" || typeof input === "boolean") acc.push(String(input));
  else if (Array.isArray(input)) input.forEach((v) => flattenForMatching(v, acc, depth + 1));
  else if (input && typeof input === "object") {
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      acc.push(`${k}:`);
      flattenForMatching(v, acc, depth + 1);
    }
  }
  return acc;
}

/** Paths touched by a Codex apply_patch body. */
export function patchPaths(patch: string): Array<{ op: string; path: string }> {
  const out: Array<{ op: string; path: string }> = [];
  const re = /^\*\*\* (Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm;
  for (const m of patch.matchAll(re)) out.push({ op: m[1]!, path: m[2]! });
  return out;
}

export function extract(agent: AgentName, payload: HookPayload, opts: { scanScripts?: boolean } = {}): Extracted {
  const tool = str(payload.tool_name) ?? "unknown";
  const cwd = str(payload.cwd) ?? process.cwd();
  const input = (payload.tool_input ?? {}) as Record<string, unknown>;
  const scanScripts = opts.scanScripts !== false;
  const actions: Action[] = [];
  const summary: string[] = [];

  const shellCommand = (): string | undefined => {
    const c = input.command;
    if (typeof c === "string") return c;
    // argv arrays (e.g. ["bash", "-lc", "..."]) keep their word boundaries.
    if (Array.isArray(c)) return c.map((x) => shQuote(String(x))).join(" ");
    return undefined;
  };

  if (tool === "Bash" || tool === "PowerShell" || tool === "shell" || tool === "local_shell" || tool === "exec_command") {
    const command = shellCommand() ?? str(input.cmd) ?? "";
    const r = scanScripts
      ? analyzeCommand(command, Array.isArray(input.command) ? ["bash"] : dialectsFor(agent, tool), cwd)
      : { actions: [{ kind: "code" as const, text: command, source: "command" }], scripts: [] as string[] };
    actions.push(...r.actions);
    summary.push(`Command: ${stripHeredocs(command)}`);
    for (const s of r.scripts) summary.push(`Runs ${s} (contents scanned, not sent)`);
  } else if (tool === "apply_patch") {
    const patch = shellCommand() ?? str(input.patch) ?? str(input.input) ?? "";
    const files = patchPaths(patch);
    for (const f of files) {
      const p = normPath(f.path, cwd);
      actions.push({ kind: "file_write", text: p, source: `${f.op.toLowerCase()} ${p}` });
      summary.push(`${f.op}: ${p}`);
    }
    if (!files.length) summary.push("Patch (no file headers found)");
  } else if (tool === "Read" || tool === "NotebookRead") {
    const p = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
    if (p) {
      const abs = normPath(p, cwd);
      actions.push({ kind: "file_read", text: abs, source: `read ${abs}` });
      summary.push(`Read file: ${abs}`);
    }
  } else if (tool === "Grep") {
    const p = normPath(str(input.path) ?? ".", cwd);
    const glob = str(input.glob);
    const text = glob ? `${p} ${glob}` : p;
    actions.push({ kind: "file_read", text, source: `grep ${text}` });
    summary.push(`Search file contents in: ${p}${glob ? ` (glob ${glob})` : ""}`);
  } else if (tool === "Write" || tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit") {
    const p = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
    if (p) {
      const abs = normPath(p, cwd);
      actions.push({ kind: "file_write", text: abs, source: `${tool.toLowerCase()} ${abs}` });
      summary.push(`${tool} file: ${abs} (contents not sent)`);
    }
  } else if (tool.startsWith("mcp__")) {
    const flat = flattenForMatching(input).join(" ");
    actions.push({ kind: "mcp", text: `${tool} ${flat}`, source: `MCP ${tool}` });
    summary.push(`MCP tool: ${tool}`);
    summary.push(`Arguments: ${describeArgs(input)}`);
  } else if (tool === "WebFetch") {
    const url = str(input.url) ?? "";
    actions.push({ kind: "other", text: url, source: `fetch ${url}` });
    summary.push(`Fetch URL: ${url}`);
  }
  // Every other tool (Glob, Task, TodoWrite, WebSearch, Codex function tools, ...) produces
  // no actions and passes silently.

  return { tool, cwd, actions, summary };
}
