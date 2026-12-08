import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pendingDir, pollerLockPath, telegramStatePath } from "../paths.js";
import { redact, truncate } from "../redact.js";
/**
 * Telegram provider.
 *
 * Telegram allows only one getUpdates consumer per bot at a time, but several hook
 * processes can be waiting at once (two agents, or parallel tool calls). So:
 *  - every waiting process writes a pending record to ~/.askfirst/pending/<id>.json
 *  - exactly one process (holder of ~/.askfirst/poller.lock) calls getUpdates and
 *    writes the decision for whichever request a button press belongs to
 *  - every process watches for its own <id>.decision file
 *  - when the holder finishes, another waiter takes the lock over
 * A button press is accepted only if it comes from the configured chat, carries the
 * request's random nonce, is attached to that request's own message, and arrives
 * before the request expires.
 */
const DEFAULT_API = "https://api.telegram.org";
const LOCK_STALE_MS = 45_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;
export class TelegramError extends Error {
    errorCode;
    constructor(message, errorCode) {
        super(message);
        this.errorCode = errorCode;
    }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (e) {
        return e.code === "EPERM";
    }
}
function readJson(p) {
    try {
        return JSON.parse(fs.readFileSync(p, "utf8"));
    }
    catch {
        return null;
    }
}
export function agentLabel(agent) {
    if (agent === "claude-code")
        return "Claude Code";
    if (agent === "codex")
        return "Codex";
    return agent;
}
export function formatRequest(req) {
    const expires = new Date(req.expiresAt);
    const mins = Math.max(1, Math.round((req.expiresAt - Date.now()) / 60000));
    const lines = [
        "⚠️ AskFirst: approval needed",
        "",
        `Agent: ${agentLabel(req.agent)}`,
        `Tool: ${req.tool}`,
        `Folder: ${req.cwd}`,
        `Why: ${req.reasons.join("; ")}`,
        "",
        ...req.summary,
        "",
        `Request ${req.id} · auto-reject at ${expires.toLocaleTimeString()} (~${mins} min)`,
    ];
    return truncate(lines.join("\n"), 3800);
}
export class TelegramNotifier {
    s;
    name = "telegram";
    api;
    lockHeld = false;
    offset;
    constructor(s) {
        this.s = s;
        this.api = (s.apiBase || DEFAULT_API).replace(/\/+$/, "");
    }
    clean(msg) {
        return redact(msg, [this.s.botToken]);
    }
    async call(method, body, timeoutMs = 15_000) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        let res;
        try {
            res = await fetch(`${this.api}/bot${this.s.botToken}/${method}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
                signal: ctrl.signal,
            });
        }
        catch (e) {
            const err = e;
            const detail = err.name === "AbortError" ? "request timed out" : `${err.message}${err.cause?.code ? ` (${err.cause.code})` : ""}`;
            throw new TelegramError(this.clean(`Telegram ${method} failed: ${detail}`));
        }
        finally {
            clearTimeout(timer);
        }
        let json;
        try {
            json = (await res.json());
        }
        catch {
            throw new TelegramError(this.clean(`Telegram ${method} failed: HTTP ${res.status} with non-JSON body`), res.status);
        }
        if (!json.ok) {
            throw new TelegramError(this.clean(`Telegram ${method} failed: ${json.description ?? `HTTP ${res.status}`}`), json.error_code ?? res.status);
        }
        return json.result;
    }
    async verify() {
        const me = await this.call("getMe", {});
        const hook = await this.call("getWebhookInfo", {});
        if (hook.url) {
            throw new TelegramError("This bot has a webhook set, so AskFirst cannot receive button presses with getUpdates. " +
                "Create a separate bot for AskFirst with @BotFather (recommended), or remove the webhook yourself.");
        }
        return me.username ? `@${me.username}` : me.first_name ?? "bot";
    }
    async sendTest(text) {
        await this.call("sendMessage", { chat_id: this.s.chatId, text, disable_web_page_preview: true });
    }
    /** Chats that recently messaged the bot. Used by `askfirst init` to find the chat ID. */
    async recentChats() {
        const updates = await this.call("getUpdates", { timeout: 0, allowed_updates: ["message"] });
        const chats = new Map();
        for (const u of updates) {
            const m = u.message;
            if (!m)
                continue;
            const c = m.chat;
            chats.set(String(c.id), `${c.type ?? "chat"} ${c.title ?? c.username ?? c.first_name ?? ""}`.trim());
        }
        return [...chats].map(([id, label]) => ({ id, label }));
    }
    async requestApproval(req) {
        const dir = pendingDir();
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const nonce = crypto.randomBytes(8).toString("hex");
        const text = formatRequest(req);
        const msg = await this.call("sendMessage", {
            chat_id: this.s.chatId,
            text,
            disable_web_page_preview: true,
            reply_markup: {
                inline_keyboard: [[
                        { text: "✅ Approve", callback_data: `af|${req.id}|${nonce}|a` },
                        { text: "❌ Reject", callback_data: `af|${req.id}|${nonce}|r` },
                    ]],
            },
        });
        const record = { id: req.id, nonce, chatId: this.s.chatId, messageId: msg.message_id, pid: process.pid, expiresAt: req.expiresAt };
        const recordPath = path.join(dir, `${req.id}.json`);
        const decisionPath = path.join(dir, `${req.id}.decision`);
        fs.writeFileSync(recordPath, JSON.stringify(record), { mode: 0o600 });
        let result = { decision: "timeout" };
        let failure = null;
        try {
            result = await this.waitForDecision(decisionPath, req.expiresAt);
        }
        catch (e) {
            failure = e;
        }
        finally {
            this.releaseLock();
            for (const p of [recordPath, decisionPath]) {
                try {
                    fs.unlinkSync(p);
                }
                catch { /* already gone */ }
            }
        }
        const outcome = failure
            ? "⚠️ Error while waiting: blocked"
            : result.decision === "approved"
                ? "✅ Approved"
                : result.decision === "rejected"
                    ? "❌ Rejected: blocked"
                    : "⏱ No answer in time: blocked";
        try {
            await this.call("editMessageText", { chat_id: this.s.chatId, message_id: msg.message_id, text: truncate(`${text}\n\n${outcome}`, 4000) });
        }
        catch {
            // Cosmetic only. The decision is already final.
        }
        if (failure)
            throw failure;
        return result;
    }
    async waitForDecision(decisionPath, expiresAt) {
        let pollErrors = 0;
        for (;;) {
            const d = readJson(decisionPath);
            if (d && (d.decision === "approved" || d.decision === "rejected"))
                return { decision: d.decision, by: d.by };
            const remaining = expiresAt - Date.now();
            if (remaining <= 0)
                return { decision: "timeout" };
            if (this.tryAcquireLock()) {
                try {
                    await this.pollOnce(Math.max(1, Math.min(20, Math.floor(remaining / 1000) - 1)));
                    pollErrors = 0;
                }
                catch (e) {
                    if (e instanceof TelegramError && e.errorCode === 409) {
                        // Someone else is calling getUpdates. Step back and keep watching our file.
                        this.releaseLock();
                        await sleep(1000);
                        continue;
                    }
                    pollErrors++;
                    if (pollErrors >= MAX_CONSECUTIVE_POLL_ERRORS)
                        throw e;
                    await sleep(1000 * pollErrors);
                }
            }
            else {
                await sleep(750);
            }
        }
    }
    tryAcquireLock() {
        const lockPath = pollerLockPath();
        if (this.lockHeld) {
            const cur = readJson(lockPath);
            if (cur && cur.pid === process.pid) {
                const now = new Date();
                try {
                    fs.utimesSync(lockPath, now, now);
                }
                catch { /* ignore */ }
                return true;
            }
            this.lockHeld = false; // lost it
        }
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const fd = fs.openSync(lockPath, "wx", 0o600);
                fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
                fs.closeSync(fd);
                this.lockHeld = true;
                this.offset = readJson(telegramStatePath())?.offset;
                this.cleanupStalePending();
                return true;
            }
            catch (e) {
                if (e.code !== "EEXIST")
                    return false;
                let stale = false;
                try {
                    const st = fs.statSync(lockPath);
                    const cur = readJson(lockPath);
                    stale = Date.now() - st.mtimeMs > LOCK_STALE_MS || (cur !== null && !pidAlive(cur.pid));
                }
                catch {
                    stale = true;
                }
                if (!stale)
                    return false;
                try {
                    fs.unlinkSync(lockPath);
                }
                catch { /* raced */ }
            }
        }
        return false;
    }
    releaseLock() {
        if (!this.lockHeld)
            return;
        this.lockHeld = false;
        const cur = readJson(pollerLockPath());
        if (cur && cur.pid === process.pid) {
            try {
                fs.unlinkSync(pollerLockPath());
            }
            catch { /* ignore */ }
        }
    }
    cleanupStalePending() {
        const dir = pendingDir();
        let names = [];
        try {
            names = fs.readdirSync(dir);
        }
        catch {
            return;
        }
        for (const n of names) {
            if (!n.endsWith(".json"))
                continue;
            const rec = readJson(path.join(dir, n));
            if (!rec || (Date.now() > rec.expiresAt + 60_000 && !pidAlive(rec.pid))) {
                for (const ext of [".json", ".decision"]) {
                    try {
                        fs.unlinkSync(path.join(dir, n.replace(/\.json$/, ext)));
                    }
                    catch { /* ignore */ }
                }
            }
        }
    }
    async pollOnce(timeoutSec) {
        const body = { timeout: timeoutSec, allowed_updates: ["callback_query"] };
        if (this.offset !== undefined)
            body.offset = this.offset;
        const updates = await this.call("getUpdates", body, (timeoutSec + 10) * 1000);
        for (const u of updates) {
            this.offset = u.update_id + 1;
            if (u.callback_query)
                await this.handleCallback(u.callback_query);
        }
        if (updates.length) {
            try {
                fs.writeFileSync(telegramStatePath(), JSON.stringify({ offset: this.offset }), { mode: 0o600 });
            }
            catch { /* next holder may re-read a few updates; handling is idempotent */ }
        }
    }
    async answer(cq, text) {
        try {
            await this.call("answerCallbackQuery", { callback_query_id: cq.id, text });
        }
        catch {
            /* the button spinner just times out on the phone */
        }
    }
    /** Validate one button press and, if valid, record the decision for the matching request. */
    async handleCallback(cq) {
        const m = /^af\|([a-f0-9]{8,32})\|([a-f0-9]{16})\|([ar])$/.exec(cq.data ?? "");
        if (!m)
            return;
        const [, id, nonce, choice] = m;
        const chatOk = cq.message !== undefined && String(cq.message.chat.id) === this.s.chatId;
        // In a private chat the chat id equals the user id, so only that user is accepted.
        const isPrivate = !this.s.chatId.startsWith("-");
        const fromOk = !isPrivate || String(cq.from.id) === this.s.chatId;
        if (!chatOk || !fromOk) {
            await this.answer(cq, "Not authorized.");
            return;
        }
        const dir = pendingDir();
        const rec = readJson(path.join(dir, `${id}.json`));
        if (!rec) {
            await this.answer(cq, "This request is no longer pending.");
            return;
        }
        if (rec.nonce !== nonce || rec.messageId !== cq.message.message_id || rec.chatId !== this.s.chatId) {
            await this.answer(cq, "This button does not belong to that request.");
            return;
        }
        if (Date.now() > rec.expiresAt || !pidAlive(rec.pid)) {
            await this.answer(cq, "This request expired and was blocked.");
            return;
        }
        const decision = choice === "a" ? "approved" : "rejected";
        try {
            const fd = fs.openSync(path.join(dir, `${id}.decision`), "wx", 0o600);
            fs.writeSync(fd, JSON.stringify({ decision, by: String(cq.from.id), at: Date.now() }));
            fs.closeSync(fd);
        }
        catch (e) {
            if (e.code === "EEXIST") {
                await this.answer(cq, "Already decided.");
                return;
            }
            throw e;
        }
        await this.answer(cq, decision === "approved" ? "Approved" : "Rejected");
    }
}
