import fs from "node:fs";
import { askfirstHome, logPath } from "./paths.js";
const MAX_LOG_BYTES = 5 * 1024 * 1024;
export function appendLog(entry) {
    fs.mkdirSync(askfirstHome(), { recursive: true, mode: 0o700 });
    const p = logPath();
    try {
        if (fs.statSync(p).size > MAX_LOG_BYTES)
            fs.renameSync(p, `${p}.1`);
    }
    catch {
        /* no log yet */
    }
    fs.appendFileSync(p, JSON.stringify(entry) + "\n", { mode: 0o600 });
}
export function readLog(limit) {
    let raw = "";
    try {
        raw = fs.readFileSync(logPath(), "utf8");
    }
    catch {
        return [];
    }
    const out = [];
    for (const line of raw.split("\n")) {
        if (!line.trim())
            continue;
        try {
            out.push(JSON.parse(line));
        }
        catch {
            /* skip corrupt line */
        }
    }
    return out.slice(-limit);
}
