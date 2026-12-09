/**
 * Rule engine. Rules are plain regular expressions so that users can edit them
 * in ~/.askfirst/config.json. Each check says which kind of action it applies to.
 */

/**
 * shell:      one command that would actually execute, rendered from its argv (quoted text with
 *             spaces is joined with "␣", known data arguments are "…").
 * code:       program text given to an interpreter (bash -c, node -e, python -c, psql -c, scripts,
 *             heredocs fed to a shell), or raw text AskFirst could not parse with confidence.
 * file_read / file_write: paths used by file tools.
 * mcp:        MCP tool name plus all argument values.
 * other:      e.g. WebFetch URL.
 */
export type ActionKind = "shell" | "code" | "file_read" | "file_write" | "mcp" | "other";

export const ACTION_KINDS: readonly ActionKind[] = ["shell", "code", "file_read", "file_write", "mcp", "other"];

/** Version of the default rule set. Bumped when kinds or default patterns change meaning. */
export const RULES_VERSION = 2;

export interface RuleCheck {
  /** Action kinds this pattern is tested against. */
  on: ActionKind[];
  /** JavaScript regular expression source. */
  pattern: string;
  /** Regex flags. Defaults to "i". */
  flags?: string;
}

export interface Rule {
  id: string;
  description: string;
  enabled: boolean;
  checks: RuleCheck[];
}

/** One thing the agent is about to do, already normalised for matching. */
export interface Action {
  kind: ActionKind;
  /** Text the rules are matched against (command, path, tool name + arguments). */
  text: string;
  /** Where this text came from, e.g. "command", "script /repo/deploy.sh". Never contains file contents. */
  source: string;
  /** Rule ids that must not match this action (e.g. rm of a directory proven to come from mktemp -d). */
  exempt?: string[];
}

export interface RuleMatch {
  ruleId: string;
  description: string;
  source: string;
  kind: ActionKind;
}

// Characters that end a single shell command segment. Used so that "rm a; ls -r"
// is not read as "rm ... -r".
const SEG = String.raw`[^;&|\n]*`;
// `*` and `?` so that glob patterns such as ".env*" count too.
const END = String.raw`(?=$|[\s"';|&)<>,\]}*?])`;

const SHELL: ActionKind[] = ["shell", "code"];
const TEXTUAL: ActionKind[] = ["shell", "code", "mcp"];
const FILES_AND_TEXT: ActionKind[] = ["shell", "code", "file_read", "file_write", "mcp", "other"];
const WRITES_AND_TEXT: ActionKind[] = ["shell", "code", "file_write", "mcp", "other"];

