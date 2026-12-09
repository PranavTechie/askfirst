#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { EXIT_BLOCK, readStdin, runCheck } from "./check.js";
import { cmdInit, cmdLog, cmdTest, cmdUninstall } from "./commands.js";
import { packageRoot } from "./paths.js";
const HELP = `AskFirst: ask a human (Telegram or a desktop popup) before Claude Code or Codex runs a risky action.

Usage:
  askfirst init [--provider telegram|desktop] [--token T] [--chat-id ID] [--agents claude,codex] [--timeout SECONDS] [--reset-rules]
      Choose Telegram or desktop popups, test them, install PreToolUse hooks
      (existing settings are backed up and merged, never replaced).
  askfirst test "<command>" [--cwd DIR] [--agent claude|codex]
  askfirst test --read PATH | --write PATH | --mcp TOOL [--args JSON] | --tool NAME --input JSON
      Show whether an action would be sent for approval. Nothing is run or sent.
  askfirst log [-n 20] [--json]
      Show recent decisions.
  askfirst uninstall [--agents claude,codex] [--purge]
      Remove only AskFirst's hooks. --purge also deletes ~/.askfirst.
  askfirst check --agent claude-code|codex
      The hook itself. Reads the agent's JSON on stdin. Not for manual use.

Config: ~/.askfirst/config.json (rules are editable)   Log: ~/.askfirst/log.jsonl
`;
function version() {
    try {
        return JSON.parse(readFileSync(`${packageRoot()}/package.json`, "utf8")).version;
    }
    catch {
        return "unknown";
    }
}
const out = (s = "") => process.stdout.write(`${s}\n`);
async function main(argv) {
    const [cmd, ...rest] = argv;
    switch (cmd) {
        case "check": {
            const { values } = parseArgs({ args: rest, options: { agent: { type: "string" } }, strict: false });
            const agent = values.agent === "codex" ? "codex" : values.agent === "claude-code" || values.agent === "claude" ? "claude-code" : null;
            if (!agent) {
                process.stderr.write("AskFirst: check needs --agent claude-code or --agent codex. Blocking.\n");
                return EXIT_BLOCK;
            }
            return runCheck(agent, {
                stdin: () => readStdin(),
                stdout: (s) => process.stdout.write(`${s}\n`),
                stderr: (s) => process.stderr.write(`${s}\n`),
            });
        }
        case "init": {
            const { values } = parseArgs({
                args: rest,
                options: {
                    provider: { type: "string" },
                    token: { type: "string" },
                    "chat-id": { type: "string" },
                    agents: { type: "string" },
                    timeout: { type: "string" },
                    "reset-rules": { type: "boolean" },
                },
            });
            return cmdInit({ provider: values.provider, token: values.token, chatId: values["chat-id"], agents: values.agents, timeout: values.timeout, resetRules: values["reset-rules"] }, out);
        }
        case "test": {
            const { values, positionals } = parseArgs({
                args: rest,
                allowPositionals: true,
                options: {
                    agent: { type: "string" },
                    cwd: { type: "string" },
                    read: { type: "string" },
                    write: { type: "string" },
                    mcp: { type: "string" },
                    args: { type: "string" },
                    tool: { type: "string" },
                    input: { type: "string" },
                },
            });
            const agent = values.agent === "codex" ? "codex" : "claude-code";
            return cmdTest(positionals, { ...values, agent }, out);
        }
        case "log": {
            const { values } = parseArgs({ args: rest, options: { n: { type: "string", short: "n" }, json: { type: "boolean" } } });
            return cmdLog(values, out);
        }
        case "uninstall": {
            const { values } = parseArgs({ args: rest, options: { agents: { type: "string" }, purge: { type: "boolean" } } });
            return cmdUninstall(values, out);
        }
        case "--version":
        case "-v":
        case "version":
            out(version());
            return 0;
        case undefined:
        case "help":
        case "--help":
        case "-h":
            out(HELP);
            return 0;
        default:
            out(`Unknown command "${cmd}".\n`);
            out(HELP);
            return 1;
    }
}
const isCheck = process.argv[2] === "check";
if (isCheck) {
    // The hook must fail closed: any unexpected error blocks the action.
    const failClosed = (e) => {
        process.stderr.write(`Blocked by AskFirst: internal error (${e?.message ?? String(e)}).\n`);
        process.exit(EXIT_BLOCK);
    };
    process.on("uncaughtException", failClosed);
    process.on("unhandledRejection", failClosed);
}
main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
}, (e) => {
    process.stderr.write(`${isCheck ? "Blocked by AskFirst: internal error" : "Error"}: ${e?.message ?? String(e)}\n`);
    process.exitCode = isCheck ? EXIT_BLOCK : 1;
});
