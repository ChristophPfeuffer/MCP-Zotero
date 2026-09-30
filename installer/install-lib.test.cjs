// Tests for install-lib.cjs. Kept IDENTICAL in both repositories, like the
// library itself. Run with:  node --test "installer/*.test.cjs"

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const lib = require("./install-lib.cjs");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "install-lib-"));
}

function quietLog() {
  const lines = [];
  const rec = (kind) => (msg) => lines.push(`${kind}: ${msg}`);
  return { lines, section: rec("section"), debug: rec("debug"), ok: rec("ok"), warn: rec("warn"), fail: rec("fail") };
}

// A prompter that answers from a fixed list and records what was asked.
function scriptedPrompter(answers) {
  const asked = [];
  return {
    asked,
    async confirm(q) {
      asked.push(q);
      return lib.isYes(answers.shift() ?? "", true);
    },
  };
}

test("appDataRoot: %LOCALAPPDATA% on Windows, Application Support on macOS", () => {
  assert.equal(lib.appDataRoot({ platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, home: "C:\\Users\\u" }), "C:\\Users\\u\\AppData\\Local");
  assert.equal(lib.appDataRoot({ platform: "darwin", env: {}, home: "/Users/u" }), path.join("/Users/u", "Library", "Application Support"));
  assert.equal(lib.defaultTarget("node", { platform: "darwin", env: {}, home: "/Users/u" }), path.join("/Users/u", "Library", "Application Support", "node"));
});

test("stripQuotes: removes the quotes a dragged-in path arrives with", () => {
  assert.equal(lib.stripQuotes('"C:\\My Folder"'), "C:\\My Folder");
  assert.equal(lib.stripQuotes("'/Users/u/x y'"), "/Users/u/x y");
  assert.equal(lib.stripQuotes("  plain  "), "plain");
});

test("isYes: empty answer takes the default; y/yes/j/ja are yes", () => {
  assert.equal(lib.isYes("", true), true);
  assert.equal(lib.isYes("", false), false);
  for (const a of ["y", "YES", "j", "Ja"]) assert.equal(lib.isYes(a, false), true);
  assert.equal(lib.isYes("n", true), false);
});

test("createPrompter.askPath: Enter keeps the default, a typed path replaces it", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const p = lib.createPrompter(input, output);
  input.write("\n");
  input.write('"/tmp/other place"\n');
  input.end();
  assert.equal(await p.askPath("Target", "/default"), "/default");
  assert.equal(await p.askPath("Target", "/default"), path.resolve("/tmp/other place"));
  p.close();
});

test("deepEqual: key order doesn't matter, values do", () => {
  assert.ok(lib.deepEqual({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 }));
  assert.ok(!lib.deepEqual({ a: 1 }, { a: 1, b: undefined }));
  assert.ok(!lib.deepEqual([1, 2], [2, 1]));
});

test("writeIfChanged: created -> unchanged -> updated", () => {
  const f = path.join(tmpDir(), "sub", "x.txt");
  assert.equal(lib.writeIfChanged(f, "a"), "created");
  const mtime = fs.statSync(f).mtimeMs;
  assert.equal(lib.writeIfChanged(f, "a"), "unchanged");
  assert.equal(fs.statSync(f).mtimeMs, mtime, "an unchanged file must not be rewritten");
  assert.equal(lib.writeIfChanged(f, "b"), "updated");
  assert.equal(fs.readFileSync(f, "utf8"), "b");
});

test("syncFiles / filesDiffer: only changed files are reported and copied", () => {
  const src = tmpDir();
  const dst = tmpDir();
  fs.writeFileSync(path.join(src, "a.js"), "A");
  fs.writeFileSync(path.join(src, "b.js"), "B");
  fs.writeFileSync(path.join(dst, "a.js"), "A");
  assert.deepEqual(lib.filesDiffer(src, dst, ["a.js", "b.js"]), ["b.js"]);
  assert.deepEqual(lib.syncFiles(src, dst, ["a.js", "b.js"]), { created: ["b.js"], updated: [], unchanged: ["a.js"] });
  assert.deepEqual(lib.filesDiffer(src, dst, ["a.js", "b.js"]), []);
});

test("candidateConfigPaths + resolveConfigPath: standard and Store locations on Windows", () => {
  const local = tmpDir();
  fs.mkdirSync(path.join(local, "Packages", "Claude_abc123"), { recursive: true });
  const c = lib.candidateConfigPaths({ platform: "win32", env: { APPDATA: "R", LOCALAPPDATA: local }, home: "H" });
  assert.equal(c[0].tag, "standard");
  assert.equal(c[1].tag, "store");
  assert.match(c[1].path, /Claude_abc123[\\/]LocalCache[\\/]Roaming[\\/]Claude[\\/]claude_desktop_config\.json$/);
  assert.equal(lib.resolveConfigPath(c, () => false).tag, "store", "nothing exists yet -> Store path");
  assert.equal(lib.resolveConfigPath(c, (p) => p === c[0].path).tag, "standard", "existing file wins");
});