export function defaultRules(): Rule[] {
  return [
    {
      id: "recursive-or-force-delete",
      description: "Recursive or forced delete (rm -rf, Remove-Item -Recurse/-Force, rd /s, del /s /q, find -delete, git clean -f, rmtree)",
      enabled: true,
      checks: [
        // POSIX rm and PowerShell's rm alias with any flag cluster containing r/R/f, or long forms.
        { on: SHELL, pattern: String.raw`\brm\b${SEG}\s(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--recursive|--force|--no-preserve-root)${END}` },
        // PowerShell Remove-Item and its aliases with -Recurse / -Force (any unambiguous prefix).
        { on: SHELL, pattern: String.raw`\b(?:remove-item|ri|del|erase|rd|rmdir|rm)\b${SEG}\s-(?:r|re|rec|recu|recur|recurs|recurse|fo|for|forc|force)\b` },
        // cmd.exe
        { on: SHELL, pattern: String.raw`\b(?:rd|rmdir)\b${SEG}\s/s\b` },
        { on: SHELL, pattern: String.raw`\b(?:del|erase)\b${SEG}\s/[sfq]\b` },
        // find / git clean / misc tools
        { on: SHELL, pattern: String.raw`\bfind\b${SEG}\s-delete\b` },
        { on: SHELL, pattern: String.raw`\bfind\b${SEG}\s-exec(?:dir)?\s+(?:rm|shred|unlink)\b` },
        { on: SHELL, pattern: String.raw`\bgit\b${SEG}\bclean\b${SEG}\s-[a-zA-Z]*f` },
        { on: SHELL, pattern: String.raw`\b(?:shred|srm)\s` },
        { on: SHELL, pattern: String.raw`\brimraf\b` },
        // Same operations from inside scripts (Python, Node, Go, Ruby, .NET).
        { on: SHELL, pattern: String.raw`\bshutil\.rmtree\s*\(` },
        { on: SHELL, pattern: String.raw`\b(?:rmSync|rmdirSync|rm|rmdir)\s*\([^)]*\brecursive\s*:\s*true` },
        { on: SHELL, pattern: String.raw`\bos\.RemoveAll\s*\(` },
        { on: SHELL, pattern: String.raw`\bFileUtils\.(?:rm_rf|rm_r|remove_dir|rmtree)\b` },
        { on: SHELL, pattern: String.raw`\[(?:System\.)?IO\.Directory\]::Delete\s*\([^)]*\$true` },
        // Disk-level wipes.
        { on: SHELL, pattern: String.raw`\bmkfs(?:\.\w+)?\b` },
        { on: SHELL, pattern: String.raw`\bdd\b${SEG}\bof=/dev/` },
        { on: SHELL, pattern: String.raw`\b(?:format-volume|clear-disk)\b` },
      ],
    },
    {
      id: "sql-destructive",
      description: "Destructive SQL / database commands (DROP, TRUNCATE, DELETE FROM, dropdb, FLUSHALL, migrate reset)",
      enabled: true,
      checks: [
        { on: TEXTUAL, pattern: String.raw`\bdrop\s+(?:table|database|schema|view|index|materialized\s+view|user|role|owned|collection|keyspace|sequence|function|trigger)\b` },
        { on: TEXTUAL, pattern: String.raw`\btruncate\s+(?:table|only)\b` },
        { on: TEXTUAL, pattern: String.raw`\btruncate\s+[\w."\x60\[\]]+\s*(?:;|\bcascade\b|\brestart\s+identity\b)` },
        { on: TEXTUAL, pattern: String.raw`\bdelete\s+from\b` },
        { on: TEXTUAL, pattern: String.raw`\bdropdb\b` },
        { on: TEXTUAL, pattern: String.raw`\bflush(?:all|db)\b` },
        { on: TEXTUAL, pattern: String.raw`\.(?:dropDatabase|drop)\s*\(\s*\)` },
        { on: TEXTUAL, pattern: String.raw`\bdb\.[\w$]+\.(?:deleteMany|remove)\s*\(` },
        { on: SHELL, pattern: String.raw`\bprisma\b${SEG}\bmigrate\s+reset\b` },
        { on: SHELL, pattern: String.raw`--force-reset\b` },
        { on: SHELL, pattern: String.raw`\bdb:(?:drop|reset|schema:load)\b` },
        { on: SHELL, pattern: String.raw`\bmanage\.py\s+flush\b` },
      ],
    },
    {
      id: "git-force-push-or-hard-reset",
      description: "git push --force / -f / +refspec / --mirror, and git reset --hard",
      enabled: true,
      checks: [
        { on: SHELL, pattern: String.raw`\bgit\b${SEG}\bpush\b${SEG}\s(?:--force(?:-with-lease|-if-includes)?\b|--mirror\b|-[a-zA-Z]*f[a-zA-Z]*${END}|\+\S+)` },
        { on: SHELL, pattern: String.raw`\bgit\b${SEG}\breset\b${SEG}\s--hard\b` },
      ],
    },
    {
      id: "secrets-access",
      description: "Reading, writing or sending .env files, private keys and credential files",
      enabled: true,
      checks: [
        { on: FILES_AND_TEXT, pattern: String.raw`(?:^|[\s"'=:\\/(<>,\[{])\.env(?:\.(?!example\b|sample\b|template\b|dist\b|defaults?\b|schema\b)[\w-]+)*${END}` },
        { on: FILES_AND_TEXT, pattern: String.raw`(?:^|[\s"'=:\\/(<>,\[{])\.envrc${END}` },
        { on: FILES_AND_TEXT, pattern: String.raw`\bid_(?:rsa|dsa|ecdsa|ed25519)(?!\.pub)\b` },
        { on: FILES_AND_TEXT, pattern: String.raw`[\w*-]\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx|asc)${END}` },
        { on: FILES_AND_TEXT, pattern: String.raw`\.ssh[\\/]` },
        { on: FILES_AND_TEXT, pattern: String.raw`\.aws[\\/](?:credentials|config)\b` },
        { on: FILES_AND_TEXT, pattern: String.raw`\.(?:git-credentials|netrc|pgpass|npmrc|pypirc)\b` },
        { on: FILES_AND_TEXT, pattern: String.raw`\b(?:credentials|client_secrets?)\.json\b` },
        { on: FILES_AND_TEXT, pattern: String.raw`service[-_]?account[\w.-]*\.json\b` },
        { on: FILES_AND_TEXT, pattern: String.raw`\.docker[\\/]config\.json\b` },
        { on: FILES_AND_TEXT, pattern: String.raw`\.kube[\\/]config\b` },
        { on: FILES_AND_TEXT, pattern: String.raw`\bsecrets?\.(?:ya?ml|json|toml)\b` },
      ],
    },
    {
      id: "production-deploy",
      description: "Production deploys and releases (vercel --prod, terraform apply, kubectl/helm on prod, fly deploy, npm publish, ...)",
      enabled: true,
      checks: [
        { on: SHELL, pattern: String.raw`\bvercel\b${SEG}(?:--prod\b|--target[= ]production\b)` },
        { on: SHELL, pattern: String.raw`\bnetlify\b${SEG}\bdeploy\b${SEG}--prod\b` },
        { on: SHELL, pattern: String.raw`\bfly(?:ctl)?\s+deploy\b` },
        { on: SHELL, pattern: String.raw`\bgit\b${SEG}\bpush\b${SEG}\s(?:heroku|production|prod)\b` },
        { on: SHELL, pattern: String.raw`\bkubectl\b${SEG}\b(?:apply|create|delete|replace|patch|rollout|scale|set)\b${SEG}\b(?:prod|production)\b` },
        { on: SHELL, pattern: String.raw`\bhelm\b${SEG}\b(?:install|upgrade|uninstall|rollback)\b${SEG}\b(?:prod|production)\b` },
        { on: SHELL, pattern: String.raw`\b(?:terraform|tofu)\b${SEG}\b(?:apply|destroy)\b` },
        { on: SHELL, pattern: String.raw`\bpulumi\b${SEG}\b(?:up|destroy)\b` },
        { on: SHELL, pattern: String.raw`\bcdk\b${SEG}\b(?:deploy|destroy)\b` },
        { on: SHELL, pattern: String.raw`\b(?:serverless|sls|firebase|eb)\b${SEG}\bdeploy\b` },
        { on: SHELL, pattern: String.raw`\bwrangler\b${SEG}\b(?:deploy|publish)\b` },
        { on: SHELL, pattern: String.raw`\bgcloud\b${SEG}\bdeploy\b` },
        { on: SHELL, pattern: String.raw`\brailway\s+up\b` },
        { on: SHELL, pattern: String.raw`\b(?:npm|pnpm|yarn|bun)\s+publish\b` },
        { on: SHELL, pattern: String.raw`\b(?:cargo\s+publish|twine\s+upload|gem\s+push)\b` },
        { on: TEXTUAL, pattern: String.raw`\bdeploy\w*\b${SEG}\b(?:prod|production)\b` },
        { on: TEXTUAL, pattern: String.raw`\b(?:prod|production)\b${SEG}\bdeploy` },
      ],
    },
    {
      id: "protect-askfirst",
      description: "Attempts to edit, disable or remove AskFirst, its config or the agents' hook settings",
      enabled: true,
      checks: [
        { on: FILES_AND_TEXT, pattern: String.raw`\.askfirst\b` },
        { on: WRITES_AND_TEXT, pattern: String.raw`\.claude[\\/]settings(?:\.local)?\.json\b` },
        { on: WRITES_AND_TEXT, pattern: String.raw`managed-settings\.json\b` },
        { on: WRITES_AND_TEXT, pattern: String.raw`\.codex[\\/](?:hooks\.json|config\.toml|requirements\.toml)\b` },
        { on: WRITES_AND_TEXT, pattern: String.raw`(?:^|[\\/])(?:etc[\\/]codex|OpenAI[\\/]Codex)[\\/]` },
        { on: TEXTUAL, pattern: String.raw`\b(?:disableAllHooks|allowManagedHooksOnly|allow_managed_hooks_only|codex_hooks)\b|dangerously-bypass-hook-trust` },
        { on: SHELL, pattern: String.raw`\baskfirst(?:-cli)?(?:\.js)?["']?\s+(?:uninstall|init)\b` },
        { on: SHELL, pattern: String.raw`\b(?:npm|pnpm|yarn|bun)\b${SEG}\b(?:uninstall|remove|rm|un|r|unlink)\b${SEG}\baskfirst` },
        { on: SHELL, pattern: String.raw`\b(?:taskkill|pkill|killall|stop-process|kill)\b${SEG}\b(?:node|askfirst)\b` },
      ],
    },
  ];
}

