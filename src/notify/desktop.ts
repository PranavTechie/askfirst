import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { truncate } from "../redact.js";
import { agentLabel } from "./telegram.js";
import type { ApprovalRequest, DecisionResult, Notifier } from "./types.js";

/**
 * Native Approve / Reject popup. No dependencies:
 * - Windows: Windows PowerShell + WinForms (ships with Windows).
 * - macOS:   /usr/bin/osascript `display dialog`.
 * - Linux:   zenity (GTK), from a fixed system directory.
 *
 * Why the agent cannot answer it through a shell command:
 * - The decision is read only from the stdout of the popup process that this hook spawns itself,
 *   and only counts as approval if it contains a random token generated for this one request.
 *   There is no file, socket, port or environment variable that can supply an approval.
 * - Programs are started by absolute path, never looked up on PATH.
 * - Enter, Escape, Space on the focused button and closing the window all mean Reject.
 *   On Windows the Approve button cannot be reached with the keyboard at all and is disabled
 *   for the first moments after the popup appears.
 * - While this provider is active, AskFirst also asks before any command or MCP tool that can
 *   synthesise mouse or keyboard input (see DESKTOP_INPUT_PATTERNS in rules.ts).
 * Closed window, timeout, no display, a missing program or any error means BLOCK.
 */

export type Platform = "win32" | "darwin" | "linux";

export interface DialogSpec {
  file: string;
  args: string[];
  /** Map the finished process to a decision. Anything unexpected must throw. */
  interpret(code: number | null, signal: NodeJS.Signals | null, stdout: string): DecisionResult["decision"];
}

export interface DialogInput {
  title: string;
  message: string;
  token: string;
  seconds: number;
}

export class DesktopError extends Error {}

const ARM_DELAY_MS = 1200;
const MAX_MESSAGE = 2500;

export function formatDesktopMessage(req: ApprovalRequest): string {
  const lines = [
    `${agentLabel(req.agent)} wants to run an action that matched your AskFirst rules.`,
    "",
    `Why: ${req.reasons.join("; ")}`,
    `Tool: ${req.tool}`,
    `Folder: ${req.cwd}`,
    "",
    ...req.summary,
    "",
    `Request ${req.id}. Closing this window rejects it.`,
  ];
  return truncate(lines.join("\n"), MAX_MESSAGE);
}

