import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const SCRIPT_INTERPRETERS = new Set([
    "bash", "sh", "zsh", "dash", "ksh", "fish", "busybox",
    "python", "python2", "python3", "py", "pypy", "pypy3",
    "node", "nodejs", "deno", "bun", "tsx", "ts-node", "esno",
    "ruby", "perl", "php", "lua", "rscript", "groovy", "osascript",
]);
const POWERSHELLS = new Set(["powershell", "pwsh"]);
const PREFIXES = new Set(["sudo", "doas", "env", "time", "nohup", "exec", "command", "builtin", "nice", "xargs", "timeout", "caffeinate"]);
const SOURCE_WORDS = new Set(["source", ".", "call", "&", "start", "invoke-expression"]);
const SCRIPT_EXT = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd|py|js|mjs|cjs|ts|mts|rb|pl|php)$/i;
/** Split into command segments on ; && || | & and newlines, outside of quotes. */
export function splitSegments(command) {
    const segs = [];
    let cur = "";
    let quote = null;
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (quote) {
            cur += ch;
            if (ch === quote)
                quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
            // Keep PowerShell's call operator "& ./x.ps1" when it starts a segment.
            if (ch === "&" && cur.trim() === "" && command[i + 1] !== "&") {
                cur += ch;
                continue;
            }
            if (cur.trim())
                segs.push(cur.trim());
            cur = "";
            continue;
        }
        cur += ch;
    }
    if (cur.trim())
        segs.push(cur.trim());
    return segs;
}
/** Whitespace tokenizer that understands single and double quotes. */
export function tokenize(segment) {
    const tokens = [];
    let cur = "";
    let quote = null;
    let has = false;
    for (const ch of segment) {
        if (quote) {
            if (ch === quote)
                quote = null;
            else
                cur += ch;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            has = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (has || cur)
                tokens.push(cur);
            cur = "";
            has = false;
            continue;
        }
        cur += ch;
        has = true;
    }
    if (has || cur)
        tokens.push(cur);
    return tokens;
}
function baseCmd(tok) {
    return path.basename(tok.replace(/\\/g, "/")).toLowerCase().replace(/\.exe$/, "");
}
function looksLikePath(tok) {
    return /[\\/]/.test(tok) || SCRIPT_EXT.test(tok);
}
function expandHome(p) {
    if (p === "~")
        return os.homedir();
    if (p.startsWith("~/") || p.startsWith("~\\"))
        return path.join(os.homedir(), p.slice(2));
    return p;
}
/** Candidate script paths and npm script names referenced by one segment. */
function candidates(segment) {
    const paths = [];
    const npmScripts = [];
    const toks = tokenize(segment);
    let i = 0;
    // Skip env assignments and wrappers like sudo/env/time.
    while (i < toks.length) {
        const t = toks[i];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
            i++;
            continue;
        }
        if (PREFIXES.has(baseCmd(t))) {
            i++;
            while (i < toks.length && toks[i].startsWith("-"))
                i++;
            continue;
        }
        break;
    }
    const first = toks[i];
    if (first === undefined)
        return { paths, npmScripts };
    const cmd = baseCmd(first);
    const rest = toks.slice(i + 1);
    if (SOURCE_WORDS.has(cmd) || SOURCE_WORDS.has(first.toLowerCase())) {
        // Skip flags such as `start /b` or `source -x`.
        const target = rest.find((t) => !t.startsWith("-") && !/^\/[a-z]+$/i.test(t));
        if (target)
            paths.push(target);
        return { paths, npmScripts };
    }
    if (SCRIPT_INTERPRETERS.has(cmd)) {
        for (let j = 0; j < rest.length; j++) {
            const t = rest[j];
            if (t === "-c" || t === "-e" || t === "--eval" || t === "-m" || t === "-p" || t === "--print")
                break; // inline code or module
            if (t === "run" && (cmd === "deno" || cmd === "bun"))
                continue;
            if (t.startsWith("-"))
                continue;
            paths.push(t);
            break;
        }
        return { paths, npmScripts };
    }
    if (POWERSHELLS.has(cmd)) {
        for (let j = 0; j < rest.length; j++) {
            const t = rest[j];
            const lower = t.toLowerCase();
            if (/^-f(?:i|il|ile)?$/.test(lower) && rest[j + 1]) {
                paths.push(rest[j + 1]);
                break;
            }
            if (/^-c(?:o|om|omm|omma|omman|ommand)?$/.test(lower)) {
                // powershell -Command "& ./x.ps1" / -Command ./x.ps1
                const inner = rest.slice(j + 1).join(" ");
                for (const seg of splitSegments(inner))
                    paths.push(...candidates(seg).paths);
                break;
            }
            if (!t.startsWith("-") && /\.ps1$/i.test(t)) {
                paths.push(t);
                break;
            }
        }
        return { paths, npmScripts };
    }
    if (cmd === "cmd") {
        const idx = rest.findIndex((t) => /^\/[ck]$/i.test(t));
        if (idx >= 0 && rest[idx + 1]) {
            const inner = rest.slice(idx + 1).join(" ");
            for (const seg of splitSegments(inner))
                paths.push(...candidates(seg).paths);
        }
        return { paths, npmScripts };
    }
    if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn" || cmd === "bun") {
        const args = rest.filter((t) => !t.startsWith("-"));
        const sub = args[0];
        if (sub === undefined)
            return { paths, npmScripts };
        if (sub === "run" || sub === "run-script" || sub === "rum" || sub === "urn") {
            if (args[1])
                npmScripts.push(args[1]);
        }
        else if (["test", "t", "tst", "start", "stop", "restart"].includes(sub)) {
            npmScripts.push(sub === "t" || sub === "tst" ? "test" : sub);
        }
        else if (cmd !== "npm" && cmd !== "bun") {
            // `yarn build` / `pnpm build` run package.json scripts directly.
            npmScripts.push(sub);
        }
        return { paths, npmScripts };
    }
    if (looksLikePath(first))
        paths.push(first);
    return { paths, npmScripts };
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
/** Resolve the scripts a command would run. Only files that exist are returned. */
export function findScripts(command, cwd) {
    const out = [];
    for (const seg of splitSegments(command)) {
        const { paths, npmScripts } = candidates(seg);
        for (const raw of paths) {
            if (!raw || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw))
                continue;
            const expanded = expandHome(raw.replace(/^\$\{?HOME\}?/, os.homedir()).replace(/^\$env:USERPROFILE/i, os.homedir()));
            const abs = path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
            const text = readSmallFile(abs);
            if (text === null)
                continue;
            out.push({ file: abs, label: `script ${abs}`, text, cwd });
        }
        if (npmScripts.length) {
            const pj = findPackageJson(cwd);
            if (!pj)
                continue;
            let scripts = {};
            try {
                scripts = JSON.parse(fs.readFileSync(pj, "utf8")).scripts ?? {};
            }
            catch {
                continue;
            }
            for (const name of npmScripts) {
                for (const key of [`pre${name}`, name, `post${name}`]) {
                    const body = scripts[key];
                    if (typeof body === "string") {
                        out.push({ file: pj, label: `package.json script "${key}" (${pj})`, text: body, cwd: path.dirname(pj) });
                    }
                }
            }
        }
    }
    return out;
}
