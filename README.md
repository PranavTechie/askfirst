# AskFirst

AskFirst is a small open-source CLI that checks risky actions from AI coding agents (**Claude Code** and **Codex**) *before they run*. When one matches, it asks you to **Approve** or **Reject**, either in a Telegram message or in a native popup on your computer (the `desktop` provider), and waits for your answer.

```
⚠️ AskFirst: approval needed

Agent: Claude Code
Tool: Bash
Folder: /home/me/shop
Why: git push --force / -f / +refspec / --mirror, and git reset --hard

Command: git push --force origin main

Request 3f9a1c0be27d · auto-reject at 14:05:00 (~5 min)
        [ ✅ Approve ]  [ ❌ Reject ]
```

Everything that does not match a rule passes silently, and the agent's own permission system decides as usual.

**Approving does not override the agent's own permission checks.** AskFirst only ever adds a "no". It never answers "allow" to the agent. After you approve, Claude Code or Codex still applies its own permission rules and mode, so it may still ask you in the terminal or deny the action itself.

## Status

- **Claude Code:** the full flow (`init`, hook, Telegram approve/reject) has been tested on **Windows**. macOS and Linux have not been tested with a real agent yet.
- **Desktop popup provider:** the popup itself was tested on **Windows** (shown, times out, closing it and pressing Enter both reject, full `check` run blocks on timeout). The macOS (`osascript`) and Linux (`zenity`) popups have **not been tested** on a real machine; only their command lines and result handling are covered by unit tests.
- **Codex:** support is **experimental and untested**. The hook config follows the Codex docs and source, but it has not been run against a real Codex install.