function b64(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

/** Windows PowerShell 5.1 shipped with Windows, by absolute path. */
export function windowsPowerShell(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot || env.windir || "C:\\Windows";
  return path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function windowsScript(d: DialogInput): string {
  // All dynamic values are base64 or digits, so nothing in the message can break out of the script.
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (-not [Environment]::UserInteractive) { [Console]::Out.Write('NODISPLAY'); exit 3 }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$dec = { param($s) [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }
$title = & $dec '${b64(d.title)}'
$msg = (& $dec '${b64(d.message)}') -replace "\`r?\`n", "\`r\`n"
$tok = & $dec '${b64(d.token)}'
$script:left = ${Math.floor(d.seconds)}
$script:result = 'REJECT'
$f = New-Object System.Windows.Forms.Form
$f.Text = $title
$f.TopMost = $true
$f.StartPosition = 'CenterScreen'
$f.FormBorderStyle = 'FixedDialog'
$f.MaximizeBox = $false
$f.MinimizeBox = $false
$f.ShowInTaskbar = $true
$f.KeyPreview = $false
$f.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$f.ClientSize = New-Object System.Drawing.Size(600, 380)
$tb = New-Object System.Windows.Forms.TextBox
$tb.Multiline = $true
$tb.ReadOnly = $true
$tb.ScrollBars = 'Vertical'
$tb.WordWrap = $true
$tb.TabStop = $false
$tb.Font = New-Object System.Drawing.Font('Consolas', 9)
$tb.Text = $msg
$tb.SetBounds(12, 12, 576, 306)
$lbl = New-Object System.Windows.Forms.Label
$lbl.SetBounds(12, 334, 340, 30)
$lbl.TextAlign = 'MiddleLeft'
$rej = New-Object System.Windows.Forms.Button
$rej.Text = 'Reject'
$rej.SetBounds(488, 332, 100, 34)
$rej.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
$app = New-Object System.Windows.Forms.Button
$app.Text = 'Approve'
$app.SetBounds(378, 332, 100, 34)
$app.Enabled = $false
$app.TabStop = $false
$app.UseMnemonic = $false
$app.Add_Click({ $script:result = 'APPROVE ' + $tok; $f.Close() })
$f.Controls.AddRange(@($tb, $lbl, $app, $rej))
$f.AcceptButton = $rej
$f.CancelButton = $rej
$fmt = { $lbl.Text = 'Rejects automatically in ' + [int][Math]::Floor($script:left / 60) + ':' + ($script:left % 60).ToString('00') }
& $fmt
$arm = New-Object System.Windows.Forms.Timer
$arm.Interval = ${ARM_DELAY_MS}
$arm.Add_Tick({ $arm.Stop(); $app.Enabled = $true; $rej.Focus() | Out-Null })
$t = New-Object System.Windows.Forms.Timer
$t.Interval = 1000
$t.Add_Tick({ $script:left--; if ($script:left -le 0) { $t.Stop(); $script:result = 'TIMEOUT'; $f.Close() } else { & $fmt } })
$f.Add_Shown({ $f.Activate(); $rej.Focus() | Out-Null; $arm.Start(); $t.Start() })
$f.ActiveControl = $rej
[void]$f.ShowDialog()
$f.Dispose()
[Console]::Out.Write($script:result)
`;
}

const MAC_SCRIPT = [
  "on run argv",
  "set ttl to item 1 of argv",
  "set msg to item 2 of argv",
  "set tok to item 3 of argv",
  "set secs to (item 4 of argv) as integer",
  "try",
  // Reject is the rightmost (default) button and also the cancel button (Escape / Cmd-.).
  'set r to display dialog msg with title ttl buttons {"Approve", "Reject"} default button "Reject" cancel button "Reject" with icon caution giving up after secs',
  "on error number -128",
  'return "REJECT"',
  "end try",
  'if gave up of r then return "TIMEOUT"',
  'if button returned of r is "Approve" then return "APPROVE " & tok',
  'return "REJECT"',
  "end run",
];

const LINUX_DIRS = ["/usr/bin", "/bin", "/usr/local/bin"];

export function findZenity(exists: (p: string) => boolean = fs.existsSync): string | null {
  for (const d of LINUX_DIRS) {
    const p = `${d}/zenity`;
    if (exists(p)) return p;
  }
  return null;
}

function tokenResult(stdout: string, token: string): DecisionResult["decision"] {
  const out = stdout.trim();
  if (out === `APPROVE ${token}`) return "approved";
  if (out === "REJECT") return "rejected";
  if (out === "TIMEOUT") return "timeout";
  if (out === "NODISPLAY") throw new DesktopError("no interactive desktop is available for the popup");
  throw new DesktopError(`unexpected popup result${out ? ` "${truncate(out, 80)}"` : ""}`);
}

export function dialogFor(platform: Platform, d: DialogInput, env: NodeJS.ProcessEnv = process.env, exists?: (p: string) => boolean): DialogSpec {
  const secs = Math.max(1, Math.floor(d.seconds));
  if (platform === "win32") {
    const encoded = Buffer.from(windowsScript({ ...d, seconds: secs }), "utf16le").toString("base64");
    return {
      file: windowsPowerShell(env),
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      interpret: (code, _sig, out) => {
        const r = tokenResult(out, d.token);
        if (r === "approved" && code !== 0) throw new DesktopError(`popup exited with code ${code}`);
        return r;
      },
    };
  }
  if (platform === "darwin") {
    const args: string[] = [];
    for (const l of MAC_SCRIPT) args.push("-e", l);
    // Text is passed as argv, never spliced into the AppleScript source.
    args.push("--", d.title, d.message, d.token, String(secs));
    return {
      file: "/usr/bin/osascript",
      args,
      interpret: (code, _sig, out) => {
        const r = tokenResult(out, d.token);
        if (r === "approved" && code !== 0) throw new DesktopError(`popup exited with code ${code}`);
        return r;
      },
    };
  }
  if (platform === "linux") {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) throw new DesktopError("no display (DISPLAY and WAYLAND_DISPLAY are not set)");
    const zenity = findZenity(exists);
    if (!zenity) throw new DesktopError(`zenity was not found in ${LINUX_DIRS.join(", ")}. Install it (e.g. sudo apt install zenity)`);
    return {
      file: zenity,
      args: [
        "--question",
        "--no-markup",
        "--title", d.title,
        "--text", d.message,
        "--ok-label", "Approve",
        "--cancel-label", "Reject",
        "--default-cancel",
        "--icon-name", "dialog-warning",
        "--width", "560",
        "--timeout", String(secs),
      ],
      // zenity: 0 = OK button, 1 = Cancel / closed / Escape, 5 = timeout, -1 or other = error.
      interpret: (code, signal) => {
        if (signal) throw new DesktopError(`popup was killed (${signal})`);
        if (code === 0) return "approved";
        if (code === 1) return "rejected";
        if (code === 5) return "timeout";
        throw new DesktopError(`zenity failed with exit code ${code}`);
      },
    };
  }
  throw new DesktopError(`desktop popups are not supported on ${platform}`);
}

export type Runner = (spec: DialogSpec, timeoutMs: number) => Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;

/** Children still open; killed if the hook exits early (watchdog, signal). */
const live = new Set<import("node:child_process").ChildProcess>();
let exitHook = false;
function killLive(): void {
  for (const c of live) {
    try { c.kill(); } catch { /* already gone */ }
  }
}

export const spawnRunner: Runner = (spec, timeoutMs) =>
  new Promise((resolve, reject) => {
    if (!exitHook) {
      exitHook = true;
      process.on("exit", killLive);
    }
    const child = spawn(spec.file, spec.args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: false, shell: false });
    live.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (b: Buffer) => { if (stdout.length < 4096) stdout += b.toString("utf8"); });
    child.stderr!.on("data", (b: Buffer) => { if (stderr.length < 4096) stderr += b.toString("utf8"); });
    const timer = setTimeout(() => {
      child.kill();
      reject(new DesktopError("popup did not close in time"));
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      live.delete(child);
      reject(new DesktopError(`could not start the popup (${spec.file}): ${e.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      live.delete(child);
      resolve({ code, signal, stdout, stderr });
    });
  });

export class DesktopNotifier implements Notifier {
  readonly name = "desktop";

  constructor(
    private readonly platform: string = process.platform,
    private readonly run: Runner = spawnRunner,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  private spec(d: DialogInput): DialogSpec {
    if (this.platform !== "win32" && this.platform !== "darwin" && this.platform !== "linux") {
      throw new DesktopError(`desktop popups are not supported on ${this.platform}`);
    }
    return dialogFor(this.platform, d, this.env);
  }

  private async show(d: DialogInput): Promise<DecisionResult["decision"]> {
    const spec = this.spec(d);
    // The popup closes itself at d.seconds; allow a short grace period before killing it.
    const r = await this.run(spec, d.seconds * 1000 + 15_000);
    try {
      return spec.interpret(r.code, r.signal, r.stdout);
    } catch (e) {
      const detail = r.stderr.trim().split(/\r?\n/).slice(-2).join(" ");
      throw new DesktopError(`${(e as Error).message}${detail ? ` (${truncate(detail, 200)})` : ""}`);
    }
  }

  async verify(): Promise<string> {
    this.spec({ title: "", message: "", token: "x", seconds: 1 });
    return `${this.platform} popup`;
  }

  /** Shows a test popup and requires the user to press Approve. */
  async sendTest(text: string): Promise<void> {
    const decision = await this.show({
      title: "AskFirst - test",
      message: `${text}\n\nPress Approve to confirm that popups work. Reject or closing the window cancels setup.`,
      token: crypto.randomBytes(16).toString("hex"),
      seconds: 120,
    });
    if (decision !== "approved") throw new DesktopError(decision === "timeout" ? "the test popup timed out" : "the test popup was rejected or closed");
  }

  async requestApproval(req: ApprovalRequest): Promise<DecisionResult> {
    const seconds = Math.floor((req.expiresAt - Date.now()) / 1000);
    if (seconds < 1) return { decision: "timeout" };
    const decision = await this.show({
      title: `AskFirst - approve ${agentLabel(req.agent)} action?`,
      message: formatDesktopMessage(req),
      token: crypto.randomBytes(16).toString("hex"),
      seconds,
    });
    return decision === "approved" || decision === "rejected" ? { decision, by: "desktop popup" } : { decision: "timeout" };
  }
}
