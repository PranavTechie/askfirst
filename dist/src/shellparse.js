/**
 * A small, conservative shell lexer/parser for bash-like shells and PowerShell.
 *
 * It splits a command line into simple commands (argv words, redirects, heredocs)
 * and collects the code of every command substitution so that it can be checked too.
 * It is not a full shell implementation. Anything it cannot parse with confidence
 * makes `ok` false, and callers then fall back to matching the raw text.
 */
class ParseError extends Error {
}
/** Read a balanced $( ... ) body starting after "(". Returns [body, indexAfterClosingParen]. */
function readBalanced(s, start, dialect) {
    let depth = 1;
    let i = start;
    const heredocs = [];
    while (i < s.length) {
        const ch = s[i];
        if (dialect === "bash" && ch === "<" && s[i + 1] === "<" && s[i + 2] !== "<") {
            // Remember heredoc delimiters so their bodies (which may hold stray quotes) are skipped.
            const m = /^<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(s.slice(i));
            if (m) {
                heredocs.push(m[2]);
                i += m[0].length;
                continue;
            }
        }
        if (ch === "\n" && heredocs.length) {
            i++;
            while (heredocs.length) {
                const delim = heredocs.shift();
                for (;;) {
                    const nl = s.indexOf("\n", i);
                    const line = s.slice(i, nl < 0 ? s.length : nl).replace(/\r$/, "").replace(/^\t+/, "");
                    i = nl < 0 ? s.length : nl + 1;
                    if (line === delim)
                        break;
                    if (nl < 0)
                        throw new ParseError(`unterminated heredoc ${delim}`);
                }
            }
            continue;
        }
        if (ch === "\\" && dialect === "bash") {
            i += 2;
            continue;
        }
        if (ch === "`" && dialect === "powershell") {
            i += 2;
            continue;
        }
        if (ch === "'") {
            const end = s.indexOf("'", i + 1);
            if (end < 0)
                throw new ParseError("unterminated ' inside substitution");
            i = end + 1;
            continue;
        }
        if (ch === '"') {
            i++;
            while (i < s.length && s[i] !== '"') {
                if ((s[i] === "\\" && dialect === "bash") || (s[i] === "`" && dialect === "powershell"))
                    i++;
                i++;
            }
            if (i >= s.length)
                throw new ParseError('unterminated " inside substitution');
            i++;
            continue;
        }
        if (ch === "(")
            depth++;
        else if (ch === ")") {
            depth--;
            if (depth === 0)
                return [s.slice(start, i), i + 1];
        }
        i++;
    }
    throw new ParseError("unterminated $(");
}
/** Find `$( )` and backtick substitutions in text that bash would expand (heredoc bodies, double quotes). */
function substitutionsIn(text, dialect, out) {
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === "\\" && dialect === "bash") {
            i++;
            continue;
        }
        if (ch === "$" && text[i + 1] === "(") {
            if (text[i + 2] === "(" && dialect === "bash") {
                const [, end] = readBalanced(text, i + 2, dialect);
                i = end; // arithmetic $(( ))
                continue;
            }
            const [body, end] = readBalanced(text, i + 2, dialect);
            out.push(body);
            i = end - 1;
            continue;
        }
        if (ch === "`" && dialect === "bash") {
            const end = text.indexOf("`", i + 1);
            if (end < 0)
                throw new ParseError("unterminated backtick");
            out.push(text.slice(i + 1, end));
            i = end;
        }
    }
}
export function parseShell(input, dialect = "bash") {
    const commands = [];
    const substitutions = [];
    try {
        parseInto(input, dialect, commands, substitutions);
        return { ok: true, commands, substitutions };
    }
    catch (e) {
        return { ok: false, error: e.message, commands, substitutions };
    }
}
function parseInto(s, dialect, commands, subs) {
    const ps = dialect === "powershell";
    let depth = 0;
    let prevSep = "";
    let cmd = { words: [], redirects: [], heredocs: [], sep: "", prevSep: "", depth: 0 };
    let word = null;
    let pendingRedirect = null;
    const pendingHeredocs = [];
    const startWord = () => {
        if (!word)
            word = { value: "", raw: "", quoted: false, hasExpansion: false };
        return word;
    };
    const endWord = () => {
        if (!word)
            return;
        const w = word;
        word = null;
        if (pendingRedirect) {
            const op = pendingRedirect;
            pendingRedirect = null;
            if (op === "<<" || op === "<<-") {
                pendingHeredocs.push({ delim: w.value, strip: op === "<<-", expand: !w.quoted, cmd });
                return;
            }
            if (op === "<<<") {
                cmd.heredocs.push({ body: w.value, kind: "herestring" });
                return;
            }
            cmd.redirects.push({ op, target: w });
            return;
        }
        cmd.words.push(w);
    };
    const endCommand = (sep) => {
        endWord();
        if (pendingRedirect)
            throw new ParseError(`missing target after ${pendingRedirect}`);
        if (cmd.words.length || cmd.redirects.length || cmd.heredocs.length || pendingHeredocs.some((h) => h.cmd === cmd)) {
            cmd.sep = sep;
            cmd.prevSep = prevSep;
            cmd.depth = depth;
            commands.push(cmd);
            prevSep = sep;
        }
        else if (sep !== "\n" || prevSep === "") {
            // keep the strongest separator for an empty command: "a && \n b" stays "&&"
            if (sep !== "\n")
                prevSep = sep;
        }
        cmd = { words: [], redirects: [], heredocs: [], sep: "", prevSep: "", depth: 0 };
    };
    const readHeredocBodies = (from) => {
        let i = from;
        for (const h of pendingHeredocs.splice(0)) {
            const lines = [];
            let found = false;
            while (i <= s.length) {
                const nl = s.indexOf("\n", i);
                const lineEnd = nl < 0 ? s.length : nl;
                let line = s.slice(i, lineEnd).replace(/\r$/, "");
                i = nl < 0 ? s.length + 1 : nl + 1;
                if (h.strip)
                    line = line.replace(/^\t+/, "");
                if (line === h.delim) {
                    found = true;
                    break;
                }
                lines.push(line);
                if (nl < 0)
                    break;
            }
            if (!found)
                throw new ParseError(`unterminated heredoc ${h.delim}`);
            const body = lines.join("\n");
            if (h.expand)
                substitutionsIn(body, dialect, subs);
            h.cmd.heredocs.push({ body, kind: "heredoc" });
        }
        return Math.min(i, s.length);
    };
    let i = 0;
    while (i < s.length) {
        const ch = s[i];
        const next = s[i + 1];
        // Whitespace and newlines
        if (ch === " " || ch === "\t" || ch === "\r") {
            endWord();
            i++;
            continue;
        }
        if (ch === "\n") {
            endCommand("\n");
            i++;
            if (pendingHeredocs.length)
                i = readHeredocBodies(i);
            continue;
        }
        // Comments
        if (ch === "#" && !word) {
            if (ps && next === ">") {
                i += 2;
                continue;
            }
            const nl = s.indexOf("\n", i);
            i = nl < 0 ? s.length : nl;
            continue;
        }
        if (ps && ch === "<" && next === "#") {
            const end = s.indexOf("#>", i + 2);
            if (end < 0)
                throw new ParseError("unterminated <# comment");
            i = end + 2;
            continue;
        }
        // Line continuation / escapes
        if (!ps && ch === "\\") {
            if (next === "\n") {
                i += 2;
                continue;
            }
            if (next === "\r" && s[i + 2] === "\n") {
                i += 3;
                continue;
            }
            const w = startWord();
            if (next !== undefined) {
                w.value += next;
                w.raw += ch + next;
                w.quoted = true;
            }
            i += 2;
            continue;
        }
        if (ps && ch === "`") {
            if (next === "\n") {
                i += 2;
                continue;
            }
            if (next === "\r" && s[i + 2] === "\n") {
                i += 3;
                continue;
            }
            const w = startWord();
            if (next !== undefined) {
                w.value += next;
                w.raw += ch + next;
                w.quoted = true;
            }
            i += 2;
            continue;
        }
        // PowerShell here-strings @' ... '@ and @" ... "@
        if (ps && ch === "@" && (next === "'" || next === '"') && !word) {
            const q = next;
            const end = s.indexOf(`\n${q}@`, i + 2);
            if (end < 0)
                throw new ParseError("unterminated here-string");
            const body = s.slice(s.indexOf("\n", i) + 1, end).replace(/\r$/, "");
            if (q === '"')
                substitutionsIn(body, dialect, subs);
            const w = startWord();
            w.value += body;
            w.raw += s.slice(i, end + 3);
            w.quoted = true;
            if (q === '"' && /\$/.test(body))
                w.hasExpansion = true;
            i = end + 3;
            continue;
        }
        // Quotes
        if (ch === "'") {
            const w = startWord();
            let j = i + 1;
            let val = "";
            for (;;) {
                const end = s.indexOf("'", j);
                if (end < 0)
                    throw new ParseError("unterminated '");
                val += s.slice(j, end);
                if (ps && s[end + 1] === "'") {
                    val += "'";
                    j = end + 2;
                    continue;
                }
                j = end + 1;
                break;
            }
            w.value += val;
            w.raw += s.slice(i, j);
            w.quoted = true;
            i = j;
            continue;
        }
        if (ch === '"') {
            const w = startWord();
            w.quoted = true;
            let j = i + 1;
            let val = "";
            for (;;) {
                if (j >= s.length)
                    throw new ParseError('unterminated "');
                const c = s[j];
                if (c === '"') {
                    if (ps && s[j + 1] === '"') {
                        val += '"';
                        j += 2;
                        continue;
                    }
                    j++;
                    break;
                }
                if (!ps && c === "\\") {
                    const n2 = s[j + 1];
                    if (n2 === "\n") {
                        j += 2;
                        continue;
                    }
                    if (n2 !== undefined && '"\\$`'.includes(n2)) {
                        val += n2;
                        j += 2;
                        continue;
                    }
                    val += c;
                    j++;
                    continue;
                }
                if (ps && c === "`") {
                    if (s[j + 1] !== undefined)
                        val += s[j + 1];
                    j += 2;
                    continue;
                }
                if (c === "$" && s[j + 1] === "(") {
                    if (!ps && s[j + 2] === "(") {
                        const [, end] = readBalanced(s, j + 3, dialect);
                        const after = s[end] === ")" ? end + 1 : end;
                        val += s.slice(j, after);
                        w.hasExpansion = true;
                        j = after;
                        continue;
                    }
                    const [body, end] = readBalanced(s, j + 2, dialect);
                    subs.push(body);
                    val += s.slice(j, end);
                    w.hasExpansion = true;
                    j = end;
                    continue;
                }
                if (!ps && c === "`") {
                    const end = s.indexOf("`", j + 1);
                    if (end < 0)
                        throw new ParseError("unterminated backtick");
                    subs.push(s.slice(j + 1, end));
                    val += s.slice(j, end + 1);
                    w.hasExpansion = true;
                    j = end + 1;
                    continue;
                }
                if (c === "$" && s[j + 1] !== undefined && /[A-Za-z_{@*#?$!0-9:-]/.test(s[j + 1]))
                    w.hasExpansion = true;
                val += c;
                j++;
            }
            w.value += val;
            w.raw += s.slice(i, j);
            i = j;
            continue;
        }
        // ANSI-C quoting $'...' (bash): decode the common escapes.
        if (!ps && ch === "$" && next === "'") {
            const w = startWord();
            let j = i + 2;
            let val = "";
            for (;;) {
                if (j >= s.length)
                    throw new ParseError("unterminated $'");
                const c = s[j];
                if (c === "'") {
                    j++;
                    break;
                }
                if (c === "\\" && j + 1 < s.length) {
                    const e = s[j + 1];
                    const simple = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v", "?": "?" };
                    const hex = /^x([0-9a-fA-F]{1,2})/.exec(s.slice(j + 1));
                    const oct = /^([0-7]{1,3})/.exec(s.slice(j + 1));
                    const uni = /^[uU]([0-9a-fA-F]{1,8})/.exec(s.slice(j + 1));
                    if (hex) {
                        val += String.fromCharCode(parseInt(hex[1], 16));
                        j += 1 + hex[0].length;
                        continue;
                    }
                    if (uni) {
                        val += String.fromCodePoint(parseInt(uni[1], 16));
                        j += 1 + uni[0].length;
                        continue;
                    }
                    if (oct) {
                        val += String.fromCharCode(parseInt(oct[1], 8));
                        j += 1 + oct[0].length;
                        continue;
                    }
                    val += simple[e] ?? `\\${e}`;
                    j += 2;
                    continue;
                }
                val += c;
                j++;
            }
            w.value += val;
            w.raw += s.slice(i, j);
            w.quoted = true;
            i = j;
            continue;
        }
        // Command / process substitution and expansions
        if ((ch === "$" && next === "(") || (!ps && (ch === "<" || ch === ">") && next === "(" && !word)) {
            const w = startWord();
            if (ch === "$" && !ps && s[i + 2] === "(") {
                const [, end] = readBalanced(s, i + 3, dialect);
                const after = s[end] === ")" ? end + 1 : end;
                w.value += s.slice(i, after);
                w.raw += s.slice(i, after);
                w.hasExpansion = true;
                i = after;
                continue;
            }
            const [body, end] = readBalanced(s, i + 2, dialect);
            subs.push(body);
            w.value += s.slice(i, end);
            w.raw += s.slice(i, end);
            w.hasExpansion = true;
            i = end;
            continue;
        }
        if (!ps && ch === "`") {
            const end = s.indexOf("`", i + 1);
            if (end < 0)
                throw new ParseError("unterminated backtick");
            subs.push(s.slice(i + 1, end));
            const w = startWord();
            w.value += s.slice(i, end + 1);
            w.raw += s.slice(i, end + 1);
            w.hasExpansion = true;
            i = end + 1;
            continue;
        }
        if (ch === "$" && next !== undefined && /[A-Za-z_{@*#?$!0-9]/.test(next)) {
            const w = startWord();
            w.hasExpansion = true;
            if (next === "{") {
                const end = s.indexOf("}", i + 2);
                if (end < 0)
                    throw new ParseError("unterminated ${");
                w.value += s.slice(i, end + 1);
                w.raw += s.slice(i, end + 1);
                i = end + 1;
            }
            else {
                const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_]*)?|[@*#?$!0-9])/.exec(s.slice(i));
                w.value += m[0];
                w.raw += m[0];
                i += m[0].length;
            }
            continue;
        }
        // Operators
        if (ch === "&" && next === "&") {
            endCommand("&&");
            i += 2;
            continue;
        }
        if (ch === "|" && next === "|") {
            endCommand("||");
            i += 2;
            continue;
        }
        if (ch === ";") {
            endCommand(";");
            i += s[i + 1] === ";" ? 2 : 1;
            continue;
        }
        if (ch === "|") {
            endCommand("|");
            i += next === "&" ? 2 : 1;
            continue;
        }
        if (ch === "(" || ch === ")") {
            if (word) {
                // bash: f() { ... } is a function definition. PowerShell: Foo(...) / [X]::Y(...) is a call.
                if (ps && ch === "(")
                    cmd.call = true;
                endWord();
            }
            endCommand(ch);
            depth = Math.max(0, depth + (ch === "(" ? 1 : -1));
            i++;
            continue;
        }
        if (ps && (ch === "{" || ch === "}")) {
            endCommand(ch);
            depth = Math.max(0, depth + (ch === "{" ? 1 : -1));
            i++;
            continue;
        }
        // Redirections
        const digitsSoFar = word !== null && /^\d+$/.test(word.raw) && !word.quoted;
        if (ch === ">" || ch === "<" || (ch === "&" && next === ">")) {
            let op = "";
            const rest = s.slice(i);
            const m = /^(?:&>>|&>|<<<|<<-|<<|<>|<&|>>|>&|>\||>|<)/.exec(rest);
            op = m[0];
            if (digitsSoFar)
                word = null; // fd number belongs to the operator
            else
                endWord();
            if (pendingRedirect)
                throw new ParseError(`missing target after ${pendingRedirect}`);
            i += op.length;
            if ((op === ">&" || op === "<&") && /^[0-9-]/.test(s.slice(i))) {
                // 2>&1 style duplication, not a file
                const m2 = /^[0-9]+-?|^-/.exec(s.slice(i));
                i += m2[0].length;
                continue;
            }
            if (ps && op === ">&")
                continue;
            pendingRedirect = op;
            continue;
        }
        if (ch === "&") {
            if (ps && !word && cmd.words.length === 0) {
                // PowerShell call operator: & ./script.ps1
                const w = startWord();
                w.value += "&";
                w.raw += "&";
                i++;
                endWord();
                continue;
            }
            endCommand("&");
            i++;
            continue;
        }
        // Ordinary character
        const w = startWord();
        w.value += ch;
        w.raw += ch;
        i++;
    }
    endCommand("");
    if (pendingHeredocs.length)
        throw new ParseError(`unterminated heredoc ${pendingHeredocs[0].delim}`);
}