> **AskFirst is a safety net, not a sandbox.** It cannot prevent every harmful action. See [What it cannot catch](#what-it-cannot-catch). Use it together with read-only database credentials, backups, version control and your agent's own permission settings.

## How it works

AskFirst installs itself as a `PreToolUse` [hook](https://code.claude.com/docs/en/hooks) in Claude Code and a `PreToolUse` [hook](https://developers.openai.com/codex/hooks) in Codex. The agent runs `askfirst check` before every tool call and passes the call as JSON on stdin.

1. AskFirst turns the call into a list of *actions*: shell commands, code, file reads, file writes, and MCP tool calls.
   - Shell commands are **parsed** (quotes, `$(...)`, pipes, `&&`, heredocs, redirects; a simpler PowerShell reading for the PowerShell tool). Rules see each command that would actually run, one at a time.
   - Text that is only data is not matched: arguments of `echo`/`printf`/`Write-Output`/`Write-Host`, `git commit -m`/`--message`/`--grep`, `gh --title`/`--body`, `grep`/`rg` patterns, the arguments of `askfirst test`, and heredocs written to a file (`cat > notes.md <<'EOF'`).
   - Code that a command hands to an interpreter **is** checked: `bash -c`, `sh -c`, `cmd /c`, `powershell -Command`/`-EncodedCommand`, `eval`, `node -e`, `python -c`, `ruby -e`, `perl -e`, `psql -c`, `mysql -e`, `sqlite3 db 'SQL'`, `ssh host 'cmd'`, `docker exec ... cmd`, `xargs`/`sudo`/`env`/`timeout` wrappers, heredocs or pipes into a shell or interpreter, and files written then run in the same command.
   - If the parser is unsure (syntax error, a command name built from variables, an unknown command runner, too deep nesting), AskFirst falls back to matching the raw text, as it did before.
2. If the command runs a local script (`bash x.sh`, `./x.sh`, `python x.py`, `node x.js`, `pwsh -File x.ps1`, `cmd /c x.bat`, `npm run <name>` / `yarn <name>` / `pnpm <name>`), AskFirst reads that file or `package.json` script and checks its contents too. It checks up to 3 levels of nesting.
3. The actions are matched against the rules in `~/.askfirst/config.json`.
4. **No match:** AskFirst exits 0 with no output, so nothing changes.
5. **Match:** AskFirst sends a redacted summary to Telegram, or shows it in a desktop popup, and waits.
   - **Approve:** exit 0 with no decision. This does **not** override the agent's own permission checks. The agent's normal permission flow continues, so it may still ask you or deny the action itself.
   - **Reject, timeout, network error, bad input, or internal error:** exit code 2. Both agents treat that as "block this tool call" and show the reason to the model.

### Desktop popup provider

Choose it with `askfirst init --provider desktop`. No extra packages are installed:

| OS | Popup | Requirement |
| --- | --- | --- |
| Windows | WinForms window run by the built-in Windows PowerShell 5.1 (`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`) | A logged-in desktop session |
| macOS | `/usr/bin/osascript` `display dialog` | A logged-in GUI session. Untested |
| Linux | `zenity --question` from `/usr/bin`, `/bin` or `/usr/local/bin` | `zenity` installed, and `DISPLAY` or `WAYLAND_DISPLAY` set. Untested |

- **Reject is the default.** Enter, Escape and the window's close button all reject. On macOS Reject is the default and cancel button; on Linux `--default-cancel` is used. On Windows the Approve button cannot be reached with the keyboard at all (mouse only) and is disabled for the first 1.2 seconds.
- **Fails closed.** Closing the popup, the timeout, no display or desktop session, `zenity` missing, the popup failing to start, or any unexpected output means **blocked**.
- **How the agent is kept from approving it through a shell command:**
  - The answer is read **only** from the output of the popup process the hook starts itself. There is no file, socket, port, environment variable or pending record that could carry an approval, unlike the Telegram provider's pending files.
  - On Windows and macOS the popup prints `APPROVE <token>`, where the token is 128 random bits generated for this one request. Anything else, including a bare `APPROVE` or another request's token, is an error and blocks.
  - The popup programs are started by absolute path, never looked up on `PATH`. The message is passed as base64 (Windows) or as argv (macOS, Linux, with `--no-markup`), never spliced into script source.
  - While the desktop provider is active, a built-in, always-on rule `desktop-input-automation` asks before anything that can fake mouse or keyboard input: `xdotool`, `ydotool`, `wtype`, `cliclick`, `osascript`, `wscript`/`cscript`, `SendKeys`/`SendInput`, `user32`, UI Automation, `pyautogui`, `pynput`, AutoHotkey, AutoIt, and MCP tools such as `mcp__computer-use__*`. That request itself opens a second popup, which you can reject.
- **Telegram is still the stronger choice.** The popup runs on the same computer and in the same user session as the agent. See [What it cannot catch](#what-it-cannot-catch).
- Several popups can be open at once (two agents, parallel tool calls). Each one answers only its own request.

### Two requests at the same time (Telegram)

Telegram allows only one reader of a bot's updates at a time, but several hook processes can be waiting at once (two agents, or parallel tool calls). AskFirst handles this like so:

- Each waiting process writes a pending record (`~/.askfirst/pending/<id>.json`) holding a random nonce and the Telegram message id.
- Exactly one process holds `~/.askfirst/poller.lock` and reads updates. It writes each decision into the file for the request it belongs to. If that process ends or dies, another waiting process takes over.
- A button press counts only if **all** of these hold:
  - It comes from the configured chat ID. In a private chat, it must also come from that user.
  - It carries that request's nonce.
  - It was pressed on that request's own message.
  - It arrives before the deadline, while the requesting process is still alive.
- The first valid answer wins. Later presses get "Already decided".

This behaviour is covered by an automated test against a fake Telegram server. The test includes presses from another chat, another user, a button replayed on another message, and a forged nonce.

## Requirements

- Node.js 18.17 or newer, with `node` on your `PATH`. The hook command is `node "<path>/cli.js" check ...`.
- Windows, macOS or Linux.
- For the Telegram provider: a Telegram account and a **dedicated** bot from [@BotFather](https://t.me/BotFather). The bot must not have a webhook, and no other program may read its updates.
- For the desktop provider: a logged-in desktop session. On Linux, `zenity`.
- Claude Code and/or Codex.
  - For full fail-closed behaviour you need **Claude Code 2.1.295+** and **Codex 0.173.0+**. See [Safety behaviour](#safety-behaviour).

## Install

AskFirst is not published to npm yet. The name `askfirst` is already taken on npm, so the package is named `askfirst-cli`. The command is `askfirst`.

Install from GitHub with the tarball URL. The compiled JavaScript is committed in `dist/src`, so nothing is built during install:

```sh
npm install -g https://github.com/PranavTechie/askfirst/archive/refs/heads/main.tar.gz
```

Or from a clone, by packing it first:

```sh
git clone https://github.com/PranavTechie/askfirst
cd askfirst
npm install
npm test
npm pack
npm install -g ./askfirst-cli-0.1.0.tgz
```

Then check it works:

```sh
askfirst --version
askfirst test "rm -rf build"
```

Notes:

- **Do not use `npm install -g github:PranavTechie/askfirst`.** With current npm (seen on npm 11.6.2), a global install from a *git* URL can leave `node_modules/askfirst-cli` as a link to a temporary clone in npm's cache. That clone is deleted afterwards, and `askfirst` then fails with `MODULE_NOT_FOUND ... dist/src/cli.js`. This is an npm problem ([npm/cli#3692](https://github.com/npm/cli/issues/3692)). The tarball URL above avoids it.
- `npm install -g .` from a clone also works, but npm links to the clone folder. If you move or delete the clone, the hook breaks. Use `npm pack` instead.
- Install it **globally**, not through `npx`. The hook points at the installed `cli.js`, and the npx cache can be deleted at any time.

## Set up

```sh
askfirst init
```

`init` first asks where approvals should appear: `telegram` or `desktop`. Pass `--provider telegram|desktop` to skip the question.

**Desktop:** `init` opens a test popup. You must press **Approve** in it; if it is rejected, closed, times out or cannot be shown, nothing is installed. Then it continues with steps 4 and 5 below.

**Telegram:**

1. Asks for the bot token and checks it with `getMe`. It refuses a bot that has a webhook.
2. Asks for your chat ID, or detects it: leave it empty, send any message to the bot, and press Enter.
3. **Sends a test message.** If that fails, nothing is installed.
4. Saves `~/.askfirst/config.json`. It keeps your existing rules unless you pass `--reset-rules`.
5. Installs the hook for each agent it finds (`~/.claude`, `~/.codex`, or the `claude`/`codex` binaries):
   - **Claude Code:** `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`).
   - **Codex:** `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`).
   - A timestamped backup (`*.askfirst-backup-<time>`) is written first. The hook is **merged** into your existing hooks. A file that is not valid JSON is left untouched.
   - `onFailure: "block"` is added only if the installed agent version supports it.

Non-interactive form:

```sh
askfirst init --provider telegram --token "$BOT_TOKEN" --chat-id 123456789 --agents claude,codex --timeout 300
askfirst init --provider desktop --agents claude --timeout 300
```

You can also pass the token and chat ID through the `ASKFIRST_TELEGRAM_BOT_TOKEN` and `ASKFIRST_TELEGRAM_CHAT_ID` environment variables.

### Codex: trust the hook

> Codex support is **experimental and untested** with a real Codex install. Check `askfirst log` and try a harmless matched command (for example `askfirst test` first, then ask Codex to run `git reset --hard` in a scratch repo) before you rely on it.

Codex skips new or changed hooks until you trust them. **Until you do, Codex is not protected.** After `askfirst init`:

1. Start Codex.
2. Open `/hooks`.
3. Review the AskFirst hook and trust it.

Run `/hooks` again after every `askfirst init`, because re-running init rewrites the hook.

### Claude Code

Start a new session after `init` and check `/hooks` to see the AskFirst `PreToolUse` hook.

### Timeouts

The approval wait defaults to **300 s**. The hook timeout written into the agent config is the approval wait **+ 60 s**. That way AskFirst always answers ("blocked: no approval") before the agent would kill the hook. If you edit `approvalTimeoutSeconds` by hand, run `askfirst init` again so the hook timeout follows. AskFirst also never waits longer than `hookTimeoutSeconds - 30`.

## Commands

| Command | What it does |
| --- | --- |
| `askfirst init [--provider telegram\|desktop]` | Set up Telegram or desktop popups, test them, install hooks |
| `askfirst test "rm -rf build"` | Show whether a command would be sent for approval. Nothing is run or sent |
| `askfirst test --read .env` / `--write PATH` / `--mcp server__tool --args '{...}'` / `--tool NAME --input '{...}'` | Same check for file reads, file writes, MCP calls, or any tool |
| `askfirst log [-n 50] [--json]` | Recent decisions (approved, rejected, timeout, error, not-configured) |
| `askfirst uninstall [--agents claude,codex] [--purge]` | Remove **only** AskFirst's hooks, with a backup first. `--purge` also deletes `~/.askfirst` |
| `askfirst check --agent claude-code\|codex` | The hook itself. Not for manual use |

## Default rules

All rules are regular expressions in `~/.askfirst/config.json`. You can edit, disable (`"enabled": false`) or add rules there. Each check states which kinds of actions it applies to:

- `shell`: one executed command, as parsed (data arguments are replaced by `…`).
- `code`: code given to an interpreter (`bash -c`, `node -e`, `psql -c`, ...), the contents of scanned scripts, and the raw command whenever the parser is unsure.
- `file_read`, `file_write`, `mcp`, `other`.

**One built-in exemption.** `recursive-or-force-delete` stays silent for a plain `rm -r`/`rm -rf` only when *every* target is exactly `"$VAR"` and `VAR` was set earlier in the **same command** from `mktemp -d` (`d=$(mktemp -d) && ... ; rm -rf "$d"`, also inside `trap '...' EXIT`). Anything else still asks: unquoted `$d`, `"$d/sub"`, `"$d"/*`, an extra target, a reassigned variable, a conditional assignment (`cd x && d=$(mktemp -d)`), a subshell, `mktemp` without `-d` or with `-u` or a relative template, `sudo` or other wrappers, a function named `mktemp`/`rm` or a PATH change in the same command, or a variable from an earlier tool call.

**Upgrading from 0.1 configs.** Configs now carry `"rulesVersion": 2`. If your rules are still the untouched 0.1 defaults, they are replaced with the new defaults automatically. If you edited them, your rules are kept and every check on `shell` also gets `code`, so nothing you protected before is lost.

| Rule id | Catches (examples) |
| --- | --- |
| `recursive-or-force-delete` | `rm -rf`, `rm -r`, `rm --force`, `Remove-Item -Recurse/-Force` (and aliases), `rd /s`, `rmdir /s`, `del /s /q /f`, `find -delete`, `find -exec rm`, `git clean -f`, `shred`, `rimraf`, `shutil.rmtree`, `fs.rmSync(..., {recursive: true})`, `os.RemoveAll`, `mkfs`, `dd of=/dev/...` |
| `sql-destructive` | `DROP TABLE/DATABASE/SCHEMA/...`, `TRUNCATE`, `DELETE FROM`, `dropdb`, `FLUSHALL`, `db.x.deleteMany(`, `prisma migrate reset`, `--force-reset`, `rails db:drop`, `manage.py flush`. Applies to shell commands **and MCP tool arguments** |
| `git-force-push-or-hard-reset` | `git push --force`, `-f`, `--force-with-lease`, `+refspec`, `--mirror`, and `git reset --hard` |
| `secrets-access` | Any read, write or mention of `.env` / `.env.*` (but not `.env.example`, `.sample` or `.template`), `.envrc`, private keys (`id_rsa`, `*.pem`, `*.key`, `*.p12`, ...), `~/.ssh/`, `~/.aws/credentials`, `.netrc`, `.npmrc`, `.git-credentials`, `credentials.json`, service-account JSON, `~/.kube/config`, `secrets.yml` |
| `production-deploy` | `vercel --prod`, `netlify deploy --prod`, `fly deploy`, `git push heroku/production`, `kubectl`/`helm` changes mentioning prod, `terraform`/`tofu apply/destroy`, `pulumi up`, `cdk deploy`, `serverless`/`firebase`/`eb deploy`, `wrangler deploy`, `gcloud ... deploy`, `railway up`, `npm`/`cargo`/`gem` publish, `deploy ... prod` |
| `protect-askfirst` | Anything touching `~/.askfirst`, writes to `.claude/settings*.json`, `managed-settings.json`, `.codex/hooks.json`/`config.toml`/`requirements.toml`, `disableAllHooks`, `--dangerously-bypass-hook-trust`, `askfirst uninstall/init`, `npm uninstall askfirst-cli`, killing `node` processes, and AskFirst's own install directory. The install-directory check is always on, even if you delete the rule |

Tools that are checked:

- **Claude Code:**
  - `Bash` and `PowerShell` (as commands, plus the scripts they run)
  - `Read`, `Grep` (as file reads)
  - `Write`, `Edit`, `MultiEdit`, `NotebookEdit` (as file writes)
  - `WebFetch` (URL only)
  - every `mcp__*` tool (tool name and all argument values)
- **Codex:**
  - `Bash`, including unified exec (as commands, plus the scripts they run)
  - `apply_patch` (the file paths in the patch headers, as file writes)
  - every `mcp__*` tool

Every other tool passes without checks. That includes `Glob`, `Task`, `TodoWrite`, `WebSearch`, and Codex's other function tools.

## Safety behaviour

| Situation | Result |
| --- | --- |
| No rule matches | Passes silently. The agent's own permissions apply |
| You press Approve | Passes to the agent's own permission flow. It does **not** override the agent's permission checks, so the agent may still ask or deny |
| You press Reject | **Blocked** |
| No answer before the deadline | **Blocked**. The Telegram message is edited to say so; the popup closes itself |
| Desktop popup closed, Enter or Escape pressed, no display, `zenity` missing, popup failed to start, unexpected popup output | **Blocked** |
| Telegram unreachable when sending; 3 failed polls in a row; any API error | **Blocked** |
| AskFirst hits an internal error, unreadable input, or a broken config | **Blocked** (exit 2). A broken config or invalid regex makes AskFirst fall back to the default rules and block every match until you fix it |
| No notifier configured | Matched actions are **blocked** |
| The hook process cannot start (e.g. `node` missing) or is killed by the agent | **Blocked only with `onFailure: "block"`**, which needs Claude Code ≥ 2.1.295 / Codex ≥ 0.173.0. On older versions the agent **lets the action run**. `askfirst init` tells you which case you are in |

Sources:

- **Claude Code:** the [hooks reference](https://code.claude.com/docs/en/hooks) documents:
  - exit 2 blocks a `PreToolUse` call
  - other exit codes and timeouts do *not* block unless `onFailure: "block"` is set ("Requires Claude Code v2.1.295 or later")
  - command hooks default to a 600 s timeout
- **Codex:**
  - [docs](https://developers.openai.com/codex/hooks):
    - exit 2 blocks
    - default timeout 600 s
    - hooks must be trusted in `/hooks`
  - `onFailure` is not on the docs page yet. It was added in openai/codex PR #62831 and first shipped in `rust-v0.173.0`.

## Privacy and secrets

- **No file contents are ever sent.** For file tools, only the path is sent. For `apply_patch`, only the file paths. For scripts, only the script path. MCP arguments named `content`, `text`, `body`, `patch`, `new_string`, etc. are shown as `[omitted]`. Heredoc bodies are removed from commands.
- Commands, paths and MCP arguments are **redacted** before they are sent to Telegram, shown in a popup, or written to the log. The redaction covers:
  - API keys (OpenAI, Anthropic, GitHub, GitLab, Slack, AWS, Google, Stripe, npm)
  - JWTs, Bearer/Basic tokens, Telegram bot tokens
  - passwords in URLs
  - `--password`/`--token` style flags and `mysql -p...`
  - `KEY=value` pairs with secret-looking names
  - long random strings
  - PEM private keys
- Long commands are truncated.
- Your bot token is stored in plain text in `~/.askfirst/config.json`, written with mode `0600` (owner-only on macOS/Linux; on Windows the file inherits your user profile's permissions). The default `protect-askfirst` rule asks before an agent reads or changes it.
- The log (`~/.askfirst/log.jsonl`) records only matched actions: redacted summary, rule ids, decision and wait time. It rotates at 5 MB.

## What it cannot catch

Please read this before relying on AskFirst.

- **Pattern matching is not understanding.** AskFirst parses shell syntax but does not run or understand programs. These slip past easily:
  - variables (`X=-rf; rm $X dir`), `eval "$CMD"`
  - aliases, functions or PATH changes made in an **earlier** tool call or in your shell rc files
  - base64 piped to a shell
  - deletes written in a language or API the rules don't list
  - compiled binaries

  The only decoding it does is PowerShell `-EncodedCommand` and bash `$'...'`.
- **Risks added by the shell parser (since rules version 2).** Treating some text as data means AskFirst trusts its reading of the command:
  - Arguments of `echo`, `printf`, `Write-Output`, git `-m`/`--grep`, gh `--title`/`--body`, grep patterns, and `askfirst test` are never checked. If `echo` or `git` is shadowed by a function or alias defined in the same command, AskFirst notices and checks the raw text. It cannot see one defined earlier or a different binary on your PATH.
  - A quoted, multi-word string passed to a command runner AskFirst doesn't know (for example `screen -X stuff`, `at`, `crontab`, or an unfamiliar remote CLI's `-c`) is treated as one opaque argument and not matched.
  - A file written and then run indirectly in the same command (for example `sh -c "$(cat x.sh)"`) is not followed.
  - The `mktemp` exemption assumes `mktemp` and `rm` are the real programs.
  - PowerShell reading is simpler than bash. Method calls, scriptblocks, and loops often fall back to raw-text matching (which asks more, not less).
  - The parser follows bash. zsh-only or rare syntax may be read differently from your real shell.
- **Indirect execution.** A harmless-looking command can run harmful code that AskFirst never sees:
  - `npm test`, `make`, `cargo build`, git hooks, test fixtures, Docker entrypoints
  - scripts downloaded at runtime
  - programs that generate commands

  Script scanning only follows direct, local, existing script files and `package.json` scripts (3 levels, 2 MB per file). It does not follow Makefiles, `just`, task runners, imports, or modules.
- **Time of check vs. time of use.** A script can change between the check and the run.
- **Tools the hooks don't see.**
  - Codex documents that hosted tools (e.g. web search) and "some specialized tool paths" skip the hook path.
  - Claude Code `Glob` and other non-listed tools are not checked.
  - `Grep` over a folder that *contains* `.env` is not caught unless the path or glob names it.
  - For MCP tools, AskFirst only sees the arguments, not what the server does with them.
- **Hooks can be off.** If any of these happen, AskFirst never runs and cannot tell you:
  - Codex hooks are not trusted in `/hooks`, or were changed and need re-trust
  - `disableAllHooks` or `[features] hooks = false` is set
  - an admin enforces managed-only hooks
  - you start an agent with `--dangerously-bypass-hook-trust` or a settings override
  - you run an agent that doesn't support hooks
- **Old agent versions fail open on hook crashes.** See [Safety behaviour](#safety-behaviour).
- **Same OS user.** The agent runs as you. AskFirst protects the obvious paths to its own config and hooks, but a determined process with your permissions can get around it. It is not a sandbox or a security boundary.
- **You approve what you see.** The Telegram summary is redacted and may be truncated. If you approve something you didn't read carefully, it runs.
- **Group chats.** If you use a group chat ID, any member of the group can press Approve.
- **Redaction is best effort.** Unusual secret formats can still appear in a message or the log.
- **The desktop popup shares the computer with the agent.** Anything that can produce real mouse clicks in your session can press Approve. AskFirst asks before the input-automation tools it knows (see [Desktop popup provider](#desktop-popup-provider)), but it cannot catch:
  - a compiled program, an unknown tool, or a script in a language the patterns don't cover that moves the mouse
  - a background process started **before** you switched to the desktop provider, or started in a way AskFirst didn't see
  - on Windows, any process at the same integrity level can send input to the popup; on Linux under X11, any X client can
  - you clicking Approve by reflex. The popup steals focus, so a keystroke meant for your editor lands on Reject, but a stray click on Approve counts.

  If an agent may run untrusted code, use the Telegram provider: approval then happens on another device.
- **The popup needs a desktop.** Over SSH, in a container, in a service session or with the screen locked, it cannot be shown or answered, so every matched action is blocked until it times out.
- **Telegram is a dependency** when you use it. If Telegram is down, matched actions are blocked, which stops the agent. That is on purpose.
- **False positives.** Some harmless commands match, e.g. `docker rm -f`, or an `echo` that mentions `rm -rf`. Edit the rules to fit your work.

**Recommendations:**

- Give agents **read-only database credentials**.
- Keep **backups** and use version control.
- Keep production credentials off development machines.
- Use the agent's own permission modes and sandboxing.
- Treat AskFirst as one extra layer, not the only one.

## Uninstall

```sh
askfirst uninstall          # removes only AskFirst's hook entries (backup first)
askfirst uninstall --purge  # also deletes ~/.askfirst (config, log, state)
npm uninstall -g askfirst-cli
```

In Codex, `/hooks` will no longer list the hook.

## Development

```sh
npm install
npm test     # builds, then runs unit tests and end-to-end hook tests against a fake Telegram server
```

The compiled output in `dist/src` is committed, so that installing from the GitHub tarball needs no build step. After changing anything in `src/`, run `npm run build` and commit the updated `dist/src` together with the source.

The only runtime dependency is Node's standard library. Dev dependencies are `typescript` and `@types/node`.

The notification channel sits behind a small interface (`src/notify/types.ts`: `verify`, `sendTest`, `requestApproval`). Telegram and the desktop popup (`src/notify/desktop.ts`) are implemented.

## License

MIT. See [LICENSE](LICENSE).
