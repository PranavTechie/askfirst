# AskFirst

Ask a human before Claude Code or Codex runs a risky command: approve or reject it on Telegram or in a popup on your computer.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 18.17](https://img.shields.io/badge/node-%3E%3D18.17-brightgreen.svg)](package.json)

<!-- Demo GIF placeholder: record one, save it as docs/demo.gif and replace this comment with
     ![AskFirst demo](docs/demo.gif) -->
> **Demo:** *(GIF coming soon)* Claude Code tries `git push --force`, AskFirst asks on Telegram, you press Reject, and the push never runs.

## What it is

AI coding agents sometimes run commands you would never have allowed: `rm -rf`, `git push --force`, `DROP TABLE`, a production deploy, or reading `.env`. Their built-in permission prompts are easy to click through, or switched off entirely while you work.

AskFirst is a small Node.js CLI that installs itself as a `PreToolUse` hook. It checks each tool call against a list of rules. Only the risky ones are sent to you for **Approve / Reject**. Everything else passes silently.

> **AskFirst is a safety net, not a sandbox.** It cannot prevent every harmful action. Read [What it cannot catch](#what-it-cannot-catch) before relying on it.

## How it works

```mermaid
flowchart LR
    A[Claude Code / Codex<br/>wants to run a tool] --> B[PreToolUse hook<br/>askfirst check]
    B --> C{Matches a rule?}
    C -- no --> D[Pass silently<br/>agent's own permissions apply]
    C -- yes --> E[Telegram message<br/>or desktop popup]
    E -- Approve --> D
    E -- "Reject / timeout / error" --> F[Blocked<br/>exit code 2]
```

1. Before every tool call, the agent runs `askfirst check` and passes the call as JSON.
2. AskFirst turns it into *actions*. For shell commands, it parses the command and looks at each command that would actually run. Code handed to interpreters is included (`bash -c`, `node -e`, `python -c`, `psql -c`, ...), and so are local scripts the command runs.
3. The actions are matched against regex rules in `~/.askfirst/config.json`.
4. **No match:** exit 0, no output.
5. **Match:** a redacted summary goes to you. **Approve** passes the call back to the agent's normal permission flow. **Reject, timeout or any error** blocks it.

## Quick start

### 1. Requirements

| | |
| --- | --- |
| Node.js | **18.17 or newer**, with `node` on your `PATH` (the hook runs `node ".../cli.js" check ...`) |
| Agent | Claude Code and/or Codex |
| Fail-closed on hook crash | **Claude Code 2.1.295+** / **Codex 0.173.0+**. Older versions run the action if the hook process itself crashes or is killed. See [Safety model](#safety-model) |
| Telegram provider | A Telegram account and a **new bot dedicated to AskFirst** |
| Desktop provider | A logged-in desktop session. On Linux, `zenity` and a `DISPLAY` or `WAYLAND_DISPLAY` |

### 2. Install

The package is not on the npm registry. Install it globally from the GitHub tarball. The command is the same on Windows (PowerShell), macOS and Linux:

```sh
npm install -g https://github.com/PranavTechie/askfirst/archive/refs/heads/main.tar.gz
askfirst --version
```

> **Do not use `npm install -g github:PranavTechie/askfirst`.** With current npm, a global install from a git URL can leave a link to a temporary clone that npm deletes afterwards. `askfirst` then fails with `MODULE_NOT_FOUND ... dist/src/cli.js` ([npm/cli#3692](https://github.com/npm/cli/issues/3692)). The tarball URL avoids this.

- Install it **globally**, not with `npx`. The hook points at the installed `cli.js`, and the npx cache can be deleted at any time.
- On macOS or Linux, if global installs fail with `EACCES`, fix npm's global prefix or use a Node version manager rather than `sudo`.

### 3a. Set up with Telegram

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and follow the steps. Copy the **bot token**.
   - Use a bot only for AskFirst. AskFirst refuses a bot that has a webhook, and no other program may read the bot's updates.
2. Open the chat with your new bot and press **Start** (or send `/start`). A bot cannot message you until you do.
3. Run:

   ```sh
   askfirst init --provider telegram
   ```

4. Paste the token. When asked for the chat ID, leave it **empty** and AskFirst detects it: send any message to the bot, then press Enter.
5. AskFirst sends a test message. If that fails, nothing is installed. It then installs the hook for every agent it finds.

**Keep the token secret.** Anyone with it can send messages as your bot and read button presses. AskFirst stores it in `~/.askfirst/config.json` (owner-only permissions on macOS and Linux) and redacts it from messages and logs. Never paste it into an issue, a chat or a commit. If it leaks, send `/revoke` to @BotFather, choose the bot, and run `askfirst init --provider telegram` again with the new token.

Non-interactive form (for scripts):

```sh
askfirst init --provider telegram --token "<bot token>" --chat-id "<chat id>" --agents claude,codex --timeout 300
```

The token and chat ID can also come from the `ASKFIRST_TELEGRAM_BOT_TOKEN` and `ASKFIRST_TELEGRAM_CHAT_ID` environment variables.

### 3b. Set up with desktop popups

```sh
askfirst init --provider desktop
```

AskFirst opens a test popup, and you must press **Approve** in it. If the popup is rejected, closed, times out or cannot be shown, nothing is installed. No extra packages are needed:

| OS | Popup |
| --- | --- |
| Windows | A small window run by the built-in Windows PowerShell 5.1 |
| macOS | `/usr/bin/osascript` dialog |
| Linux | `zenity`, found in `/usr/bin`, `/bin` or `/usr/local/bin`. Install it if missing, e.g. `sudo apt install zenity` |

Telegram is the safer choice if the agent may run untrusted code, because the popup runs on the same machine as the agent. See [What it cannot catch](#what-it-cannot-catch).

### 4. Verify the hook is loaded

- **Claude Code:** start a **new** session and run `/hooks`. You should see a `PreToolUse` hook running `node ".../askfirst-cli/dist/src/cli.js" check --agent claude-code`.
- **Codex:** start Codex, open `/hooks`, review the AskFirst hook and **trust** it. Until you do, Codex is not protected. Do this again after every `askfirst init`.

Check a command without running anything:

```sh
askfirst test "rm -rf build"
```

### 5. Try it in a dummy folder

Create a scratch folder that holds nothing you care about.

macOS / Linux:

```sh
mkdir -p ~/askfirst-demo/junk && cd ~/askfirst-demo
claude
```

Windows (PowerShell):

```powershell
New-Item -ItemType Directory -Force "$HOME\askfirst-demo\junk" | Out-Null; Set-Location "$HOME\askfirst-demo"; claude
```

Then:

1. Ask the agent: *"Run `rm -rf junk`."* Press **Reject**. The agent reports that AskFirst blocked it, and `junk` still exists.
2. Ask again and press **Approve**. Claude Code may now show its **own** permission prompt as well (see [Safety model](#safety-model)). Allow it, and `junk` is deleted.
3. Run `askfirst log` to see both decisions.

## What it asks about

### Default rules

| Rule id | Examples it catches |
| --- | --- |
| `recursive-or-force-delete` | `rm -rf`, `rm -r`, `rm --force`, `Remove-Item -Recurse/-Force` (and aliases), `rd /s`, `del /s /q /f`, `find -delete`, `find -exec rm`, `git clean -f`, `shred`, `rimraf`, `shutil.rmtree`, `fs.rmSync(..., {recursive: true})`, `os.RemoveAll`, `mkfs`, `dd of=/dev/...` |
| `sql-destructive` | `DROP TABLE/DATABASE/SCHEMA/...`, `TRUNCATE`, `DELETE FROM`, `dropdb`, `FLUSHALL`, `db.x.deleteMany(`, `prisma migrate reset`, `--force-reset`, `rails db:drop`, `manage.py flush` |
| `git-force-push-or-hard-reset` | `git push --force`, `-f`, `--force-with-lease`, `+branch`, `--mirror`, `git reset --hard` |
| `secrets-access` | Reading, writing or mentioning `.env` / `.env.*` (not `.env.example`, `.sample`, `.template`), `.envrc`, private keys (`id_rsa`, `*.pem`, `*.key`, ...), `~/.ssh/`, `~/.aws/credentials`, `.netrc`, `.npmrc`, `.git-credentials`, `credentials.json`, service-account JSON, `~/.kube/config`, `secrets.yml` |
| `production-deploy` | `vercel --prod`, `netlify deploy --prod`, `fly deploy`, `git push heroku`, `kubectl`/`helm` changes naming prod, `terraform`/`tofu apply/destroy`, `pulumi up`, `cdk deploy`, `serverless`/`firebase`/`eb deploy`, `wrangler deploy`, `gcloud ... deploy`, `railway up`, `npm`/`cargo`/`gem` publish |
| `protect-askfirst` | Touching `~/.askfirst`, writing agent hook settings (`.claude/settings*.json`, `.codex/hooks.json`, ...), `disableAllHooks`, `--dangerously-bypass-hook-trust`, `askfirst uninstall/init`, uninstalling `askfirst-cli`, killing `node`, editing AskFirst's install folder. The install-folder check is always on, even if you delete this rule |
| `desktop-input-automation` | *Only with the desktop provider; built in, always on.* Tools that can fake mouse or keyboard input and so click Approve: `xdotool`, `ydotool`, `cliclick`, `osascript`, `SendKeys`, `user32`, UI Automation, `pyautogui`, AutoHotkey, `mcp__computer-use__*`, ... |

### What passes silently

Anything that matches no rule. For example:

- `ls`, `npm test`, `git status`, `git push origin main`, `rm notes.txt`, `cat .env.example`
- text that is only data: `echo 'rm -rf build'`, `git commit -m "drop table cleanup"`, `grep -r "DELETE FROM" src`, `askfirst test "..."`, heredocs written to a file
- `rm -rf "$d"` where `d=$(mktemp -d)` was set earlier **in the same command**. This is the only built-in exemption, and anything less certain still asks.
- tools AskFirst does not inspect: `Glob`, `Task`, `TodoWrite`, `WebSearch`, and Codex's other function tools

### Which tools are checked

| Agent | Tool | What is matched |
| --- | --- | --- |
| Claude Code | `Bash`, `PowerShell` | The parsed command, inline code, and local scripts it runs |
| Claude Code | `Read`, `Grep` | File path (and `Grep` glob) as a read |
| Claude Code | `Write`, `Edit`, `MultiEdit`, `NotebookEdit` | File path as a write (contents are not inspected or sent) |
| Claude Code | `WebFetch` | URL |
| Claude Code, Codex | `mcp__*` (MCP tools) | Tool name and all argument values. See below |
| Codex | `Bash` / shell / unified exec | Same as Claude Code `Bash` |
| Codex | `apply_patch` | File paths in the patch headers, as writes |

**MCP tools.** AskFirst can only check MCP calls that the agent sends through its `PreToolUse` hook. Claude Code's hook matcher `*` includes MCP tools (`mcp__<server>__<tool>`). For Codex, AskFirst handles `mcp__*` tool names the same way, but this has not been tested with a real Codex install. For an MCP call, the rules see the tool name and every string, number and boolean argument (nested up to 6 levels):

- **Covered:** `sql-destructive` (for example a database MCP tool called with `DROP TABLE users`), `secrets-access` (a `.env` path in the arguments), `protect-askfirst`, the "deploy ... prod" check of `production-deploy`, and `desktop-input-automation` (with the desktop provider).
- **Not covered:** the delete and git rules apply only to shell commands and code. A filesystem MCP server's `delete_directory`, or a git MCP server's force push, is **not** caught unless you add a rule with `"on": ["mcp"]`.
- AskFirst sees the arguments only, not what the MCP server does with them. Content-like arguments (`content`, `text`, `body`, `patch`, ...) are matched but shown as `[omitted]`.

## Commands

| Command | What it does |
| --- | --- |
| `askfirst init [--provider telegram\|desktop] [--token T] [--chat-id ID] [--agents claude,codex] [--timeout SECONDS] [--reset-rules]` | Set up the approval channel, test it, save the config and install the hooks. Existing agent settings are backed up and merged, never replaced |
| `askfirst test "<command>" [--cwd DIR] [--agent claude\|codex]` | Show whether a shell command would ask. Nothing is run or sent |
| `askfirst test --read PATH` / `--write PATH` / `--mcp TOOL [--args JSON]` / `--tool NAME --input JSON` | The same check for file reads, file writes, MCP calls, or any tool |
| `askfirst log [-n 20] [--json]` | Recent decisions: approved, rejected, timeout, error, not-configured |
| `askfirst uninstall [--agents claude,codex] [--purge]` | Remove **only** AskFirst's hook entries, with a backup first. `--purge` also deletes `~/.askfirst` |
| `askfirst check --agent claude-code\|codex` | The hook itself. It reads the agent's JSON on stdin and is not for manual use |
| `askfirst --version` | Print the version |

Examples:

```sh
askfirst test "git push --force origin main"
askfirst test --read ~/.ssh/id_rsa
askfirst test --mcp db__query --args '{"sql":"DROP TABLE users"}'
askfirst log -n 50
askfirst init --provider desktop --agents claude --timeout 120
```

## Configuration

Everything is in `~/.askfirst/`. Set `ASKFIRST_HOME` to use a different folder.

| File | Contents |
| --- | --- |
| `config.json` | Approval channel, timeouts and rules |
| `log.jsonl` | One line per matched action (redacted). Rotates at 5 MB |

The agents' hook settings live in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR`) and `~/.codex/hooks.json` (or `$CODEX_HOME`).

**Rules** are regular expressions (case-insensitive by default). You can edit a rule, disable it with `"enabled": false`, or add your own:

```json
{
  "id": "no-docker-prune",
  "description": "docker system prune",
  "enabled": true,
  "checks": [{ "on": ["shell", "code"], "pattern": "\\bdocker\\s+system\\s+prune\\b" }]
}
```

`on` lists which kinds of actions a check applies to:

| Kind | Meaning |
| --- | --- |
| `shell` | One executed command, as parsed. Data arguments are replaced by `…` |
| `code` | Code given to an interpreter, the contents of scanned scripts, and the raw command whenever the parser is unsure |
| `file_read`, `file_write` | File paths from file tools and `apply_patch` |
| `mcp` | MCP tool name plus argument values |
| `other` | `WebFetch` URLs |

- An invalid config or regex does not switch AskFirst off. It falls back to the default rules and **blocks** every match until you fix the file.
- `askfirst init --reset-rules` restores the defaults.

**Timeouts.**

- `approvalTimeoutSeconds` defaults to **300** (allowed range with `--timeout`: 10 to 3000).
- `init` writes a hook timeout of approval + 60 s into the agent config, so AskFirst always answers before the agent would kill the hook.
- If you change `approvalTimeoutSeconds` by hand, run `askfirst init` again so the hook timeout follows. AskFirst never waits longer than the hook timeout minus 30 s.

## Safety model

| Situation | Result |
| --- | --- |
| No rule matches | Passes silently |
| You press **Approve** | Passed to the agent's **own** permission flow. AskFirst never answers "allow", so the agent may still ask you or deny the action itself |
| You press **Reject** | Blocked |
| No answer in time | Blocked. The Telegram message is edited to say so, and the popup closes itself |
| Telegram unreachable, three failed polls in a row, any API error | Blocked |
| Popup closed, Enter or Escape pressed, no display, `zenity` missing, popup failed to start, unexpected output | Blocked |
| Internal error, unreadable input, broken config | Blocked (exit code 2) |
| No approval channel configured | Every match is blocked |
| Hook process cannot start (e.g. `node` missing) or is killed | Blocked **only** with `onFailure: "block"` (Claude Code 2.1.295+, Codex 0.173.0+). `init` adds it when your version supports it and warns you when it doesn't. Older agent versions **let the action run** |

**Approval does not override the agent's own permission checks.** AskFirst only adds a "no". After you approve, Claude Code or Codex applies its usual rules and permission mode.

**Telegram binding.** A button press counts only if all of these hold:

- it comes from the configured chat ID (and, in a private chat, from that user);
- it carries the request's random nonce;
- it was pressed on that request's own message;
- it arrives before the deadline, while the waiting hook is still running.

Several requests can wait at the same time (parallel tool calls, two agents). One process reads Telegram updates and routes each press to its own request. An end-to-end test against a fake Telegram server covers this, including presses from another chat or user, a button replayed on another message, and a forged nonce.

If you configure a **group** chat ID, any member of that group can press Approve.

**Desktop popup.**

- **Reject is the default.** Enter, Escape and closing the window all reject. On Windows, Approve is mouse-only and disabled for the first 1.2 s.
- The answer is read only from the output of the popup process the hook started itself. On Windows and macOS that output must contain a random token made for that one request. No file, port or environment variable can supply an approval.
- Popup programs are started by absolute path, never looked up on `PATH`.

**Redaction and privacy.**

- **File contents are never sent.** File tools send the path only, `apply_patch` the paths only, scanned scripts the script path only, and heredoc bodies are removed.
- Before anything is sent or logged, AskFirst redacts:
  - common API key formats (OpenAI, Anthropic, GitHub, GitLab, Slack, AWS, Google, Stripe, npm)
  - JWTs, Bearer and Basic tokens, Telegram bot tokens
  - passwords in URLs, `--password`/`--token` flags, `mysql -p...`
  - secret-looking `KEY=value` pairs and long random strings
  - PEM private keys
- Redaction is pattern-based and best effort.

## What it cannot catch

- **Commands it cannot see through.**
  - variables built at runtime (`X=-rf; rm $X dir`), `eval "$CMD"`, base64 piped to a shell
  - aliases, functions or `PATH` changes made in an **earlier** tool call or in your shell startup files (AskFirst notices them only within the same command)
  - compiled programs, and deletes written in a language or API the rules don't list
- **Indirect execution.** `npm test`, `make`, git hooks, Docker entrypoints, downloaded scripts and programs that generate commands can do anything. AskFirst scans local script files and `package.json` scripts a command runs directly (up to 2 MB each, nested up to 6 levels). It does not follow Makefiles, task runners, imports or modules. A script can also change between the check and the run.
- **Unknown command runners.** A quoted command passed to a runner AskFirst doesn't know (for example `screen -X stuff`, `at`, `crontab`, or an unfamiliar remote CLI) is treated as plain data. A file written and then run indirectly (`sh -c "$(cat x.sh)"`) is not followed.
- **Trusted data commands.** Arguments of `echo`, `printf`, `Write-Output`, `git commit -m`, `gh --body`, grep patterns and `askfirst test` are never checked. Shadowing those commands is detected only inside the same command.
- **Parser limits.** The parser follows bash. zsh-only syntax may be read differently, and PowerShell is parsed more simply (uncertain cases fall back to raw-text matching, which asks more, not less).
- **Tools the hooks don't see.**
  - Codex documents that hosted tools and some specialised tool paths skip hooks.
  - Claude Code `Glob` and other unlisted tools pass.
  - `Grep` over a folder that *contains* `.env` is not caught unless the path or glob names it.
  - MCP coverage is limited as described [above](#which-tools-are-checked).
- **Hooks can be switched off.** AskFirst never runs, and cannot warn you, in any of these cases:
  - untrusted Codex hooks
  - `disableAllHooks` or `[features] hooks = false`
  - admin-managed hook policies
  - `--dangerously-bypass-hook-trust`
  - an agent without hook support
- **Same OS user.** The agent runs as you. AskFirst asks before the obvious ways to change its own config and hooks, but a determined process with your permissions can get around it. It is not a security boundary.
- **The popup shares the machine.** Anything that can produce real mouse clicks in your session can press Approve. AskFirst asks before the input-automation tools it knows, but not unknown or compiled ones, or processes started before you enabled the desktop provider. On Windows any same-integrity process, and on X11 any X client, can send input. The popup also cannot work over SSH, in a container, or with the screen locked, so matches are blocked until they time out.
- **You approve what you see.** Summaries are redacted and may be truncated.
- **False positives.** Some harmless commands still ask, for example `docker rm -f web`. Adjust the rules to your work.

**Recommendations:**

- Give agents **read-only database credentials**.
- Keep **backups** and use version control.
- Keep production credentials off development machines.
- Keep using the agent's own permission modes and sandboxing.

## Status

| Area | Status |
| --- | --- |
| Claude Code + Telegram on **Windows** | **Tested**: full flow with a real Claude Code session (init, hook, approve, reject) |
| Desktop popup on **Windows** | Popup tested directly: shown, approve click, reject on close and on Enter, timeout, and a full `askfirst check` run blocking on timeout. **Not yet tested inside a live agent session** |
| Claude Code on **macOS** and **Linux** | **Not tested** |
| Desktop popup on **macOS** (`osascript`) and **Linux** (`zenity`) | **Not tested**. Only the generated commands and result handling are covered by unit tests |
| **Codex** (any OS) | **Experimental, untested.** The hook config follows the Codex docs and source, but has not been run against a real Codex install |
| Automated tests | `npm test`: rule matching, shell parsing, desktop provider logic, hook install/uninstall, and end-to-end hook runs against a fake Telegram server |

## Uninstall

```sh
askfirst uninstall          # remove only AskFirst's hook entries (a backup is written first)
askfirst uninstall --purge  # also delete ~/.askfirst (config, log, state)
npm uninstall -g askfirst-cli
```

AskFirst's `protect-askfirst` rule asks before an agent runs these commands, so run them in your own terminal.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| `/hooks` does not show AskFirst | Start a **new** agent session after `init`. Check that `init` printed "Installed PreToolUse hook in ...". Check that `disableAllHooks` is not set (`init` warns if it is) |
| Codex ignores the hook | Open `/hooks` in Codex and trust the AskFirst hook. Repeat after every `askfirst init` |
| No Telegram message | Did you press **Start** in the bot chat? Is the chat ID right? Run `askfirst init --provider telegram` again; it sends a test message. Run `askfirst log` to see the error. Make sure no other program or webhook uses the same bot |
| Everything matching is blocked with "No notifier configured" | Run `askfirst init` |
| "config error" or "rule error" warnings | Fix `~/.askfirst/config.json` (invalid JSON or regex). Until then, the default rules apply and matches are blocked |
| Requests time out too fast or too slow | `askfirst init --timeout <seconds>` updates both the approval wait and the hook timeout |
| Agent says the hook timed out | AskFirst answers 30 s before the hook timeout that `init` wrote. If the agent still reports a timeout, the timeout in the agent settings was probably changed by hand. Re-run `askfirst init` |
| `MODULE_NOT_FOUND ... dist/src/cli.js` | You installed from `github:`. Reinstall from the tarball URL in [Install](#2-install) |
| Popup never appears (Linux) | Install `zenity`. Check that `DISPLAY` or `WAYLAND_DISPLAY` is set in the environment the agent runs in |
| Something harmless keeps asking | Run `askfirst test "<command>"` to see which rule matched, then edit or disable that rule |

## FAQ

**Why not just use the agent's built-in permissions?**
Use them; AskFirst does not replace them. Built-in prompts ask about tool *types* and command prefixes, appear only in the terminal you are sitting at, and are often switched to auto-approve so long tasks can run. AskFirst adds a second, narrower check: it ignores routine work, asks only about a short list of destructive patterns, can reach you on your phone, and blocks when you don't answer. It is pattern-based, so it misses things the built-in permission system or a sandbox would stop. Use both.

**Does approving in AskFirst skip the agent's own prompt?**
No. Approval only means "AskFirst has no objection". The agent's own permission system then decides as usual.

**Does anything leave my machine?**
With the Telegram provider, a redacted summary of matched actions (command, paths, rule names) goes to Telegram. File contents never do. With the desktop provider, nothing is sent anywhere.

**Is it on npm?**
Not yet. The name `askfirst` is taken on npm, so the package is called `askfirst-cli`. Install it from the tarball URL above.

## Contributing

Issues and pull requests are welcome. Please do not include tokens, chat IDs or real secrets in issues, logs or test fixtures.

```sh
git clone https://github.com/PranavTechie/askfirst
cd askfirst
npm install
npm test
```

- `npm test` builds with TypeScript and runs the full test suite with Node's built-in test runner.
- The compiled output in `dist/src` is committed so the tarball install needs no build step. After changing `src/`, run `npm run build` and commit `dist/src` together with the source.
- There are no runtime dependencies. Dev dependencies are `typescript` and `@types/node`.
- New approval channels implement the small interface in `src/notify/types.ts` (`verify`, `sendTest`, `requestApproval`). Telegram and the desktop popup are the two implementations today.

## License

MIT. See [LICENSE](LICENSE).
