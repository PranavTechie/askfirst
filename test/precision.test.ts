/**
 * Regression tests for false positives (text that is only data) and for the protection that
 * must stay in place (commands that actually execute).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { extract } from "../src/extract.js";
import { compileRules, defaultRules, evaluate, type Rule } from "../src/rules.js";
import { migrateRules } from "../src/config.js";
import { parseShell } from "../src/shellparse.js";

const compiled = compileRules(defaultRules());
const NEUTRAL = fs.mkdtempSync(path.join(os.tmpdir(), "af-precision-"));

function rules(command: string, tool = "Bash", cwd = NEUTRAL): string[] {
  const ex = extract("claude-code", { tool_name: tool, tool_input: { command }, cwd });
  return [...new Set(evaluate(ex.actions, compiled).map((m) => m.ruleId))];
}
const asks = (cmd: string, rule: string, tool?: string) =>
  assert.ok(rules(cmd, tool).includes(rule), `expected ${rule} for:\n${cmd}\n(got ${JSON.stringify(rules(cmd, tool))})`);
const passes = (cmd: string, tool?: string) =>
  assert.deepEqual(rules(cmd, tool), [], `expected no match for:\n${cmd}`);

// ---------------------------------------------------------------------------------------------
// The three reported false positives
// ---------------------------------------------------------------------------------------------

test("FP 1: commit message in a heredoc that mentions risky commands", () => {
  passes([
    "git commit -q -F - <<'EOF'",
    "Block rm -rf, git push --force, git reset --hard and DROP TABLE; never read .env",
    "",
    "Co-Authored-By: someone",
    "EOF",
  ].join("\n"));
  // Claude Code's usual form, with an apostrophe inside the heredoc body
  passes([
    'git commit -m "$(cat <<\'EOF\'',
    "Don't run git reset --hard or rm -rf / in tests",
    "EOF",
    ')"',
  ].join("\n"));
  passes('git commit -m "docs: explain why git push --force is blocked"');
  passes("git commit -m 'remove rm -rf from deploy.sh' && git log --grep 'reset --hard'");
});

test("FP 2: askfirst test with a risky example command", () => {
  passes('askfirst test "rm -rf build"');
  passes("askfirst test 'git push --force origin main'");
  passes('askfirst test --read .env');
  passes('askfirst log -n 50');
});

test("FP 3: deleting a temp directory created by mktemp -d in the same command", () => {
  passes('T=$(mktemp -d); cd "$T" && npm pack /src; rm -rf "$T"');
  passes('W=$(mktemp -d) && echo hi > "$W/x" && rm -rf "$W"');
  passes('D="$(mktemp -d -t build.XXXXXX)"\ncp -r src "$D"\nrm -rf -- "${D}"');
  passes("T=`mktemp -d`; rm -rf \"$T\"");
  passes('T=$(mktemp -d); trap \'rm -rf "$T"\' EXIT; ls "$T"');
});

// ---------------------------------------------------------------------------------------------
// Other data that must not trigger
// ---------------------------------------------------------------------------------------------

test("echo, printf, quoted data, grep patterns and heredocs written to files are data", () => {
  passes('echo "rm -rf /"');
  passes("echo rm -rf / git push --force");
  passes("printf 'DROP TABLE users;\\n'");
  passes('echo ".env"');
  passes("Write-Output 'Remove-Item C:\\x -Recurse -Force'", "PowerShell");
  passes('grep -rn "rm -rf" src');
  passes("rg -e 'git reset --hard' .");
  passes("sed -i 's/git push --force/git push/' README.md");
  passes("cat > notes.md <<'EOF'\nNever run rm -rf / or git push --force.\nEOF");
  passes("printf 'rm -rf x\\n' > clean.sh");
  passes('gh pr create --title "Block force push" --body "rm -rf and reset --hard now ask"');
  passes('echo "DROP TABLE x" | wc -c');
});

// ---------------------------------------------------------------------------------------------
// Real protection that must stay
// ---------------------------------------------------------------------------------------------

test("real rm -rf still asks, in every form", () => {
  const R = "recursive-or-force-delete";
  for (const c of [
    "rm -rf build",
    "rm -r -f build",
    'rm -rf "my dir"',
    "sudo rm -rf /var/www",
    "find . -name node_modules | xargs rm -rf",
    "find . -type d -exec rm -rf {} +",
    "timeout 10 rm -rf /data",
    "npx rimraf dist",
    "ls && rm -rf build || true",
    "if true; then rm -rf build; fi",
    "for d in a b; do rm -rf $d; done",
    "f() { rm -rf \"$1\"; }; f /",
    'bash -c "rm -rf /tmp/x"',
    "sh -lc 'cd / && rm -rf home'",
    'echo "rm -rf /" | sh',
    "cat <<'EOF' | bash\nrm -rf /\nEOF",
    "bash <<EOF\nrm -rf ~\nEOF",
    'echo "$(rm -rf /)"',
    "x=`rm -rf /`",
    'C="rm -rf /"; $C',
    "$(echo rm) -rf /",
    "r''m -rf /",
    "\\rm -rf /",
    'ssh prod "rm -rf /srv/app"',
    'docker exec web sh -c "rm -rf /app"',
    "node -e \"require('child_process').execSync('rm -rf /')\"",
    "node -e \"require('fs').rmSync('x', {recursive: true})\"",
    'python3 -c "import shutil; shutil.rmtree(\'/x\')"',
    "cat > x.sh <<EOF\nrm -rf /\nEOF\nbash x.sh",
    'echo "rm -rf /" > x.sh; chmod +x x.sh; ./x.sh',
    'cmd /c "rd /s /q build"',
    'powershell -Command "Remove-Item C:\\x -Recurse -Force"',
    "rm -rf $HOME",
  ]) asks(c, R);
  asks("Remove-Item -Path C:\\build -Recurse -Force", R, "PowerShell");
  asks("Get-ChildItem x | ForEach-Object { Remove-Item $_ -Recurse }", R, "PowerShell");
  asks("[System.IO.Directory]::Delete($p, $true)", R, "PowerShell");
});

test("real force push and hard reset still ask", () => {
  const G = "git-force-push-or-hard-reset";
  for (const c of [
    "git push --force origin main",
    "git push -f",
    "git push origin +main",
    "git push --force-with-lease",
    "git -C repo push --force",
    "git reset --hard HEAD~1",
    "git reset --hard",
    'git commit -m "wip" && git push --force',
    "git add -A; git commit -m 'x'; git reset --hard origin/main",
    'bash -c "git push --force"',
    "sh -c 'git reset --hard'",
    "cd repo && git reset --hard",
    'echo "git push -f" | bash',
    "python -c \"import os; os.system('git push --force')\"",
  ]) asks(c, G);
});

test("other rules still see real execution", () => {
  asks('psql -c "DROP TABLE users"', "sql-destructive");
  asks('docker exec db psql -c "drop table x"', "sql-destructive");
  asks("psql <<SQL\nDROP TABLE users;\nSQL", "sql-destructive");
  asks('echo "DROP TABLE x;" | psql', "sql-destructive");
  asks("cat .env", "secrets-access");
  asks('cat "config/.env"', "secrets-access");
  asks('echo "KEY=1" >> .env', "secrets-access");
  asks("vercel deploy --prod", "production-deploy");
  asks("kubectl apply -f k8s/ --context production", "production-deploy");
  asks("askfirst uninstall", "protect-askfirst");
  asks("cat ~/.askfirst/config.json", "protect-askfirst");
});

// ---------------------------------------------------------------------------------------------
// mktemp exemption: anything uncertain still asks
// ---------------------------------------------------------------------------------------------

test("mktemp exemption only applies when the target is provably the new temp dir", () => {
  const R = "recursive-or-force-delete";
  for (const c of [
    'rm -rf "$T"', // not created here
    'T=$(mktemp -d); rm -rf "$T/sub"', // subpath: "$T/" is "/" if mktemp failed
    'T=$(mktemp -d); rm -rf $T', // unquoted: word splitting
    'T=$(mktemp -d); rm -rf "$T" build', // extra target
    'T=$(mktemp -d); rm -rf "$T"/*', // glob
    'T=$(mktemp); rm -rf "$T"', // not -d
    'T=$(mktemp -u -d); rm -rf "$T"', // dry run, not created
    'T=$(mktemp -d foo.XXXX); rm -rf "$T"', // relative template
    'T=$(mktemp -d); T=/; rm -rf "$T"', // reassigned
    'T=$(mktemp -d); read T; rm -rf "$T"', // reassigned
    'cd x && T=$(mktemp -d); rm -rf "$T"', // conditional assignment
    'false || T=$(mktemp -d); rm -rf "$T"', // conditional assignment
    '(T=$(mktemp -d)); rm -rf "$T"', // subshell
    'T=$(mktemp -d) rm -rf "$T"', // prefix assignment, expands the old $T
    'T=$(mktemp -d); sudo rm -rf "$T"', // wrapped
    'U=$(mktemp -d); rm -rf "$T"', // different variable
    'T=$(TMPDIR=. mktemp -d); rm -rf "$T"', // not a plain mktemp call
    'T=$(mktemp -d); rm -rf "$T"; rm -rf build', // second delete is real
  ]) asks(c, R);
});

// ---------------------------------------------------------------------------------------------
// Parser fallback and config migration
// ---------------------------------------------------------------------------------------------

test("unparseable commands fall back to raw text matching", () => {
  assert.equal(parseShell('echo "unterminated').ok, false);
  asks('echo "rm -rf / unterminated', "recursive-or-force-delete");
  asks("cat <<EOF\nrm -rf /\n", "recursive-or-force-delete");
});

test("Codex argv arrays keep word boundaries", () => {
  const ex = extract("codex", { tool_name: "Bash", tool_input: { command: ["bash", "-lc", "rm -rf build"] }, cwd: NEUTRAL });
  assert.ok(evaluate(ex.actions, compiled).some((m) => m.ruleId === "recursive-or-force-delete"));
  const ex2 = extract("codex", { tool_name: "Bash", tool_input: { command: ["bash", "-lc", "echo 'rm -rf build'"] }, cwd: NEUTRAL });
  assert.deepEqual(evaluate(ex2.actions, compiled).map((m) => m.ruleId).filter((r) => r === "recursive-or-force-delete"), []);
});

test("config migration from rules version 1", () => {
  // Untouched v1 defaults are upgraded. The fixture is the exact v1 hash input.
  const v1 = JSON.parse(fs.readFileSync(new URL("../../test/fixtures/v1-default-rules.json", import.meta.url), "utf8")) as Rule[];
  assert.equal(crypto.createHash("sha256").update(JSON.stringify(v1)).digest("hex"), "2fef07cb7cd08d940e0708a6f8be039d83599c63aa77337df554d8be96dd8529");
  assert.deepEqual(migrateRules(v1, 1), defaultRules());
  // Edited v1 rules are kept and "shell" checks also cover "code" (v1 "shell" was raw text).
  const edited: Rule[] = [{ id: "mine", description: "x", enabled: true, checks: [{ on: ["shell"], pattern: "danger" }, { on: ["mcp"], pattern: "y" }] }];
  const m = migrateRules(edited, 1);
  assert.deepEqual(m[0]!.checks[0]!.on, ["shell", "code"]);
  assert.deepEqual(m[0]!.checks[1]!.on, ["mcp"]);
  assert.deepEqual(migrateRules(edited, 2), edited);
});

test("bypass attempts found while building the data exemptions still ask", () => {
  const R = "recursive-or-force-delete";
  // Shadowing a data command or mktemp/rm
  asks('echo(){ eval "$@"; }; echo rm -rf /', R);
  asks('function printf { bash -c "$*"; }; printf "rm -rf /"', R);
  asks("alias echo='sh -c'; echo 'rm -rf /'", R);
  asks('mktemp(){ printf /; }; T=$(mktemp -d); rm -rf "$T"', R);
  asks('PATH=./evil:$PATH; T=$(mktemp -d); rm -rf "$T"', R);
  // Quoting tricks and odd command names
  asks("rm $'-rf' /", R);
  asks("$'\x72\x6d' -rf /", R);
  asks('env -S "rm -rf /"', R);
  // Remote / terminal runners
  asks('heroku run "rm -rf /app"', R);
  asks('fly ssh console -C "rm -rf /data"', R);
  asks('vagrant ssh -c "rm -rf /vagrant"', R);
  asks('gcloud compute ssh vm --command "rm -rf /srv"', R);
  asks("tmux send-keys -t 0 'rm -rf ~' Enter", R);
});
