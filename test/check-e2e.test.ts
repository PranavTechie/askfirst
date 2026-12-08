/**
 * End-to-end tests of the hook against a fake Telegram Bot API server.
 * They spawn the real CLI (`askfirst check`) exactly like an agent would.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const TOKEN = "123456789:TESTTOKENabcdefghijklmnopqrstuvwxyz";
const CHAT = "1234";

interface Sent { message_id: number; text: string; buttons: string[] }

class FakeTelegram {
  server: http.Server;
  sent: Sent[] = [];
  edits: Array<{ message_id: number; text: string }> = [];
  answers: Array<{ id: string; text: string }> = [];
  private updates: Array<{ update_id: number; callback_query: unknown }> = [];
  private nextUpdate = 1;
  private nextMsg = 100;
  private waiters: Array<() => void> = [];
  private inFlight = 0;
  conflicts = 0;
  port = 0;

  constructor() {
    this.server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => void this.handle(req.url ?? "", body ? JSON.parse(body) : {}, res));
    });
  }
  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
  }
  stop() {
    this.server.closeAllConnections?.();
    this.server.close();
  }
  reply(res: http.ServerResponse, result: unknown, ok = true, code = 200, description?: string) {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { ok, result } : { ok, error_code: code, description }));
  }
  async handle(url: string, body: Record<string, any>, res: http.ServerResponse) {
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(url);
    if (!m || m[1] !== TOKEN) return this.reply(res, null, false, 401, "Unauthorized");
    const method = m[2];
    if (method === "sendMessage") {
      const message_id = this.nextMsg++;
      const buttons = (body.reply_markup?.inline_keyboard?.[0] ?? []).map((b: { callback_data: string }) => b.callback_data);
      this.sent.push({ message_id, text: body.text, buttons });
      return this.reply(res, { message_id, chat: { id: Number(body.chat_id) } });
    }
    if (method === "editMessageText") {
      this.edits.push({ message_id: body.message_id, text: body.text });
      return this.reply(res, true);
    }
    if (method === "answerCallbackQuery") {
      this.answers.push({ id: body.callback_query_id, text: body.text });
      return this.reply(res, true);
    }
    if (method === "getUpdates") {
      if (this.inFlight > 0) {
        this.conflicts++;
        return this.reply(res, null, false, 409, "Conflict: terminated by other getUpdates request");
      }
      this.inFlight++;
      try {
        const offset = body.offset ?? 0;
        this.updates = this.updates.filter((u) => u.update_id >= offset);
        if (!this.updates.length && body.timeout > 0) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, Math.min(body.timeout, 2) * 1000);
            this.waiters.push(() => { clearTimeout(t); r(); });
          });
        }
        return this.reply(res, this.updates.slice());
      } finally {
        this.inFlight--;
      }
    }
    if (method === "getMe") return this.reply(res, { username: "askfirst_test_bot" });
    if (method === "getWebhookInfo") return this.reply(res, { url: "" });
    return this.reply(res, null, false, 404, "Not Found");
  }
  press(data: string, opts: { chatId?: number; fromId?: number; messageId: number }) {
    const update_id = this.nextUpdate++;
    this.updates.push({
      update_id,
      callback_query: {
        id: `cq${update_id}`,
        from: { id: opts.fromId ?? Number(CHAT) },
        message: { message_id: opts.messageId, chat: { id: opts.chatId ?? Number(CHAT) } },
        data,
      },
    });
    this.waiters.splice(0).forEach((w) => w());
  }
  async waitForSent(n: number, ms = 15000) {
    const end = Date.now() + ms;
    while (this.sent.length < n) {
      if (Date.now() > end) throw new Error(`only ${this.sent.length} messages sent`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

let tg: FakeTelegram;
let home: string;

function writeConfig(extra: Record<string, unknown> = {}, apiBase?: string) {
  fs.writeFileSync(
    path.join(home, "config.json"),
    JSON.stringify({
      version: 1,
      approvalTimeoutSeconds: 20,
      hookTimeoutSeconds: 80,
      notifier: { provider: "telegram", telegram: { botToken: TOKEN, chatId: CHAT, apiBase: apiBase ?? `http://127.0.0.1:${tg.port}` } },
      ...extra,
    }),
  );
}

function runHook(payload: unknown, agent = "claude-code"): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "check", "--agent", agent], { env: { ...process.env, ASKFIRST_HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(typeof payload === "string" ? payload : JSON.stringify(payload));
  });
}

const bash = (command: string) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: os.tmpdir(), session_id: "s" });

before(async () => {
  tg = new FakeTelegram();
  await tg.start();
});
after(() => tg.stop());

function freshHome() {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "af-home-"));
}

test("non-matching action passes silently", async () => {
  freshHome();
  writeConfig();
  const r = await runHook(bash("ls -la"));
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "");
  assert.equal(tg.sent.length, 0);
});

test("garbage on stdin blocks", async () => {
  freshHome();
  writeConfig();
  const r = await runHook("not json");
  assert.equal(r.code, 2);
});

test("matched action without a notifier is blocked", async () => {
  freshHome();
  const r = await runHook(bash("rm -rf build"));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Blocked by AskFirst/);
});

test("network error blocks", async () => {
  freshHome();
  writeConfig({}, "http://127.0.0.1:9");
  const r = await runHook(bash("git push --force"));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /could not get approval/);
  const log = fs.readFileSync(path.join(home, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(log.at(-1).decision, "error");
  assert.ok(!JSON.stringify(log).includes("TESTTOKEN"), "token must not be logged");
});

test("two concurrent requests are each bound to their own buttons and chat", async () => {
  freshHome();
  writeConfig();
  tg.sent = [];
  tg.answers = [];
  const pA = runHook(bash("rm -rf ./build"));
  const pB = runHook(bash("git push --force origin main"), "codex");
  await tg.waitForSent(2);
  await new Promise((r) => setTimeout(r, 500)); // let both processes record their pending request
  const msgA = tg.sent.find((s) => s.text.includes("rm -rf"))!;
  const msgB = tg.sent.find((s) => s.text.includes("git push"))!;
  assert.ok(msgA && msgB);
  const [approveA, rejectA] = msgA.buttons as [string, string];
  const [approveB] = msgB.buttons as [string, string];

  // Attacks that must be ignored:
  tg.press(approveA, { chatId: 999, fromId: 999, messageId: msgA.message_id }); // other chat
  tg.press(approveA, { fromId: 4321, messageId: msgA.message_id }); // other user in the private chat
  tg.press(approveA, { messageId: msgB.message_id }); // A's button replayed on B's message
  tg.press(approveA.replace(/\|[0-9a-f]{16}\|/, "|0000000000000000|"), { messageId: msgA.message_id }); // forged nonce

  // Real decisions:
  tg.press(approveB, { messageId: msgB.message_id });
  tg.press(rejectA, { messageId: msgA.message_id });
  tg.press(approveA, { messageId: msgA.message_id }); // late second press must not flip the decision

  const [rA, rB] = await Promise.all([pA, pB]);
  assert.equal(rB.code, 0, `B should be approved: ${rB.stderr}`);
  assert.equal(rB.stdout, "");
  assert.equal(rA.code, 2, `A should be rejected: ${rA.stderr}`);
  assert.match(rA.stderr, /rejected/);

  const answers = tg.answers.map((a) => a.text);
  assert.ok(answers.includes("Not authorized."));
  assert.ok(answers.includes("This button does not belong to that request."));
  assert.ok(answers.includes("Approved") && answers.includes("Rejected"));
  assert.ok(tg.edits.some((e) => e.message_id === msgA.message_id && /Rejected/.test(e.text)));
  assert.ok(tg.edits.some((e) => e.message_id === msgB.message_id && /Approved/.test(e.text)));

  const log = fs.readFileSync(path.join(home, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(log.map((e) => e.decision).sort(), ["approved", "rejected"]);
  assert.ok(!fs.existsSync(path.join(home, "poller.lock")), "lock released");
  assert.deepEqual(fs.readdirSync(path.join(home, "pending")), [], "pending records cleaned up");
});

test("no answer before the deadline blocks", async () => {
  freshHome();
  writeConfig({ approvalTimeoutSeconds: 10, hookTimeoutSeconds: 70 });
  tg.sent = [];
  const started = Date.now();
  const r = await runHook(bash("terraform destroy"));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /no approval arrived/);
  assert.ok(Date.now() - started < 30_000);
  assert.ok(tg.edits.some((e) => /No answer in time/.test(e.text)));
});

test("secrets are redacted in the Telegram message", async () => {
  freshHome();
  writeConfig({ approvalTimeoutSeconds: 10, hookTimeoutSeconds: 70 });
  tg.sent = [];
  const p = runHook(bash("psql postgres://admin:hunter2@db/prod -c 'DROP TABLE users'"));
  await tg.waitForSent(1);
  await new Promise((r) => setTimeout(r, 500));
  const msg = tg.sent[0]!;
  assert.ok(!msg.text.includes("hunter2"));
  tg.press(msg.buttons[1]!, { messageId: msg.message_id });
  assert.equal((await p).code, 2);
});
