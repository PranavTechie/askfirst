import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliEntryPath } from "./paths.js";
import { parseShell } from "./shellparse.js";
/**
 * Turns a shell command into the actions that would actually execute:
 *  - "shell": one executed simple command, rendered from its argv. Quoted words that contain
 *    spaces are joined with "␣" so text inside quoted data cannot form a command; arguments that
 *    are known to be pure data (echo, commit messages, grep patterns, `askfirst test`) are "…".
 *  - "code": program text handed to an interpreter (bash -c, node -e, python -c, psql -c, scripts,
 *    heredocs fed to a shell). Matched as raw text, like before.
 * Whenever something cannot be resolved with confidence (parse error, a command name built from a
 * variable, eval of a variable, too much nesting), the raw text is added as "code" too, so the
 * result is never weaker than plain text matching for those cases.
 */
export const OPAQUE_SPACE = "␣";
export const DATA_MARK = "…";
const MAX_DEPTH = 6;
const MAX_STEPS = 400;
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "ash", "yash", "fish", "busybox"]);
const POWERSHELLS = new Set(["powershell", "pwsh"]);
const DB_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "sqlite", "duckdb", "sqlcmd", "mongosh", "mongo", "clickhouse", "clickhouse-client", "cqlsh", "snowsql", "cockroach", "redis-cli", "bq"]);
const CODE_INTERPRETERS = {
    node: /^(?:-e|--eval|-p|--print|-pe)$/,
    nodejs: /^(?:-e|--eval|-p|--print|-pe)$/,
    bun: /^(?:-e|--eval|-p|--print)$/,
    tsx: /^(?:-e|--eval|-p|--print)$/,
    "ts-node": /^(?:-e|--eval|-p|--print)$/,
    python: /^-[a-zA-Z]*c$/,
    python2: /^-[a-zA-Z]*c$/,
    python3: /^-[a-zA-Z]*c$/,
    py: /^-[a-zA-Z]*c$/,
    pypy: /^-[a-zA-Z]*c$/,
    pypy3: /^-[a-zA-Z]*c$/,
    perl: /^-[a-zA-Z]*[eE]$/,
    ruby: /^-[a-zA-Z]*e$/,
    php: /^-r$/,
    lua: /^-e$/,
    rscript: /^-e$/,
    r: /^-e$/,
    julia: /^-e$/,
    osascript: /^-e$/,
    groovy: /^-e$/,
};
const SCRIPT_RUNNERS = new Set([
    ...Object.keys(CODE_INTERPRETERS), "deno", "esno", "lua", "osascript", "php",
]);
const DB_CODE_FLAGS = /^(?:-c|--command|-e|--execute|-Q|-q|--query|--eval|-cmd|-i|-f|--file)$/;
const GENERIC_CODE_FLAGS = /^(?:--command|--execute|--eval|--query|--sql)$/;
const DATA_COMMANDS = new Set(["echo", "printf", "write-host", "write-output", "write-information", "write-verbose", "write-debug", "write-warning", "out-host", "print"]);
const GREP_LIKE = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "findstr", "select-string", "sls"]);
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "time", "coproc", "esac", "elseif", "try", "catch", "finally", "begin", "process", "end"]);
const HEADERS = new Set(["for", "select", "case", "foreach", "switch", "param", "filter"]);
const VAR_MUTATORS = new Set(["unset", "read", "export", "declare", "local", "typeset", "readonly", "mapfile", "readarray", "getopts", "let"]);
const SHELL_EXT = /\.(?:sh|bash|zsh|ksh|command)$/i;
const PS_EXT = /\.(?:ps1|psm1)$/i;
const CMD_EXT = /\.(?:bat|cmd)$/i;
const SCRIPT_EXT = /\.(?:sh|bash|zsh|ksh|command|ps1|psm1|bat|cmd|py|js|mjs|cjs|ts|mts|rb|pl|php|lua)$/i;
const SPECIAL_NAMES = "echo|printf|print|git|gh|grep|egrep|fgrep|rg|ag|ack|sed|askfirst|askfirst-cli|rm|mktemp|cat|tee|write-output|write-host|command|builtin|env|sudo|xargs|node";
/** function/alias definitions that shadow commands with special handling. */
const SHADOWING = new RegExp(String.raw `(?:^|[\s;&|(){}])(?:function\s+)?(?:${SPECIAL_NAMES})\s*\(\s*\)|\bfunction\s+(?:${SPECIAL_NAMES})\b|\balias\s+(?:-\S+\s+)?(?:${SPECIAL_NAMES})=|\b(?:set-alias|new-alias|sal|nal)\b`, "i");
/** Changes to how command names resolve, which would let `mktemp` be something else. */
const PATH_TAMPERING = /\bPATH\s*\+?=|\bhash\s+-p\b|\benable\s+-f\b|\bexport\s+-f\b|\bBASH_ENV\b|\bENV\s*=/;
const WRAPPERS = {
    sudo: { argOpts: ["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U", "-T", "--user", "--group"] },
    doas: { argOpts: ["-u", "-C"] },
    env: { argOpts: ["-u", "-C", "--unset", "--chdir"], envWords: true },
    "cross-env": { envWords: true },
    time: {},
    nohup: {},
    exec: { argOpts: ["-a"] },
    command: {},
    builtin: {},
    nice: { argOpts: ["-n", "--adjustment"] },
    ionice: { argOpts: ["-c", "-n", "-p", "-t"] },
    stdbuf: { argOpts: ["-i", "-o", "-e"] },
    timeout: { argOpts: ["-s", "-k", "--signal", "--kill-after"], positionals: 1 },
    xargs: { argOpts: ["-I", "-i", "-n", "-P", "-L", "-l", "-d", "-E", "-e", "-s", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--replace", "--max-lines", "--eof"] },
    chronic: {},
    unbuffer: {},
    setsid: {},
    caffeinate: { argOpts: ["-t", "-w"] },
    torsocks: {},
    proxychains: { argOpts: ["-f"] },
    proxychains4: { argOpts: ["-f"] },
    strace: { argOpts: ["-o", "-p", "-e", "-s", "-u", "-E"] },
    ltrace: { argOpts: ["-o", "-p", "-e", "-s", "-u"] },
    catchsegv: {},
    chroot: { positionals: 1 },
    taskset: { positionals: 1 },
    flock: { argOpts: ["-w", "-E", "--timeout", "--conflict-exit-code"], positionals: 1 },
    npx: { argOpts: ["-p", "--package", "-c", "--call"] },
    bunx: { argOpts: ["-p", "--package"] },
    pnpx: {},
    dotenv: { argOpts: ["-e", "-c", "-v"], dashDash: true },
    doppler: { dashDash: true },
    "aws-vault": { dashDash: true },
    infisical: { dashDash: true },
    op: { dashDash: true },
    kubectl: { dashDash: true },
    oc: { dashDash: true },
};
/** Two-word wrappers: `<tool> <sub> [opts] cmd ...` */
const SUB_WRAPPERS = {
    npm: { exec: { argOpts: ["-p", "--package", "-w", "--workspace"] }, x: { argOpts: ["-p", "--package"] } },
    pnpm: { exec: {}, dlx: {} },
    yarn: { exec: {}, dlx: { argOpts: ["-p", "--package"] } },
    bun: { x: {} },
    uv: { run: { argOpts: ["--with", "--python", "-p", "--project", "--directory", "--env-file"] } },
    poetry: { run: {} },
    pipenv: { run: {} },
    conda: { run: { argOpts: ["-n", "--name", "-p", "--prefix"] } },
    bundle: { exec: {} },
    mise: { exec: { dashDash: true }, x: { dashDash: true } },
    docker: { exec: { argOpts: ["-e", "--env", "-u", "--user", "-w", "--workdir", "--env-file", "--detach-keys"], positionals: 1 } },
    podman: { exec: { argOpts: ["-e", "--env", "-u", "--user", "-w", "--workdir", "--env-file", "--detach-keys"], positionals: 1 } },
};
const SSH_ARG_OPTS = new Set(["-p", "-i", "-l", "-o", "-F", "-J", "-L", "-R", "-D", "-E", "-b", "-c", "-e", "-m", "-O", "-Q", "-S", "-W", "-w", "-B"]);
export function newContext(cwd) {
    return { cwd, actions: [], scripts: [], written: new Map(), seen: new Set(), steps: 0 };
}
function push(ctx, a) {
    const key = `${a.kind}\u0000${a.source}\u0000${a.text}\u0000${(a.exempt ?? []).join(",")}`;
    if (ctx.seen.has(key))
        return;
    ctx.seen.add(key);
    ctx.actions.push(a);
}
function pushCode(ctx, text, source) {
    if (text.trim())
        push(ctx, { kind: "code", text, source });
}
export function commandName(w) {
    if (!w)
        return "";
    return path.basename(w.value.replace(/\\/g, "/")).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, "");
}
function isOption(w) {
    return /^-/.test(w.value) && w.value !== "-" && w.value !== "--";
}
function expandHome(p) {
    if (p === "~")
        return os.homedir();
    if (p.startsWith("~/") || p.startsWith("~\\"))
        return path.join(os.homedir(), p.slice(2));
    return p.replace(/^\$\{?HOME\}?(?=[\\/]|$)/, os.homedir()).replace(/^\$env:USERPROFILE(?=[\\/]|$)/i, os.homedir());
}
function resolvePath(p, cwd) {
    if (!p || /^[a-z][a-z0-9+.-]*:\/\//i.test(p))
        return null;
    const e = expandHome(p);
    if (/\$/.test(e))
        return null;
    return path.resolve(cwd, e);
}
function readSmallFile(p) {
    try {
        const st = fs.statSync(p);
        if (!st.isFile() || st.size > MAX_SCRIPT_BYTES)
            return null;
        return fs.readFileSync(p, "utf8");
    }
    catch {
        return null;
    }
}
/** Render argv for rule matching. */
export function render(words, data, redirects) {
    const parts = words.map((w, i) => (data.has(i) ? DATA_MARK : w.value.replace(/\s+/g, OPAQUE_SPACE)));
    for (const r of redirects)
        parts.push(`${r.op} ${r.target.value.replace(/\s+/g, OPAQUE_SPACE)}`);
    return parts.join(" ");
}
/** True if raw is exactly "$(mktemp -d ...)" creating a fresh directory with an absolute path. */
export function isMktempDir(raw) {
    const m = /^"?(?:\$\(\s*(mktemp(?:\s+[^()`$;&|<>"']*)?)\s*\)|`\s*(mktemp(?:\s+[^()`$;&|<>"']*)?)\s*`)"?$/.exec(raw);
    if (!m)
        return false;
    const toks = (m[1] ?? m[2] ?? "").trim().split(/\s+/).slice(1);
    let dir = false;
    let located = false;
    let template = false;
    for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t === "--directory")
            dir = true;
        else if (t === "-u" || t === "--dry-run" || /^-[a-z]*u/.test(t))
            return false;
        else if (t === "-p") {
            located = true;
            i++;
            if (toks[i] === undefined)
                return false;
        }
        else if (t === "--tmpdir" || t.startsWith("--tmpdir="))
            located = true;
        else if (t === "-q" || t === "--quiet" || t.startsWith("--suffix=")) { /* ok */ }
        else if (/^-[dqt]+$/.test(t)) {
            if (t.includes("d"))
                dir = true;
            if (t.includes("t"))
                located = true;
        }
        else if (t.startsWith("-"))
            return false;
        else {
            if (template)
                return false;
            template = true;
        }
    }
    return dir && (!template || located);
}
function skipSpec(words, start, spec) {
    let i = start;
    let positionals = spec.positionals ?? 0;
    while (i < words.length) {
        const w = words[i];
        const v = w.value;
        if (spec.dashDash) {
            const dd = words.findIndex((x, k) => k >= i && x.value === "--");
            return dd >= 0 ? dd + 1 : words.length;
        }
        if (v === "--")
            return i + 1;
        if (spec.envWords && /^[A-Za-z_][A-Za-z0-9_]*=/.test(v)) {
            i++;
            continue;
        }
        if (isOption(w)) {
            i += spec.argOpts?.includes(v) ? 2 : 1;
            continue;
        }
        if (positionals > 0) {
            positionals--;
            i++;
            continue;
        }
        return i;
    }
    return i;
}
function unwrap(words) {
    let eff = words;
    let wrapped = false;
    for (let guard = 0; guard < 8 && eff.length; guard++) {
        const name = commandName(eff[0]);
        const spec = WRAPPERS[name];
        const sub = SUB_WRAPPERS[name]?.[eff[1]?.value ?? ""];
        const start = spec ? skipSpec(eff, 1, spec) : sub ? skipSpec(eff, 2, sub) : -1;
        // No wrapped command found (e.g. `kubectl apply ...` without "--"): it is the command itself.
        if (start >= 0 && start < eff.length) {
            eff = eff.slice(start);
            wrapped = true;
            continue;
        }
        if (name === "&" || name === ".\\") {
            eff = eff.slice(1);
            wrapped = true;
            continue;
        }
        break;
    }
    return { eff, wrapped };
}
/** Indices of words that are pure data for this command (never executed or used as paths). */
function samePath(a, b) {
    const n = (p) => path.resolve(p).replace(/\\/g, "/");
    const caseless = process.platform === "win32" || process.platform === "darwin";
    return caseless ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
}
/** `node <path>` where path is AskFirst's own CLI entry. */
function isAskfirstEntry(p, cwd) {
    if (!p)
        return false;
    const abs = resolvePath(p, cwd);
    if (!abs)
        return false;
    return samePath(abs, cliEntryPath()) || /askfirst[^\\/]*[\\/](?:.*[\\/])?dist[\\/]src[\\/]cli\.js$/i.test(abs);
}
function dataIndices(eff, cwd) {
    const data = new Set();
    const name = commandName(eff[0]);
    const all = (from) => { for (let i = from; i < eff.length; i++)
        data.add(i); };
    if (DATA_COMMANDS.has(name)) {
        // printf -v VAR keeps VAR visible; everything else is output text.
        all(1);
        return data;
    }
    const isAskfirst = name === "askfirst" || name === "askfirst-cli" ||
        ((name === "node" || name === "nodejs") && isAskfirstEntry(eff[1]?.value, cwd));
    if (isAskfirst) {
        const sub = name.startsWith("askfirst") ? 1 : 2;
        if (eff[sub]?.value === "test")
            all(sub + 1);
        return data;
    }
    if (name === "git") {
        let i = 1;
        while (i < eff.length && isOption(eff[i]))
            i += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(eff[i].value) ? 2 : 1;
        const sub = eff[i]?.value;
        if (sub === "grep") {
            markPattern(eff, i + 1, data);
            return data;
        }
        for (let j = i + 1; j < eff.length; j++) {
            const v = eff[j].value;
            if (v === "-m" || v === "--message" || v === "--grep" || v === "--author" || v === "-S" || v === "-G") {
                data.add(j + 1);
                j++;
            }
            else if (/^(?:-m.+|--message=|--grep=|--author=)/.test(v))
                data.add(j);
        }
        return data;
    }
    if (name === "gh") {
        for (let j = 1; j < eff.length; j++) {
            const v = eff[j].value;
            if (["-t", "--title", "-b", "--body", "-m", "--message", "-n", "--notes", "--subject"].includes(v)) {
                data.add(j + 1);
                j++;
            }
            else if (/^--(?:title|body|message|notes|subject)=/.test(v))
                data.add(j);
        }
        return data;
    }
    if (GREP_LIKE.has(name))
        markPattern(eff, 1, data);
    return data;
}
function markPattern(eff, from, data) {
    let explicit = false;
    for (let j = from; j < eff.length; j++) {
        const v = eff[j].value;
        if (v === "-e" || v === "--regexp" || /^-pattern$/i.test(v)) {
            data.add(j + 1);
            explicit = true;
            j++;
        }
        else if (/^--regexp=/.test(v)) {
            data.add(j);
            explicit = true;
        }
    }
    if (explicit)
        return;
    const argOpts = new Set(["-A", "-B", "-C", "-m", "-f", "-d", "-D", "-g", "--glob", "-t", "--type", "-T", "--type-not", "--max-count", "--include", "--exclude", "-Path", "-path", "-literalpath"]);
    for (let j = from; j < eff.length; j++) {
        const w = eff[j];
        if (w.value === "--") {
            if (j + 1 < eff.length)
                data.add(j + 1);
            return;
        }
        if (isOption(w)) {
            if (argOpts.has(w.value))
                j++;
            continue;
        }
        data.add(j);
        return;
    }
}
function joinWords(words) {
    return words.map((w) => w.value).join(" ");
}
export function analyzeShell(text, dialect, ctx, source, depth = 0, inherited) {
    if (!text.trim())
        return;
    if (depth > MAX_DEPTH || ++ctx.steps > MAX_STEPS || text.length > 200_000) {
        pushCode(ctx, text, `${source} (too large or deeply nested to analyse)`);
        return;
    }
    const r = parseShell(text, dialect);
    if (!r.ok) {
        pushCode(ctx, text, `${source} (could not be parsed: ${r.error})`);
        return;
    }
    for (const sub of r.substitutions)
        analyzeShell(sub, dialect, ctx, `${source} › $(…)`, depth + 1);
    // Redefining a command that AskFirst treats specially (data commands, rm, mktemp) makes the
    // special handling unsafe: check the raw text and drop the mktemp exemption.
    let uncertain = SHADOWING.test(text);
    const mktempVars = new Set(uncertain || PATH_TAMPERING.test(text) ? [] : inherited ?? []);
    const exemptionAllowed = !uncertain && !PATH_TAMPERING.test(text);
    const pipelines = [];
    let cur = [];
    for (const c of r.commands) {
        cur.push(c);
        if (c.sep !== "|") {
            pipelines.push(cur);
            cur = [];
        }
    }
    if (cur.length)
        pipelines.push(cur);
    for (const p of pipelines) {
        let upstream = [];
        for (let k = 0; k < p.length; k++) {
            const res = analyzeSimple(p[k], dialect, ctx, source, depth, exemptionAllowed ? mktempVars : new Set(), p.length, upstream);
            if (res.uncertain)
                uncertain = true;
            upstream = res.stdout;
        }
    }
    if (uncertain)
        pushCode(ctx, text, `${source} (contains a command AskFirst cannot resolve, checked as raw text)`);
}
function analyzeSimple(c, dialect, ctx, source, depth, mktempVars, pipelineLength, stdinFromPipe) {
    const ps = dialect === "powershell";
    let words = c.words.slice();
    let conditional = c.depth > 0 || !["", ";", "\n"].includes(c.prevSep) || pipelineLength > 1;
    // Shell syntax keywords and headers
    while (words.length && KEYWORDS.has(ps ? words[0].value.toLowerCase() : words[0].value) && !words[0].quoted) {
        words = words.slice(1);
        conditional = true;
    }
    if (words[0]?.value === "function" && !words[0].quoted) {
        // function f { body... : analyse the body part that shares this line
        const brace = words.findIndex((w) => w.value === "{" && !w.quoted);
        words = brace >= 0 ? words.slice(brace + 1) : [];
        conditional = true;
    }
    const head = words[0]?.value.toLowerCase() ?? "";
    if (HEADERS.has(head) && !words[0].quoted) {
        if ((head === "for" || head === "select") && words[1])
            mktempVars.delete(words[1].value);
        return { uncertain: false, stdout: [] };
    }
    // Assignments
    const assignments = [];
    if (ps) {
        if (words[0]?.value.startsWith("$") && /^[+\-*/?]?\??=$/.test(words[1]?.value ?? "")) {
            mktempVars.delete(words[0].value.slice(1));
            words = words.slice(2);
        }
        else if (words[0] && /^\$[\w:]+=/.test(words[0].value)) {
            words = words.slice(1);
        }
    }
    else {
        while (words.length && /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(words[0].raw)) {
            const w = words[0];
            const eq = w.raw.indexOf("=");
            assignments.push({ name: w.raw.slice(0, eq).replace(/\[.*$/, "").replace(/\+$/, ""), raw: w.raw.slice(eq + 1) });
            words = words.slice(1);
        }
    }
    if (!words.length) {
        for (const a of assignments) {
            if (!conditional && isMktempDir(a.raw))
                mktempVars.add(a.name);
            else
                mktempVars.delete(a.name);
        }
        // Redirect-only commands such as `> file` still count.
        if (c.redirects.length)
            push(ctx, { kind: "shell", text: render([], new Set(), c.redirects), source });
        return { uncertain: false, stdout: [] };
    }
    for (const a of assignments)
        mktempVars.delete(a.name); // VAR=x cmd: be conservative
    const argv0name = commandName(words[0]);
    if (VAR_MUTATORS.has(argv0name)) {
        for (const w of words.slice(1))
            mktempVars.delete(w.value.split("=")[0].replace(/^-.*/, ""));
    }
    const { eff, wrapped } = unwrap(words);
    const result = { uncertain: false, stdout: [] };
    if (!eff.length)
        return result;
    // A command name that comes from a variable or substitution cannot be resolved.
    // (In PowerShell a leading $var without & is an expression, not a command.)
    if (eff[0].hasExpansion && !(ps && !wrapped && eff[0].value.startsWith("$")))
        result.uncertain = true;
    // PowerShell method calls such as [IO.Directory]::Delete(...) are not argv commands.
    if (ps && c.call)
        result.uncertain = true;
    // A command name containing spaces (e.g. after `env -S "rm -rf /"`) is not resolvable.
    if (/\s/.test(eff[0].value))
        result.uncertain = true;
    const name = commandName(eff[0]);
    const data = dataIndices(eff, ctx.cwd);
    // mktemp exemption: plain `rm` whose only targets are "$VAR" set from `mktemp -d` earlier.
    const exempt = [];
    if (!ps && !wrapped && assignments.length === 0 && words[0].value === "rm") {
        const targets = eff.slice(1).filter((w) => !(/^-[rRfvdI]+$/.test(w.value) || ["--recursive", "--force", "--verbose", "--dir", "--", "--one-file-system", "--preserve-root"].includes(w.value)));
        const allTemp = targets.length > 0 && targets.every((w) => {
            const m = /^"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?"$/.exec(w.raw);
            return m !== null && mktempVars.has(m[1]);
        });
        if (allTemp)
            exempt.push("recursive-or-force-delete");
    }
    // The executed command itself.
    const rendered = render(eff, data, c.redirects);
    push(ctx, { kind: "shell", text: rendered, source, ...(exempt.length ? { exempt } : {}) });
    if (wrapped)
        push(ctx, { kind: "shell", text: render(words, dataIndices(words, ctx.cwd), c.redirects), source });
    // `node <askfirst>/dist/src/cli.js uninstall` is the same as `askfirst uninstall`.
    if ((name === "node" || name === "nodejs") && isAskfirstEntry(eff[1]?.value, ctx.cwd)) {
        const asCli = [{ ...eff[0], value: "askfirst" }, ...eff.slice(2)];
        push(ctx, { kind: "shell", text: render(asCli, dataIndices(asCli, ctx.cwd), c.redirects), source });
    }
    // Code handed to shells and interpreters anywhere in argv (also after wrappers like docker run).
    for (let k = 0; k < eff.length; k++) {
        if (data.has(k))
            continue;
        inlineCode(eff.slice(k), dialect, ctx, source, depth, k === 0 ? mktempVars : undefined, k === 0);
    }
    // Scripts that this command runs.
    for (const ref of scriptRefs(eff, ctx.cwd))
        scanScript(ref, ctx, depth);
    // Stdin: heredocs, here-strings and piped data from echo/printf/cat.
    const stdin = [...c.heredocs.map((h) => h.body), ...stdinFromPipe];
    const executor = stdinExecutor(eff);
    if (stdin.length && executor) {
        const body = stdin.join("\n");
        if (executor === "code")
            pushCode(ctx, body, `${source} › stdin of ${name}`);
        else
            analyzeShell(body, executor, ctx, `${source} › stdin of ${name}`, depth + 1);
    }
    else if (stdin.length && !isDataSink(name)) {
        // Unknown consumer of a heredoc: be conservative and check it as code.
        pushCode(ctx, stdin.join("\n"), `${source} › input of ${name}`);
    }
    // What this command writes (for files executed later in the same command, and for pipes).
    let out = [];
    if (DATA_COMMANDS.has(name))
        out = [eff.slice(1).map((w) => w.value).join(" ")];
    else if (name === "cat" || name === "tee" || name === "type" || name === "get-content" || name === "gc") {
        out = [...stdin];
        for (const w of eff.slice(1)) {
            if (isOption(w) || name === "tee")
                continue;
            const p = resolvePath(w.value, ctx.cwd);
            const content = p ? ctx.written.get(p) ?? readSmallFile(p) : null;
            if (content !== null && content !== undefined)
                out.push(content);
        }
    }
    const targets = [];
    for (const r of c.redirects)
        if (/^(?:>|>>|>\||&>|&>>)$/.test(r.op) && !r.target.hasExpansion)
            targets.push(r.target.value);
    if (name === "tee")
        for (const w of eff.slice(1))
            if (!isOption(w) && !w.hasExpansion)
                targets.push(w.value);
    for (const t of targets) {
        const p = resolvePath(t, ctx.cwd);
        if (!p)
            continue;
        if (out.length)
            ctx.written.set(p, (c.redirects.some((r) => r.op === ">>" && r.target.value === t) ? `${ctx.written.get(p) ?? readSmallFile(p) ?? ""}\n` : "") + out.join("\n"));
        else
            ctx.written.delete(p);
    }
    result.stdout = targets.length && name !== "tee" ? [] : out;
    return result;
}
function isDataSink(name) {
    return new Set(["cat", "tee", "git", "gh", "wc", "head", "tail", "sort", "uniq", "less", "more", "type", "base64", "jq", "grep", "rg", "sed", "awk", "diff", "patch", "clip", "pbcopy", "xclip", "out-file", "set-content", "add-content"]).has(name)
        && name !== "awk";
}
/** If this command executes what it reads on stdin, return how to interpret it. */
function stdinExecutor(eff) {
    const name = commandName(eff[0]);
    const positionals = eff.slice(1).filter((w) => !isOption(w));
    const hasFlag = (re) => eff.slice(1).some((w) => re.test(w.value));
    if (SHELLS.has(name)) {
        if (hasFlag(/^-[a-zA-Z]*c[a-zA-Z]*$/))
            return null;
        if (name === "busybox")
            return eff[1] && SHELLS.has(commandName(eff[1])) ? "bash" : null;
        return positionals.length === 0 || hasFlag(/^-[a-zA-Z]*s[a-zA-Z]*$/) ? "bash" : null;
    }
    if (POWERSHELLS.has(name)) {
        const i = eff.findIndex((w) => /^-c(?:o|om|omm|omma|omman|ommand)?$/i.test(w.value));
        return i >= 0 && eff[i + 1]?.value === "-" ? "powershell" : positionals.length === 0 ? "powershell" : null;
    }
    if (name === "iex" || name === "invoke-expression")
        return eff.length === 1 ? "powershell" : null;
    if (name === "cmd")
        return hasFlag(/^\/[ckr]$/i) ? null : "bash";
    if (name in CODE_INTERPRETERS || name === "deno") {
        if (hasFlag(CODE_INTERPRETERS[name] ?? /^$/))
            return null;
        return positionals.length === 0 || positionals[0].value === "-" ? "code" : null;
    }
    if (DB_CLIENTS.has(name))
        return "code";
    if (name === "xargs" || name === "parallel")
        return null;
    return null;
}
/** Inline code passed to an interpreter at the start of `argv`. */
function inlineCode(argv, dialect, ctx, source, depth, mktempVars, isHead) {
    const name = commandName(argv[0]);
    const rest = argv.slice(1);
    const valueAfter = (re) => {
        const out = [];
        for (let i = 0; i < rest.length; i++) {
            const v = rest[i].value;
            const eqm = /^(--[\w-]+)=(.*)$/s.exec(v);
            if (eqm && re.test(eqm[1]))
                out.push(eqm[2]);
            else if (re.test(v) && rest[i + 1]) {
                out.push(rest[i + 1].value);
                i++;
            }
        }
        return out;
    };
    if (SHELLS.has(name)) {
        let args = rest;
        if (name === "busybox" && args[0] && SHELLS.has(commandName(args[0])))
            args = args.slice(1);
        for (let i = 0; i < args.length; i++) {
            const w = args[i];
            if (!isOption(w))
                break;
            if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(w.value) && args[i + 1]) {
                analyzeShell(args[i + 1].value, "bash", ctx, `${source} › ${name} -c`, depth + 1);
                break;
            }
        }
        return;
    }
    if (POWERSHELLS.has(name)) {
        for (let i = 0; i < rest.length; i++) {
            const v = rest[i].value;
            if (/^-c(?:o|om|omm|omma|omman|ommand)?$/i.test(v)) {
                analyzeShell(rest.slice(i + 1).map((w) => w.value).join(" "), "powershell", ctx, `${source} › ${name} -Command`, depth + 1);
                return;
            }
            if (/^-e(?:c|n|nc|nco|ncod|ncode|ncoded|ncodedc|ncodedco|ncodedcom|ncodedcomm|ncodedcomma|ncodedcomman|ncodedcommand)?$/i.test(v) && rest[i + 1]) {
                const decoded = Buffer.from(rest[i + 1].value, "base64").toString("utf16le");
                analyzeShell(decoded, "powershell", ctx, `${source} › decoded PowerShell -EncodedCommand`, depth + 1);
                return;
            }
            if (/^-f(?:i|il|ile)?$/i.test(v))
                return;
            if (!v.startsWith("-")) {
                if (PS_EXT.test(v))
                    return; // script, handled by scriptRefs
                analyzeShell(rest.slice(i).map((w) => w.value).join(" "), "powershell", ctx, `${source} › ${name}`, depth + 1);
                return;
            }
        }
        return;
    }
    if (name === "cmd") {
        const i = rest.findIndex((w) => /^\/[ckr]$/i.test(w.value));
        if (i >= 0)
            analyzeShell(rest.slice(i + 1).map((w) => w.value).join(" "), "bash", ctx, `${source} › cmd /c`, depth + 1);
        return;
    }
    if (name === "eval" || name === "iex" || name === "invoke-expression" || name === "watch") {
        const args = name === "watch" ? rest.slice(skipSpec(argv, 1, { argOpts: ["-n", "--interval", "-d", "--differences"] }) - 1) : rest;
        if (name === "watch" && args.some((w) => w.value === "-x" || w.value === "--exec"))
            return;
        if (args.some((w) => w.hasExpansion))
            pushCode(ctx, joinWords(args), `${source} › ${name} (dynamic)`);
        analyzeShell(joinWords(args), name === "iex" || name === "invoke-expression" ? "powershell" : dialect, ctx, `${source} › ${name}`, depth + 1);
        return;
    }
    if (name === "trap" && isHead) {
        const first = rest.find((w) => !isOption(w));
        if (first)
            analyzeShell(first.value, dialect, ctx, `${source} › trap`, depth + 1, mktempVars);
        return;
    }
    if (name === "su" || name === "runuser" || name === "script" || name === "flock" || name === "sg") {
        for (const code of valueAfter(/^(?:-c|--command)$/))
            analyzeShell(code, "bash", ctx, `${source} › ${name} -c`, depth + 1);
        return;
    }
    if (name === "ssh") {
        let i = 0;
        while (i < rest.length && isOption(rest[i]))
            i += SSH_ARG_OPTS.has(rest[i].value) ? 2 : 1;
        const remote = rest.slice(i + 1);
        if (remote.length)
            analyzeShell(joinWords(remote), "bash", ctx, `${source} › ssh remote command`, depth + 1);
        return;
    }
    // Remote / terminal runners that take a command string.
    if ((name === "heroku" && rest[0]?.value === "run") || (name === "tmux" && rest[0]?.value === "send-keys")) {
        const args = rest.slice(1).filter((w) => !isOption(w));
        analyzeShell(joinWords(args), "bash", ctx, `${source} › ${name} ${rest[0].value}`, depth + 1);
        return;
    }
    if (name === "vagrant" || name === "fly" || name === "flyctl") {
        for (const code of valueAfter(/^(?:-c|-C|--command)$/))
            analyzeShell(code, "bash", ctx, `${source} › ${name} command`, depth + 1);
        return;
    }
    if (name === "parallel") {
        const end = rest.findIndex((w) => w.value === ":::" || w.value === "::::");
        analyzeShell(joinWords(rest.slice(0, end < 0 ? rest.length : end).filter((w) => !isOption(w))), "bash", ctx, `${source} › parallel`, depth + 1);
        return;
    }
    if (name === "npx" || name === "find") {
        // npx -c "cmd" runs a shell command; find -exec is visible in the rendered command already.
        if (name === "npx")
            for (const code of valueAfter(/^(?:-c|--call)$/))
                analyzeShell(code, "bash", ctx, `${source} › npx -c`, depth + 1);
        return;
    }
    if (name === "deno" && rest[0]?.value === "eval") {
        if (rest[1])
            pushCode(ctx, rest.slice(1).map((w) => w.value).join(" "), `${source} › inline deno code`);
        return;
    }
    const re = CODE_INTERPRETERS[name];
    if (re) {
        for (const code of valueAfter(re))
            pushCode(ctx, code, `${source} › inline ${name} code`);
        return;
    }
    if (name === "awk" || name === "gawk" || name === "mawk" || name === "nawk") {
        if (rest.some((w) => w.value === "-f"))
            return;
        const prog = rest.find((w, i) => !isOption(w) && !(i > 0 && ["-F", "-v"].includes(rest[i - 1].value)));
        if (prog)
            pushCode(ctx, prog.value, `${source} › awk program`);
        return;
    }
    if (DB_CLIENTS.has(name)) {
        for (const code of valueAfter(DB_CODE_FLAGS)) {
            pushCode(ctx, code, `${source} › ${name} SQL`);
        }
        if (name === "sqlite3" || name === "sqlite" || name === "duckdb") {
            const pos = rest.filter((w) => !isOption(w));
            if (pos.length > 1)
                pushCode(ctx, pos.slice(1).map((w) => w.value).join(" "), `${source} › ${name} SQL`);
        }
        if (name === "bq")
            pushCode(ctx, rest.filter((w) => !isOption(w)).map((w) => w.value).join(" "), `${source} › bq`);
        return;
    }
    if (isHead) {
        for (const code of valueAfter(GENERIC_CODE_FLAGS))
            pushCode(ctx, code, `${source} › ${name} ${"--command/--execute/--eval/--query/--sql"}`);
        // e.g. heroku pg:psql -c "..."
        if (name === "heroku")
            for (const code of valueAfter(/^(?:-c|--command)$/))
                pushCode(ctx, code, `${source} › heroku -c`);
    }
}
function scriptDialect(file, text, viaShell) {
    if (viaShell || SHELL_EXT.test(file) || CMD_EXT.test(file))
        return "bash";
    if (PS_EXT.test(file))
        return "powershell";
    const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(text);
    if (shebang) {
        const interp = path.basename(shebang[1]) === "env" ? shebang[2] ?? "" : path.basename(shebang[1]);
        if (SHELLS.has(interp))
            return "bash";
        if (POWERSHELLS.has(interp))
            return "powershell";
        return "code";
    }
    return SCRIPT_EXT.test(file) ? "code" : "bash";
}
function scriptRefs(eff, cwd) {
    const out = [];
    const name = commandName(eff[0]);
    const rest = eff.slice(1);
    if (name === "source" || name === "." || name === "call" || name === "start" || name === "&") {
        const t = rest.find((w) => !isOption(w) && !/^\/[a-z]+$/i.test(w.value));
        if (t)
            out.push({ path: t.value, viaShell: name === "source" || name === "." });
        return out;
    }
    if (SHELLS.has(name)) {
        let args = rest;
        if (name === "busybox" && args[0] && SHELLS.has(commandName(args[0])))
            args = args.slice(1);
        if (args.some((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w.value)))
            return out;
        const t = args.find((w) => !isOption(w));
        if (t)
            out.push({ path: t.value, viaShell: true });
        return out;
    }
    if (SCRIPT_RUNNERS.has(name) || name === "deno" || name === "bun" || name === "tsx") {
        const re = CODE_INTERPRETERS[name];
        for (let j = 0; j < rest.length; j++) {
            const w = rest[j];
            if ((re && re.test(w.value)) || ["-m", "--module"].includes(w.value))
                return out;
            if ((name === "deno" || name === "bun") && w.value === "run")
                continue;
            if (isOption(w))
                continue;
            out.push({ path: w.value, viaShell: false });
            return out;
        }
        return out;
    }
    if (POWERSHELLS.has(name)) {
        for (let j = 0; j < rest.length; j++) {
            const v = rest[j].value;
            if (/^-f(?:i|il|ile)?$/i.test(v) && rest[j + 1]) {
                out.push({ path: rest[j + 1].value, viaShell: false });
                return out;
            }
            if (/^-c/i.test(v)) {
                const first = rest[j + 1]?.value.replace(/^&\s*/, "");
                if (first && PS_EXT.test(first.split(/\s+/)[0]))
                    out.push({ path: first.split(/\s+/)[0], viaShell: false });
                return out;
            }
            if (!v.startsWith("-") && PS_EXT.test(v)) {
                out.push({ path: v, viaShell: false });
                return out;
            }
        }
        return out;
    }
    if (name === "cmd") {
        const i = rest.findIndex((w) => /^\/[ckr]$/i.test(w.value));
        const t = i >= 0 ? rest[i + 1] : undefined;
        if (t && CMD_EXT.test(t.value.split(/\s+/)[0]))
            out.push({ path: t.value.split(/\s+/)[0], viaShell: false });
        return out;
    }
    if (name === "npm" || name === "pnpm" || name === "yarn" || name === "bun") {
        const args = rest.filter((w) => !isOption(w)).map((w) => w.value);
        const sub = args[0];
        if (sub === undefined)
            return out;
        if (["run", "run-script", "rum", "urn"].includes(sub)) {
            if (args[1])
                out.push({ npmScript: args[1] });
        }
        else if (["test", "t", "tst", "start", "stop", "restart"].includes(sub))
            out.push({ npmScript: sub === "t" || sub === "tst" ? "test" : sub });
        else if (name === "yarn" || name === "pnpm")
            out.push({ npmScript: sub });
        return out;
    }
    const v = eff[0].value;
    if (/[\\/]/.test(v) || SCRIPT_EXT.test(v))
        out.push({ path: v, viaShell: false });
    return out;
}
function findPackageJson(start) {
    let dir = path.resolve(start);
    for (;;) {
        const p = path.join(dir, "package.json");
        if (fs.existsSync(p))
            return p;
        const parent = path.dirname(dir);
        if (parent === dir)
            return null;
        dir = parent;
    }
}
function scanScript(ref, ctx, depth) {
    if ("npmScript" in ref) {
        const pj = findPackageJson(ctx.cwd);
        if (!pj)
            return;
        let scripts = {};
        try {
            scripts = JSON.parse(fs.readFileSync(pj, "utf8")).scripts ?? {};
        }
        catch {
            return;
        }
        for (const key of [`pre${ref.npmScript}`, ref.npmScript, `post${ref.npmScript}`]) {
            const body = scripts[key];
            if (typeof body !== "string")
                continue;
            const label = `package.json script "${key}" (${pj})`;
            if (ctx.scripts.includes(label))
                continue;
            ctx.scripts.push(label);
            const saved = ctx.cwd;
            ctx.cwd = path.dirname(pj);
            analyzeShell(body, "bash", ctx, label, depth + 1);
            ctx.cwd = saved;
        }
        return;
    }
    const abs = resolvePath(ref.path, ctx.cwd);
    if (!abs)
        return;
    // AskFirst's own entry point. Its install directory is already covered by protect-askfirst.
    if (samePath(abs, cliEntryPath()))
        return;
    const text = ctx.written.get(abs) ?? readSmallFile(abs);
    if (text === null || text === undefined)
        return;
    const label = `script ${abs}`;
    if (ctx.scripts.includes(label))
        return;
    ctx.scripts.push(label);
    const d = scriptDialect(abs, text, ref.viaShell);
    if (d === "code")
        pushCode(ctx, text, label);
    else
        analyzeShell(text, d, ctx, label, depth + 1);
}
export function analyzeCommand(command, dialects, cwd) {
    const ctx = newContext(cwd);
    for (const d of dialects) {
        ctx.written = new Map();
        analyzeShell(command, d, ctx, "command");
    }
    return { actions: ctx.actions, scripts: ctx.scripts };
}
