import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopNotifier, dialogFor, windowsPowerShell, windowsScript, type DialogSpec, type Runner } from "../src/notify/desktop.js";
import type { ApprovalRequest } from "../src/notify/types.js";
import { extract } from "../src/extract.js";
import { compileRules, defaultRules, evaluate } from "../src/rules.js";

const TOKEN = "f00dfeedf00dfeedf00dfeedf00dfeed";
const input = { title: "AskFirst", message: `rm -rf "x" '; Remove-Item C:\\ -Recurse; '\n$(whoami) & \`calc\``, token: TOKEN, seconds: 30 };
const req = (): ApprovalRequest => ({ id: "r1", agent: "claude-code", tool: "Bash", cwd: "/p", summary: ["Command: rm -rf build"], reasons: ["delete"], expiresAt: Date.now() + 30_000 });

test("windows: absolute PowerShell path, message only as base64, Reject is the default", () => {
  assert.equal(windowsPowerShell({ SystemRoot: "C:\\Windows" }), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  const s = windowsScript(input);
  assert.ok(!s.includes("Remove-Item"), "message text must not appear in the script source");
  assert.ok(!s.includes(TOKEN), "token must not appear in clear text either");
  assert.match(s, /\$f\.AcceptButton = \$rej/);
  assert.match(s, /\$f\.CancelButton = \$rej/);
  assert.match(s, /\$app\.TabStop = \$false/);
  assert.match(s, /\$app\.Enabled = \$false/);
  const spec = dialogFor("win32", input, { SystemRoot: "C:\\Windows" });
  assert.ok(spec.args.includes("-NoProfile") && spec.args.includes("-EncodedCommand"));
});

test("macOS: text passed as argv, Reject is default and cancel button", () => {
  const spec = dialogFor("darwin", input, {});
  assert.equal(spec.file, "/usr/bin/osascript");
  const script = spec.args.filter((_, i) => spec.args[i - 1] === "-e").join("\n");
  assert.ok(!script.includes("Remove-Item"));
  assert.match(script, /default button "Reject" cancel button "Reject"/);
  assert.deepEqual(spec.args.slice(-5), ["--", input.title, input.message, TOKEN, "30"]);
});

test("linux: needs a display and zenity from a system directory; never PATH", () => {
  assert.throws(() => dialogFor("linux", input, {}, () => true), /no display/);
  assert.throws(() => dialogFor("linux", input, { DISPLAY: ":0", PATH: "/tmp/evil" }, () => false), /zenity was not found/);
  const spec = dialogFor("linux", input, { DISPLAY: ":0" }, (p) => p === "/usr/bin/zenity");
  assert.equal(spec.file, "/usr/bin/zenity");
  for (const a of ["--default-cancel", "--no-markup", "--question"]) assert.ok(spec.args.includes(a), a);
  assert.equal(spec.interpret(0, null, ""), "approved");
  assert.equal(spec.interpret(1, null, ""), "rejected");
  assert.equal(spec.interpret(5, null, ""), "timeout");
  assert.throws(() => spec.interpret(255, null, ""));
  assert.throws(() => spec.interpret(null, "SIGKILL", ""));
});

test("only the exact per-request token counts as approval", () => {
  for (const platform of ["win32", "darwin"] as const) {
    const spec = dialogFor(platform, input, {});
    assert.equal(spec.interpret(0, null, `APPROVE ${TOKEN}\r\n`), "approved");
    assert.equal(spec.interpret(0, null, "REJECT"), "rejected");
    assert.equal(spec.interpret(0, null, "TIMEOUT"), "timeout");
    assert.throws(() => spec.interpret(0, null, "APPROVE"), /unexpected/);
    assert.throws(() => spec.interpret(0, null, "APPROVE 0000"), /unexpected/);
    assert.throws(() => spec.interpret(0, null, ""), /unexpected/);
    assert.throws(() => spec.interpret(1, null, `APPROVE ${TOKEN}`), /exited/);
    assert.throws(() => spec.interpret(3, null, "NODISPLAY"), /no interactive desktop/);
  }
});

function fake(reply: (spec: DialogSpec) => { code: number | null; stdout: string } | Error): Runner {
  return async (spec) => {
    const r = reply(spec);
    if (r instanceof Error) throw r;
    return { code: r.code, signal: null, stdout: r.stdout, stderr: "" };
  };
}
// Reads the token the notifier generated for this request out of the spec it built.
const tokenOf = (spec: DialogSpec) => spec.args[spec.args.length - 2]!;

test("notifier: approve, reject, close, timeout, wrong token and errors", async () => {
  const env = {};
  const approve = new DesktopNotifier("darwin", fake((s) => ({ code: 0, stdout: `APPROVE ${tokenOf(s)}` })), env);
  assert.equal((await approve.requestApproval(req())).decision, "approved");
  const reject = new DesktopNotifier("darwin", fake(() => ({ code: 0, stdout: "REJECT" })), env);
  assert.equal((await reject.requestApproval(req())).decision, "rejected");
  const timeout = new DesktopNotifier("darwin", fake(() => ({ code: 0, stdout: "TIMEOUT" })), env);
  assert.equal((await timeout.requestApproval(req())).decision, "timeout");
  // A token from another request (or a guessed one) is an error, which blocks.
  const replay = new DesktopNotifier("darwin", fake(() => ({ code: 0, stdout: `APPROVE ${TOKEN}` })), env);
  await assert.rejects(replay.requestApproval(req()), /unexpected popup result/);
  const crash = new DesktopNotifier("darwin", fake(() => new Error("spawn ENOENT")), env);
  await assert.rejects(crash.requestApproval(req()), /ENOENT/);
  const nodisplay = new DesktopNotifier("linux", fake(() => ({ code: 0, stdout: "" })), {});
  await assert.rejects(nodisplay.requestApproval(req()), /no display/);
  const other = new DesktopNotifier("aix", fake(() => ({ code: 0, stdout: "" })), env);
  await assert.rejects(other.requestApproval(req()), /not supported/);
  const expired = new DesktopNotifier("darwin", fake(() => { throw new Error("must not show"); }), env);
  assert.equal((await expired.requestApproval({ ...req(), expiresAt: Date.now() - 1 })).decision, "timeout");
  // Each request gets a fresh token.
  const seen: string[] = [];
  const rec = new DesktopNotifier("darwin", fake((s) => { seen.push(tokenOf(s)); return { code: 0, stdout: "REJECT" }; }), env);
  await rec.requestApproval(req());
  await rec.requestApproval(req());
  assert.equal(new Set(seen).size, 2);
  assert.match(seen[0]!, /^[0-9a-f]{32}$/);
});

test("init test popup must be approved", async () => {
  const ok = new DesktopNotifier("darwin", fake((s) => ({ code: 0, stdout: `APPROVE ${tokenOf(s)}` })), {});
  await ok.sendTest("hi");
  const no = new DesktopNotifier("darwin", fake(() => ({ code: 0, stdout: "REJECT" })), {});
  await assert.rejects(no.sendTest("hi"), /rejected or closed/);
});

test("with the desktop provider, input automation asks; without it, it does not", () => {
  const plain = compileRules(defaultRules());
  const guarded = compileRules(defaultRules(), [], { guardDesktopInput: true });
  const ids = (compiled: ReturnType<typeof compileRules>, tool: string, inputArgs: unknown) =>
    [...new Set(evaluate(extract("claude-code", { tool_name: tool, tool_input: inputArgs, cwd: os.tmpdir() }).actions, compiled).map((m) => m.ruleId))];
  const cmds = [
    "xdotool search --name AskFirst click 1",
    "ydotool key 28:1 28:0",
    `osascript -e 'tell application "System Events" to click button "Approve" of window 1'`,
    `powershell -Command "(New-Object -ComObject WScript.Shell).SendKeys('{TAB}{ENTER}')"`,
    `powershell -Command "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('~')"`,
    `python -c "import pyautogui; pyautogui.click(400, 300)"`,
    "cliclick c:400,300",
    "AutoHotkey.exe click.ahk",
  ];
  for (const c of cmds) {
    assert.ok(ids(guarded, "Bash", { command: c }).includes("desktop-input-automation"), c);
    assert.ok(!ids(plain, "Bash", { command: c }).includes("desktop-input-automation"), c);
  }
  assert.ok(ids(guarded, "PowerShell", { command: "[System.Windows.Forms.SendKeys]::SendWait('~')" }).includes("desktop-input-automation"));
  assert.ok(ids(guarded, "mcp__computer-use__left_click", { coordinate: [10, 10] }).includes("desktop-input-automation"));
  assert.ok(ids(guarded, "mcp__computer-use__computer_batch", { actions: [] }).includes("desktop-input-automation"));
  assert.deepEqual(ids(guarded, "Bash", { command: "ls -la && git status" }), []);
  assert.deepEqual(ids(guarded, "mcp__github__create_issue", { title: "x" }), []);
});

test("config accepts the desktop provider", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "af-desk-"));
  const prev = process.env.ASKFIRST_HOME;
  process.env.ASKFIRST_HOME = home;
  try {
    const { loadConfig, notifierSecrets } = await import("../src/config.js");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ version: 1, notifier: { provider: "desktop" } }));
    const cfg = loadConfig();
    assert.deepEqual(cfg.notifier, { provider: "desktop" });
    assert.deepEqual(notifierSecrets(cfg.notifier), []);
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ version: 1, notifier: { provider: "email" } }));
    assert.throws(() => loadConfig(), /telegram" or "desktop/);
  } finally {
    if (prev === undefined) delete process.env.ASKFIRST_HOME;
    else process.env.ASKFIRST_HOME = prev;
  }
});
