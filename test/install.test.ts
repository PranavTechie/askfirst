import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildHandler, compareVersions, hookCommand, installHook, isAskFirstHandler, supportsOnFailure, uninstallHook } from "../src/install.js";

function tmpFile(name: string, content?: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-install-"));
  const f = path.join(dir, name);
  if (content !== undefined) fs.writeFileSync(f, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  return f;
}

const userHook = { type: "command", command: "/usr/local/bin/my-lint.sh" };
const existing = {
  model: "opus",
  permissions: { allow: ["Bash(npm test)"] },
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [userHook] }],
    PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "prettier" }] }],
  },
};

test("install merges into existing Claude settings, backs up, and is idempotent", () => {
  const f = tmpFile("settings.json", existing);
  const h = buildHandler("claude-code", 360, true, "/opt/askfirst-cli/dist/src/cli.js");
  const r1 = installHook(f, h);
  assert.ok(r1.backup && fs.existsSync(r1.backup));
  assert.deepEqual(JSON.parse(fs.readFileSync(r1.backup, "utf8")), existing);
  const r2 = installHook(f, h);
  assert.equal(r2.replaced, 1);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const merged: any = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.equal(merged.model, "opus");
  assert.deepEqual(merged.permissions, existing.permissions);
  assert.deepEqual(merged.hooks.PostToolUse, existing.hooks.PostToolUse);
  assert.equal(merged.hooks.PreToolUse.length, 2);
  assert.deepEqual(merged.hooks.PreToolUse[0], existing.hooks.PreToolUse[0]);
  assert.deepEqual(merged.hooks.PreToolUse[1], { matcher: "*", hooks: [h] });
  assert.equal(h.onFailure, "block");
  assert.equal(h.timeout, 360);
});

test("uninstall removes only AskFirst's hook", () => {
  const f = tmpFile("settings.json", existing);
  installHook(f, buildHandler("claude-code", 360, false, "/opt/askfirst-cli/dist/src/cli.js"));
  const r = uninstallHook(f);
  assert.equal(r.removed, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), existing);
  assert.equal(uninstallHook(f).removed, 0);
});

test("install creates a Codex hooks.json with only allowed top-level keys", () => {
  const f = tmpFile("hooks.json");
  installHook(f, buildHandler("codex", 360, true, "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\askfirst-cli\\dist\\src\\cli.js"));
  const o = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.deepEqual(Object.keys(o), ["hooks"]);
  const h = o.hooks.PreToolUse[0].hooks[0];
  assert.equal(h.command, 'node "C:/Users/me/AppData/Roaming/npm/node_modules/askfirst-cli/dist/src/cli.js" check --agent codex');
  uninstallHook(f);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), {});
});

test("invalid JSON settings are left untouched", () => {
  const f = tmpFile("settings.json", "{ not json");
  assert.throws(() => installHook(f, buildHandler("claude-code", 360, false)), /not valid JSON/);
  assert.equal(fs.readFileSync(f, "utf8"), "{ not json");
});

test("version gates for onFailure", () => {
  assert.ok(compareVersions("2.1.295", "2.1.295") === 0);
  assert.ok(compareVersions("2.1.300", "2.1.295") > 0);
  assert.ok(compareVersions("2.1.195", "2.1.295") < 0);
  assert.equal(supportsOnFailure("claude-code", "2.1.195"), false);
  assert.equal(supportsOnFailure("claude-code", "2.1.295"), true);
  assert.equal(supportsOnFailure("codex", "0.172.0"), false);
  assert.equal(supportsOnFailure("codex", "0.173.0"), true);
  assert.equal(supportsOnFailure("codex", null), false);
});

test("handler identification", () => {
  assert.ok(isAskFirstHandler(buildHandler("codex", 1, false)));
  assert.ok(isAskFirstHandler({ type: "command", command: hookCommand("claude-code", "/x/askfirst-cli/dist/src/cli.js") }));
  assert.ok(!isAskFirstHandler(userHook));
});
