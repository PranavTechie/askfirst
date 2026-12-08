/**
 * Secret redaction applied to everything AskFirst sends to Telegram or writes to its log.
 * Pattern based, so it is best effort: see README "What it cannot catch".
 */

const R = "[REDACTED]";

const RULES: Array<[RegExp, string | ((...m: string[]) => string)]> = [
  // PEM private key blocks.
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, `${R} private key`],
  // Credentials inside URLs: scheme://user:pass@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@'"]+:[^\s/@'"]+@/gi, `$1${R}@`],
  // Well known token formats.
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, R],
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g, R],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, R],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, R],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, R],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, R],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, R],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, R],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, R],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, R],
  [/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, R], // Telegram bot tokens
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, R], // JWT
  // Authorization headers.
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${R}`],
  // --password value, --token=value, -p<password> for mysql-like CLIs.
  [/(--?(?:password|passwd|pass|pwd|token|secret|api[-_]?key|apikey|access[-_]?key|client[-_]?secret|auth)(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi, `$1${R}`],
  [/(\b(?:mysql|mysqldump|mariadb)\b[^\n]*?\s-p)(\S+)/gi, `$1${R}`],
  // KEY=value / "key": "value" / key: value for secret-looking names.
  [
    /((?:^|[\s"'{,;(])["']?[A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|auth|session|cookie|dsn|connection[_-]?string)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}"')]+)/gi,
    `$1${R}`,
  ],
  // Long random-looking strings (40+ chars of base64/hex with digits and letters).
  [/\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{40,}={0,2}/g, R],
];

export function redact(text: string, extraSecrets: string[] = []): string {
  let out = text;
  for (const s of extraSecrets) {
    if (s && s.length >= 6) out = out.split(s).join(R);
  }
  for (const [re, rep] of RULES) {
    out = out.replace(re, rep as string);
  }
  return out;
}

/** Remove heredoc bodies so file contents written via `cat > f <<EOF` are not sent. */
export function stripHeredocs(command: string): string {
  return command.replace(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, (m) => {
    const firstLine = m.split("\n")[0];
    return `${firstLine}\n[heredoc body omitted]`;
  }).replace(/@(["'])\r?\n[\s\S]*?\r?\n\1@/g, "@'[here-string body omitted]'@");
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… [${text.length - max} more chars]`;
}