test("planEntry: unchanged / new / changed (with masked key in the change list)", () => {
  const entry = { command: "n", args: ["x"], env: { OBSIDIAN_API_KEY: "abcdefghijklmnop" } };
  const config = { mcpServers: { obsidian: { args: ["x"], env: { OBSIDIAN_API_KEY: "abcdefghijklmnop" }, command: "n" } } };
  assert.equal(lib.planEntry(config, "obsidian", entry).status, "unchanged");
  assert.equal(lib.planEntry({ mcpServers: {} }, "obsidian", entry).status, "new");
  const changed = lib.planEntry(config, "obsidian", { ...entry, env: { OBSIDIAN_API_KEY: "zzzzefghijklzzzz" } });
  assert.equal(changed.status, "changed");
  assert.equal(changed.changes.length, 1);
  assert.ok(!changed.changes[0].includes("abcdefghijklmnop"), "old key must be masked");
  assert.ok(!changed.changes[0].includes("zzzzefghijklzzzz"), "new key must be masked");
});

test("applyClaudeEntry: an identical entry asks nothing and writes nothing", async () => {
  const dir = tmpDir();
  const configPath = path.join(dir, "claude_desktop_config.json");
  const entry = { command: "n", args: ["x"] };
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { zotero: entry }, other: 1 }));
  const before = fs.readFileSync(configPath, "utf8");
  const prompter = scriptedPrompter([]);
  const status = await lib.applyClaudeEntry({ configPath, name: "zotero", entry: { ...entry }, prompter, log: quietLog() });
  assert.equal(status, "unchanged");
  assert.equal(prompter.asked.length, 0, "no question when nothing would change");
  assert.equal(fs.readFileSync(configPath, "utf8"), before);
  assert.equal(fs.readdirSync(dir).length, 1, "no backup file either");
});

test("applyClaudeEntry: a changed entry asks once, backs up, keeps other servers and keys", async () => {
  const dir = tmpDir();
  const configPath = path.join(dir, "claude_desktop_config.json");
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { zotero: { command: "old" }, other: { command: "keep" } }, globalShortcut: "x" }));
  const prompter = scriptedPrompter(["y"]);
  const status = await lib.applyClaudeEntry({ configPath, name: "zotero", entry: { command: "new" }, prompter, log: quietLog() });
  assert.equal(status, "changed");
  assert.equal(prompter.asked.length, 1);
  const written = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.deepEqual(written, { mcpServers: { zotero: { command: "new" }, other: { command: "keep" } }, globalShortcut: "x" });
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes(".bak-")).length, 1);
});

test("applyClaudeEntry: declining leaves the file untouched", async () => {
  const dir = tmpDir();
  const configPath = path.join(dir, "claude_desktop_config.json");
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
  const before = fs.readFileSync(configPath, "utf8");
  const status = await lib.applyClaudeEntry({ configPath, name: "z", entry: { command: "c" }, prompter: scriptedPrompter(["n"]), log: quietLog() });
  assert.equal(status, "declined");
  assert.equal(fs.readFileSync(configPath, "utf8"), before);
});

test("readClaudeConfig: missing file -> empty config; broken JSON -> clear error", () => {
  const dir = tmpDir();
  assert.deepEqual(lib.readClaudeConfig(path.join(dir, "none.json")), { mcpServers: {} });
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{ not json");
  assert.throws(() => lib.readClaudeConfig(bad), /isn't valid JSON/);
});

test("ensureNodeCommand: Windows writes the wrapper once, then reports unchanged; macOS uses the absolute path", () => {
  const dir = tmpDir();
  const a = lib.ensureNodeCommand({ wrapperDir: dir, platform: "win32", execPath: "C:\\node\\node.exe" });
  assert.equal(a.status, "created");
  assert.equal(a.command, path.join(dir, "node-wrapper.cmd"));
  assert.match(fs.readFileSync(a.command, "utf8"), /"C:\\node\\node\.exe" %\*\r\n/);
  assert.equal(lib.ensureNodeCommand({ wrapperDir: dir, platform: "win32", execPath: "C:\\node\\node.exe" }).status, "unchanged");
  assert.equal(lib.ensureNodeCommand({ wrapperDir: dir, platform: "win32", execPath: "C:\\node2\\node.exe" }).status, "updated");
  assert.deepEqual(lib.ensureNodeCommand({ wrapperDir: dir, platform: "darwin", execPath: "/opt/node/bin/node" }), { command: "/opt/node/bin/node", status: "not-needed" });
});

test("maskSecret: never shows the full secret", () => {
  assert.equal(lib.maskSecret("12345678"), "********");
  assert.equal(lib.maskSecret("abcdefghijkl"), "abcd****ijkl");
});
