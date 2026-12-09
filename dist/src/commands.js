import fs from "node:fs";
import readline from "node:readline/promises";
import { describeMatches, evaluatePayload } from "./check.js";
import { ConfigError, DEFAULT_APPROVAL_TIMEOUT, HOOK_TIMEOUT_MARGIN, defaultConfig, effectiveApprovalSeconds, loadConfig, notifierSecrets, saveConfig, } from "./config.js";
import { ON_FAILURE_MIN, buildHandler, detectVersion, hookWarnings, installHook, supportsOnFailure, targets, uninstallHook, } from "./install.js";
import { readLog } from "./log.js";
import { DesktopNotifier } from "./notify/desktop.js";
import { agentLabel, TelegramNotifier } from "./notify/telegram.js";
import { askfirstHome, cliEntryPath, configPath } from "./paths.js";
import { redact } from "./redact.js";
function parseAgents(v) {
    if (!v)
        return null;
    const out = [];
    for (const raw of v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
        if (raw === "claude" || raw === "claude-code")
            out.push("claude-code");
        else if (raw === "codex")
            out.push("codex");
        else
            throw new Error(`Unknown agent "${raw}". Use claude, codex or claude,codex.`);
    }
    return [...new Set(out)];
}
async function ask(rl, q, def) {
    const a = (await rl.question(def ? `${q} [${def}]: ` : `${q}: `)).trim();
    return a || def || "";
}
async function setupTelegram(rl, opts, existing, out) {
    const existingTg = existing?.notifier?.provider === "telegram" ? existing.notifier.telegram : undefined;
    // 1. Telegram bot token
    let token = opts.token ?? process.env.ASKFIRST_TELEGRAM_BOT_TOKEN ?? "";
    if (!token && rl) {
        out("Create a bot with @BotFather on Telegram (/newbot) and paste its token.");
        out("Use a bot that is dedicated to AskFirst: it must not have a webhook or another program reading its updates.");
        token = await ask(rl, "Bot token", (existingTg?.botToken) ? "keep existing" : undefined);
        if (token === "keep existing")
            token = existingTg.botToken;
    }
    if (!token) {
        out("No bot token. Pass --token or set ASKFIRST_TELEGRAM_BOT_TOKEN.");
        return null;
    }
    let tg = new TelegramNotifier({ botToken: token, chatId: "0" });
    let botName;
    try {
        botName = await tg.verify();
    }
    catch (e) {
        out(`Bot check failed: ${e.message}`);
        return null;
    }
    out(`Bot OK: ${botName}`);
    // 2. Chat ID
    let chatId = opts.chatId ?? process.env.ASKFIRST_TELEGRAM_CHAT_ID ?? "";
    if (!chatId && rl) {
        const def = existingTg?.chatId;
        out(`Enter your chat ID, or leave it empty and AskFirst will detect it: send any message to ${botName} first.`);
        chatId = await ask(rl, "Chat ID", def);
        if (!chatId) {
            await ask(rl, `Send a message to ${botName} in Telegram now, then press Enter`);
            const chats = await tg.recentChats();
            if (chats.length === 0) {
                out("No messages found. Send /start to the bot and run init again.");
                return null;
            }
            if (chats.length === 1) {
                chatId = chats[0].id;
                out(`Found chat ${chatId} (${chats[0].label}).`);
            }
            else {
                chats.forEach((c, i) => out(`  ${i + 1}) ${c.id}  ${c.label}`));
                const pick = Number(await ask(rl, "Which one", "1"));
                const chosen = chats[pick - 1];
                if (!chosen) {
                    out("Invalid choice.");
                    return null;
                }
                chatId = chosen.id;
            }
        }
    }
    if (!/^-?\d+$/.test(chatId)) {
        out("A numeric chat ID is required (pass --chat-id).");
        return null;
    }
    // 3. Test message. Hooks are only installed if this works.
    tg = new TelegramNotifier({ botToken: token, chatId });
    try {
        await tg.sendTest("✅ AskFirst is connected. Approval requests from your coding agents will appear in this chat.");
    }
    catch (e) {
        out(`Could not send the test message: ${e.message}`);
        out("Make sure you have pressed Start in the chat with the bot (or added it to the group). Nothing was installed.");
        return null;
    }
    out("Test message sent. Check Telegram.");
    return { provider: "telegram", telegram: { botToken: token, chatId, ...(existingTg?.apiBase ? { apiBase: existingTg.apiBase } : {}) } };
}
async function setupDesktop(out) {
    const d = new DesktopNotifier();
    try {
        out(`Desktop popup: ${await d.verify()}`);
    }
    catch (e) {
        out(`Desktop popups are not available: ${e.message}`);
        return null;
    }
    out("A test popup is opening now. Press Approve in it to continue.");
    try {
        await d.sendTest("AskFirst is set up to ask you here before risky agent actions.");
    }
    catch (e) {
        out(`Test popup failed: ${e.message}. Nothing was installed.`);
        return null;
    }
    out("Test popup approved.");
    return { provider: "desktop" };
}
export async function cmdInit(opts, out) {
    let existing = null;
    try {
        existing = fs.existsSync(configPath()) ? loadConfig() : null;
    }
    catch (e) {
        if (e instanceof ConfigError) {
            out(`Existing config is invalid (${e.message}). Fix or delete it, then run init again.`);
            return 1;
        }
        throw e;
    }
    const interactive = process.stdin.isTTY === true;
    const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
    try {
        // 1. Approval channel
        let provider = (opts.provider ?? "").trim().toLowerCase();
        if (!provider) {
            const def = opts.token || process.env.ASKFIRST_TELEGRAM_BOT_TOKEN ? "telegram" : existing?.notifier?.provider ?? "telegram";
            provider = rl ? (await ask(rl, "Where should approvals be asked: telegram or desktop (popup on this computer)?", def)).toLowerCase() : def;
        }
        if (provider !== "telegram" && provider !== "desktop") {
            out(`Unknown provider "${provider}". Use telegram or desktop.`);
            return 1;
        }
        const notifier = provider === "desktop" ? await setupDesktop(out) : await setupTelegram(rl, opts, existing, out);
        if (!notifier)
            return 1;
        // 4. Save config
        const approval = opts.timeout ? Number(opts.timeout) : existing?.approvalTimeoutSeconds ?? DEFAULT_APPROVAL_TIMEOUT;
        if (!Number.isFinite(approval) || approval < 10 || approval > 3000) {
            out("--timeout must be between 10 and 3000 seconds.");
            return 1;
        }
        const base = existing && !opts.resetRules ? existing : defaultConfig();
        const cfg = {
            ...base,
            approvalTimeoutSeconds: approval,
            hookTimeoutSeconds: approval + HOOK_TIMEOUT_MARGIN,
            notifier,
        };
        saveConfig(cfg);
        out(`Saved ${configPath()} (approval wait ${approval}s, hook timeout ${cfg.hookTimeoutSeconds}s).`);
        // 5. Install hooks
        const wanted = parseAgents(opts.agents);
        const selected = targets().filter((t) => (wanted ? wanted.includes(t.agent) : fs.existsSync(t.configDir) || detectVersion(t.binary) !== null));
        if (selected.length === 0) {
            out("Neither Claude Code (~/.claude) nor Codex (~/.codex) was found. Run `askfirst init --agents claude,codex` to install anyway.");
            return 1;
        }
        const entry = cliEntryPath();
        if (/[\\/]_npx[\\/]/.test(entry)) {
            out("WARNING: AskFirst is running from the npx cache. That folder can be deleted at any time, which breaks the hook.");
            out("         Install it globally first: npm install -g https://github.com/PranavTechie/askfirst/archive/refs/heads/main.tar.gz");
        }
        let ok = true;
        for (const t of selected)
            ok = installFor(t, cfg, out) && ok;
        out("");
        out(`Done. Try it: askfirst test "rm -rf build"`);
        return ok ? 0 : 1;
    }
    finally {
        rl?.close();
    }
}
function installFor(t, cfg, out) {
    const version = detectVersion(t.binary);
    const onFailure = supportsOnFailure(t.agent, version);
    out("");
    out(`${t.label}: ${version ? `version ${version}` : "version unknown (not on PATH)"}`);
    try {
        const r = installHook(t.file, buildHandler(t.agent, cfg.hookTimeoutSeconds, onFailure));
        out(`  Installed PreToolUse hook in ${t.file}${r.replaced ? " (replaced previous AskFirst hook)" : ""}`);
        if (r.backup)
            out(`  Backup: ${r.backup}`);
    }
    catch (e) {
        out(`  FAILED: ${e.message}`);
        return false;
    }
    if (onFailure) {
        out(`  onFailure: "block" set, so a crashed or timed-out hook blocks the action.`);
    }
    else {
        out(`  WARNING: onFailure "block" needs ${t.label} ${ON_FAILURE_MIN[t.agent]}+${version ? `, you have ${version}` : " and the version could not be detected"}.`);
        out(`  AskFirst blocks on every error it can catch, but if the hook process itself cannot start or is killed,`);
        out(`  ${t.label} will let the action run. Upgrade ${t.label} and run \`askfirst init\` again.`);
    }
    for (const w of hookWarnings(t.agent))
        out(`  WARNING: ${w}`);
    if (t.agent === "codex") {
        out("  IMPORTANT: Codex skips new hooks until you trust them. Start Codex, open /hooks,");
        out("  review the AskFirst hook and trust it. Until then Codex is NOT protected.");
    }
    else {
        out("  Start a new Claude Code session so the hook is loaded. Check it with /hooks.");
    }
    return true;
}
export function cmdUninstall(opts, out) {
    const wanted = parseAgents(opts.agents);
    let ok = true;
    for (const t of targets()) {
        if (wanted && !wanted.includes(t.agent))
            continue;
        try {
            const r = uninstallHook(t.file);
            if (r.removed) {
                out(`${t.label}: removed ${r.removed} AskFirst hook(s) from ${t.file}`);
                if (r.backup)
                    out(`  Backup: ${r.backup}`);
            }
            else {
                out(`${t.label}: no AskFirst hook in ${t.file}`);
            }
        }
        catch (e) {
            ok = false;
            out(`${t.label}: FAILED: ${e.message}`);
        }
    }
    if (opts.purge) {
        fs.rmSync(askfirstHome(), { recursive: true, force: true });
        out(`Deleted ${askfirstHome()} (config, log, state).`);
    }
    else {
        out(`Config and log kept in ${askfirstHome()}. Use --purge to delete them.`);
    }
    return ok ? 0 : 1;
}
export function cmdTest(command, opts, out) {
    const agent = opts.agent === "codex" ? "codex" : "claude-code";
    const cwd = opts.cwd ?? process.cwd();
    let tool;
    let input;
    if (opts.tool) {
        tool = opts.tool;
        input = opts.input ? JSON.parse(opts.input) : {};
    }
    else if (opts.read) {
        tool = "Read";
        input = { file_path: opts.read };
    }
    else if (opts.write) {
        tool = agent === "codex" ? "apply_patch" : "Write";
        input = agent === "codex" ? { command: `*** Begin Patch\n*** Update File: ${opts.write}\n*** End Patch` } : { file_path: opts.write, content: "" };
    }
    else if (opts.mcp) {
        tool = opts.mcp.startsWith("mcp__") ? opts.mcp : `mcp__${opts.mcp}`;
        input = opts.args ? JSON.parse(opts.args) : {};
    }
    else {
        if (!command.length) {
            out('Usage: askfirst test "<command>"   (or --read/--write/--mcp/--tool, see --help)');
            return 1;
        }
        tool = "Bash";
        input = { command: command.join(" ") };
    }
    const ev = evaluatePayload(agent, { tool_name: tool, tool_input: input, cwd, hook_event_name: "PreToolUse" });
    if (ev.warning)
        out(`WARNING: ${ev.warning}`);
    const secrets = notifierSecrets(ev.cfg.notifier);
    out(`Agent: ${agentLabel(agent)}   Tool: ${tool}`);
    for (const l of ev.summary)
        out(`  ${redact(l, secrets)}`);
    if (!ev.matches.length) {
        out("Result: PASS (no rule matched; the agent's own permission system decides as usual)");
        return 0;
    }
    out(`Result: WOULD ASK ${ev.cfg.notifier?.provider === "desktop" ? "in a desktop popup" : "on Telegram"}`);
    for (const r of describeMatches(ev.matches))
        out(`  - ${r}`);
    out(`Rules: ${[...new Set(ev.matches.map((m) => m.ruleId))].join(", ")}`);
    out(`Wait: up to ${effectiveApprovalSeconds(ev.cfg)}s, then blocked.`);
    return 0;
}
export function cmdLog(opts, out) {
    const n = Math.max(1, Math.min(1000, Number(opts.n ?? 20) || 20));
    const entries = readLog(n);
    if (!entries.length) {
        out("No decisions logged yet.");
        return 0;
    }
    for (const e of entries) {
        if (opts.json) {
            out(JSON.stringify(e));
            continue;
        }
        const when = new Date(e.ts).toLocaleString();
        const verdict = e.allowed ? "ALLOWED " : "BLOCKED ";
        out(`${when}  ${verdict} ${e.decision.padEnd(14)} ${agentLabel(e.agent)} ${e.tool}  [${e.rules.join(", ")}]`);
        for (const l of e.summary.slice(0, 3))
            out(`    ${l.length > 160 ? `${l.slice(0, 160)}…` : l}`);
        if (e.detail)
            out(`    (${e.detail})`);
    }
    return 0;
}
