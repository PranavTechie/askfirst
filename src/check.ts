import crypto from "node:crypto";
import { ConfigError, defaultConfig, effectiveApprovalSeconds, loadConfig, notifierSecrets, type Config } from "./config.js";
import { extract, type AgentName, type HookPayload } from "./extract.js";
import { appendLog, type LogEntry, type LoggedDecision } from "./log.js";
import { createNotifier } from "./notify/index.js";
import { cliEntryPath, packageRoot } from "./paths.js";
import { redact, truncate } from "./redact.js";
import { compileRules, evaluate, RuleError, type RuleMatch } from "./rules.js";

/** Exit code 2 blocks the tool call in both Claude Code and Codex; stderr becomes the reason. */
export const EXIT_BLOCK = 2;
export const EXIT_PASS = 0;

export interface CheckIO {
  stdin: () => Promise<string>;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
}

export function readStdin(timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    if (process.stdin.isTTY) {
      reject(new Error("`askfirst check` is the hook itself and expects the agent's JSON on stdin. Use `askfirst test` to try a command."));
      return;
    }
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => reject(new Error("timed out reading hook input from stdin")), timeoutMs);
    process.stdin.on("data", (c: Buffer) => chunks.push(c));
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

export function describeMatches(matches: RuleMatch[]): string[] {
  const out: string[] = [];
  for (const m of matches) {
    const where = m.source === "command" ? "" : ` [in ${m.source}]`;
    const line = `${m.description}${where}`;
    if (!out.includes(line)) out.push(line);
  }
  return out;
}

function protectedPaths(): string[] {
  return [packageRoot(), cliEntryPath()];
}

interface Evaluated {
  matches: RuleMatch[];
  warning?: string;
  cfg: Config;
}

/** Evaluate with the user's config; if it is broken, fall back to the default rules and warn. */
export function evaluatePayload(agent: AgentName, payload: HookPayload): Evaluated & ReturnType<typeof extract> {
  let cfg: Config;
  let warning: string | undefined;
  try {
    cfg = loadConfig();
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    cfg = defaultConfig();
    warning = `AskFirst config error (${e.message}). Using default rules; matched actions are blocked until the config is fixed.`;
  }
  const ex = extract(agent, payload);
  let compiled;
  try {
    compiled = compileRules(cfg.rules, protectedPaths(), { guardDesktopInput: cfg.notifier?.provider === "desktop" });
  } catch (e) {
    if (!(e instanceof RuleError)) throw e;
    warning = `AskFirst rule error (${e.message}). Using default rules; matched actions are blocked until the config is fixed.`;
    cfg = { ...cfg, notifier: null, rules: defaultConfig().rules };
    compiled = compileRules(cfg.rules, protectedPaths(), { guardDesktopInput: cfg.notifier?.provider === "desktop" });
  }
  if (warning) cfg = { ...cfg, notifier: null };
  return { ...ex, matches: evaluate(ex.actions, compiled), warning, cfg };
}

export async function runCheck(agent: AgentName, io: CheckIO): Promise<number> {
  const raw = await io.stdin();
  let payload: HookPayload;
  try {
    payload = JSON.parse(raw) as HookPayload;
  } catch {
    io.stderr("AskFirst could not parse the hook input, so the action was blocked.");
    return EXIT_BLOCK;
  }
  if (payload.hook_event_name !== undefined && payload.hook_event_name !== "PreToolUse") return EXIT_PASS;

  const ev = evaluatePayload(agent, payload);
  if (ev.matches.length === 0) {
    if (ev.warning) io.stdout(JSON.stringify({ systemMessage: ev.warning }));
    return EXIT_PASS;
  }

  const cfg = ev.cfg;
  const secrets = notifierSecrets(cfg.notifier);
  const channel = cfg.notifier?.provider === "desktop" ? "the desktop popup" : "Telegram";
  const reasons = describeMatches(ev.matches);
  const summary = ev.summary.map((l) => truncate(redact(l, secrets), 700));
  const cwd = redact(ev.cwd, secrets);
  const id = crypto.randomBytes(6).toString("hex");
  const started = Date.now();

  const log = (decision: LoggedDecision, allowed: boolean, detail?: string) => {
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      id,
      agent,
      tool: ev.tool,
      cwd,
      summary,
      rules: [...new Set(ev.matches.map((m) => m.ruleId))],
      decision,
      allowed,
      ...(detail ? { detail: redact(detail, secrets) } : {}),
      waitedMs: Date.now() - started,
    };
    try {
      appendLog(entry);
    } catch (e) {
      io.stderr(`AskFirst could not write its log: ${(e as Error).message}`);
    }
  };

  const block = (why: string): number => {
    io.stderr(
      `Blocked by AskFirst: ${why}\nMatched: ${reasons.join("; ")}\n` +
        "Do not retry this action or try to achieve it another way. Ask the user how to proceed.",
    );
    return EXIT_BLOCK;
  };

  if (!cfg.notifier) {
    const detail = ev.warning ?? "No notifier configured. Run `askfirst init`.";
    log("not-configured", false, detail);
    return block(detail);
  }

  const waitSeconds = effectiveApprovalSeconds(cfg);
  // Last-resort watchdog: never let the agent's own hook timeout fire first.
  const watchdogMs = Math.max(5_000, (cfg.hookTimeoutSeconds - 10) * 1000);
  const watchdog = setTimeout(() => {
    log("error", false, "watchdog fired before a decision was reached");
    io.stderr("Blocked by AskFirst: approval did not finish in time.");
    process.exit(EXIT_BLOCK);
  }, watchdogMs);
  watchdog.unref();

  try {
    const notifier = createNotifier(cfg.notifier);
    const result = await notifier.requestApproval({
      id,
      agent,
      tool: ev.tool,
      cwd,
      summary,
      reasons,
      expiresAt: started + waitSeconds * 1000,
    });
    clearTimeout(watchdog);
    if (result.decision === "approved") {
      log("approved", true, result.by ? `approved via ${cfg.notifier.provider === "desktop" ? result.by : `Telegram user ${result.by}`}` : undefined);
      // No output: the agent's own permission system still decides as usual.
      return EXIT_PASS;
    }
    if (result.decision === "rejected") {
      log("rejected", false, result.by ? `rejected via ${cfg.notifier.provider === "desktop" ? result.by : `Telegram user ${result.by}`}` : undefined);
      return block(`the user rejected this action in ${channel}.`);
    }
    log("timeout", false, `no answer within ${waitSeconds}s`);
    return block(`no approval arrived within ${waitSeconds} seconds.`);
  } catch (e) {
    clearTimeout(watchdog);
    const msg = redact((e as Error).message ?? String(e), secrets);
    log("error", false, msg);
    return block(`could not get approval (${msg}).`);
  }
}