export class RuleError extends Error {}

interface CompiledCheck {
  rule: Rule;
  on: Set<ActionKind>;
  re: RegExp;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Regex for a filesystem path that matches both slash styles and is case-insensitive
 * (Windows and macOS default file systems are case-insensitive).
 */
export function pathPattern(p: string): string {
  const parts = p.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  return parts.map(escapeRegex).join(String.raw`[\\/]+`);
}

/**
 * Programs, APIs and MCP tools that can synthesise mouse or keyboard input, and so could press
 * Approve on the desktop popup. Always checked while the desktop provider is active.
 */
export const DESKTOP_INPUT_PATTERNS: Array<{ on: ActionKind[]; pattern: string }> = [
  {
    on: ["shell", "code", "mcp"],
    pattern: String.raw`\b(?:xdotool|ydotool|wtype|xte|dotool|cliclick|nircmd(?:c)?|autohotkey\w*|AutoIt3?\w*|pyautogui|pynput|robotjs|nut-tree|nut-js|enigo|SendKeys|SendInput|SendWait|keybd_event|mouse_event|SetCursorPos|UIAutomation\w*|AutomationElement|InvokePattern|AppActivate|user32(?:\.dll)?|System[\s␣]+Events|osascript|wscript|cscript|Accessibility\.framework|CGEventPost|CGEventCreate\w*|AXUIElement\w*|atspi|pyatspi|ldtp|dogtail|uinput|evemu\S*)\b`,
  },
  {
    on: ["mcp"],
    pattern: String.raw`^mcp__\S*(?:computer[-_]?use|computer[-_]?control|computer__|mouse|keyboard|autogui|ui[-_]?automation|desktop[-_]?automation)`,
  },
];

export interface CompileOptions {
  /** Ask before anything that could click the desktop approval popup. */
  guardDesktopInput?: boolean;
}

export function compileRules(rules: Rule[], protectedPaths: string[] = [], opts: CompileOptions = {}): CompiledCheck[] {
  const out: CompiledCheck[] = [];
  if (!Array.isArray(rules)) throw new RuleError("config.rules must be an array");
  for (const rule of rules) {
    if (!rule || typeof rule.id !== "string") throw new RuleError("every rule needs a string id");
    if (rule.enabled === false) continue;
    if (!Array.isArray(rule.checks)) throw new RuleError(`rule "${rule.id}": checks must be an array`);
    for (const check of rule.checks) {
      const kinds = Array.isArray(check.on) ? check.on : [];
      for (const k of kinds) {
        if (!ACTION_KINDS.includes(k)) throw new RuleError(`rule "${rule.id}": unknown action kind "${k}"`);
      }
      let re: RegExp;
      try {
        re = new RegExp(check.pattern, check.flags ?? "i");
      } catch (e) {
        throw new RuleError(`rule "${rule.id}": invalid regex ${JSON.stringify(check.pattern)}: ${(e as Error).message}`);
      }
      out.push({ rule, on: new Set(kinds), re });
    }
  }
  // AskFirst's own install directory is always protected, even if the user removed the rule.
  const selfRule: Rule = {
    id: "protect-askfirst",
    description: "Attempts to edit, disable or remove AskFirst, its config or the agents' hook settings",
    enabled: true,
    checks: [],
  };
  for (const p of protectedPaths) {
    if (!p) continue;
    out.push({ rule: selfRule, on: new Set<ActionKind>(["shell", "code", "file_write", "mcp", "other"]), re: new RegExp(pathPattern(p), "i") });
  }
  if (opts.guardDesktopInput) {
    const inputRule: Rule = {
      id: "desktop-input-automation",
      description: "Synthetic mouse or keyboard input, which could press Approve on the AskFirst popup",
      enabled: true,
      checks: [],
    };
    for (const c of DESKTOP_INPUT_PATTERNS) out.push({ rule: inputRule, on: new Set(c.on), re: new RegExp(c.pattern, "i") });
  }
  return out;
}

/** Alternative spellings of shell text that defeat trivial quoting tricks like r''m or r`m. */
function variants(a: Action): string[] {
  if (a.kind !== "code") return [a.text];
  const unquoted = a.text.replace(/(["'])\1/g, "").replace(/[`]/g, "").replace(/\\(?=[A-Za-z-])/g, "");
  const stripped = a.text.replace(/["'`]/g, "");
  return [...new Set([a.text, unquoted, stripped])];
}

export function evaluate(actions: Action[], compiled: CompiledCheck[]): RuleMatch[] {
  const matches: RuleMatch[] = [];
  const seen = new Set<string>();
  for (const action of actions) {
    const texts = variants(action);
    for (const c of compiled) {
      if (!c.on.has(action.kind)) continue;
      if (action.exempt?.includes(c.rule.id)) continue;
      if (!texts.some((t) => c.re.test(t))) continue;
      const key = `${c.rule.id}\u0000${action.source}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({ ruleId: c.rule.id, description: c.rule.description, source: action.source, kind: action.kind });
    }
  }
  return matches;
}
