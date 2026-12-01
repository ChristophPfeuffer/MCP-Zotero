// Tests for the installer's own logic (install.js). Run with: node --test
// The shared helpers have their own tests in installer/install-lib.test.cjs.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rememberedLocations, oldLocation, existingSettings, buildEntry, needsTargetInstall, lockOutOfSync, chooseSettings, defaultConcurrency, automaticConcurrency, chooseConcurrency, buildRecord, defaultDataDir } from "./install.js";

test("rememberedLocations: found via the entry's index.js folder + our install.json marker", () => {
  const dir = mkdtempSync(join(tmpdir(), "zot-inst-"));
  writeFileSync(join(dir, "install.json"), JSON.stringify({ installedBy: "zotero-mcp-installer", wrapperDir: "W" }));
  assert.deepEqual(rememberedLocations({ args: [join(dir, "index.js")] }), { targetDir: dir, wrapperDir: "W" });
});

test("rememberedLocations: an older setup without marker (e.g. run from the vault) isn't treated as chosen", () => {
  const dir = mkdtempSync(join(tmpdir(), "zot-inst-"));
  assert.equal(rememberedLocations({ args: [join(dir, "index.js")] }), null);
  assert.equal(rememberedLocations(undefined), null);
  assert.equal(rememberedLocations({ args: ["something-else.js"] }), null);
});

test("oldLocation: reports the previous folder only if it differs from the new target", () => {
  const entry = { args: [join("/vault", "Files", "Zotero MCP", "index.js")] };
  assert.equal(oldLocation(entry, "/appdata/zotero-mcp"), join("/vault", "Files", "Zotero MCP"));
  assert.equal(oldLocation(entry, join("/vault", "Files", "Zotero MCP")), null);
  assert.equal(oldLocation(undefined, "/x"), null);
});

test("existingSettings: mode and key from the entry; none without an entry", () => {
  assert.equal(existingSettings(undefined), null);
  assert.deepEqual(existingSettings({ env: { ZOTERO_LOCAL: "true" } }), { useLocal: true, apiKey: "" });
  assert.deepEqual(existingSettings({ env: { ZOTERO_LOCAL: "false", ZOTERO_API_KEY: "k" } }), { useLocal: false, apiKey: "k" });
});

test("buildEntry: keeps the user's extra fields/env, points at the install folder, drops the key in local mode", () => {
  const existingEntry = { command: "old", args: ["old/index.js"], env: { ZOTERO_LOCAL: "false", ZOTERO_API_KEY: "k", EXTRA: "1" }, disabled: false };
  const web = buildEntry({ existingEntry, command: "N", targetDir: "/t", useLocal: false, apiKey: "k2" });
  assert.deepEqual(web, { command: "N", args: [join("/t", "index.js")], env: { ZOTERO_LOCAL: "false", ZOTERO_API_KEY: "k2", EXTRA: "1" }, disabled: false });
  const local = buildEntry({ existingEntry, command: "N", targetDir: "/t", useLocal: true, apiKey: "k" });
  assert.equal(local.env.ZOTERO_API_KEY, undefined);
  assert.equal(local.env.ZOTERO_LOCAL, "true");
});

test("needsTargetInstall: only when package files changed or dependencies are missing", () => {
  const has = () => true;
  const none = () => false;
  assert.equal(needsTargetInstall([], "/t", has), false);
  assert.equal(needsTargetInstall(["index.js"], "/t", has), false);
  assert.equal(needsTargetInstall(["package-lock.json"], "/t", has), true);
  assert.equal(needsTargetInstall([], "/t", none), true);
});

test("lockOutOfSync: dependencies in package.json that the lock doesn't list (yet) with the same range", () => {
  const pkg = { dependencies: { a: "^1.0.0", b: "2.0.0" } };
  assert.deepEqual(lockOutOfSync(pkg, { packages: { "": { dependencies: { a: "^1.0.0", b: "2.0.0" } } } }), []);
  assert.deepEqual(lockOutOfSync(pkg, { packages: { "": { dependencies: { a: "^1.0.0" } } } }), ["b"]);
  assert.deepEqual(lockOutOfSync(pkg, null), ["a", "b"]);
});

const silent = { ok() {}, warn() {}, debug() {} };
function prompterWith(answers) {
  const asked = [];
  const next = (q) => {
    asked.push(q);
    return answers.shift() ?? "";
  };
  return { asked, ask: async (q) => next(q), confirm: async (q, d = true) => { const a = String(next(q)).trim().toLowerCase(); return a === "" ? d : a === "y"; } };
}

test("chooseSettings: an existing entry with a key is kept without a question", async () => {
  const p = prompterWith([]);
  const r = await chooseSettings(p, { env: { ZOTERO_LOCAL: "false", ZOTERO_API_KEY: "key1" } }, false, { newKey: "", log: silent });
  assert.deepEqual(r, { useLocal: false, apiKey: "key1" });
  assert.equal(p.asked.length, 0);
});

test("chooseSettings: a Web API entry WITHOUT key asks for it on every run (not only with --change-settings)", async () => {
  const entry = { env: { ZOTERO_LOCAL: "false" } };
  const p = prompterWith(["newkey"]);
  assert.deepEqual(await chooseSettings(p, entry, false, { newKey: "", log: silent }), { useLocal: false, apiKey: "newkey" });
  assert.match(p.asked[0], /Zotero API key/);
  const skip = prompterWith([""]);
  assert.deepEqual(await chooseSettings(skip, entry, false, { newKey: "", log: silent }), { useLocal: false, apiKey: "" }, "Enter leaves it empty — asked again next run");
  const local = prompterWith([]);
  await chooseSettings(local, { env: { ZOTERO_LOCAL: "true" } }, false, { newKey: "", log: silent });
  assert.equal(local.asked.length, 0, "local mode needs no key");
});

test("chooseSettings: a key from another Claude Desktop config is offered first", async () => {
  const otherKey = { value: "fromstore", path: "store.json" };
  const yes = prompterWith(["y"]);
  assert.equal((await chooseSettings(yes, { env: { ZOTERO_LOCAL: "false" } }, false, { otherKey, newKey: "", log: silent })).apiKey, "fromstore");
  assert.match(yes.asked[0], /from store\.json/);
  assert.ok(!yes.asked[0].includes("fromstore"), "the offered key is masked");
  const no = prompterWith(["n", "typed"]);
  assert.equal((await chooseSettings(no, { env: { ZOTERO_LOCAL: "false" } }, false, { otherKey, newKey: "", log: silent })).apiKey, "typed");
  const first = prompterWith(["y", "y"]); // no entry yet: Web API? yes, use other key? yes
  assert.deepEqual(await chooseSettings(first, undefined, false, { otherKey, newKey: "", log: silent }), { useLocal: false, apiKey: "fromstore" });
});

test("automatic worker count: half the physical cores (no fixed upper value), at least 1, and at most a quarter of the memory (300 MB per worker)", () => {
  const GB = 2 ** 30;
  assert.deepEqual(automaticConcurrency(8, 32 * GB), { value: 4, why: "half of 8 physical cores" }, "Alienware");
  assert.equal(defaultConcurrency(2, 16 * GB), 1, "T450");
  assert.equal(defaultConcurrency(1, 8 * GB), 1);
  assert.equal(defaultConcurrency(6, 16 * GB), 3);
  assert.equal(defaultConcurrency(24, 64 * GB), 12, "no fixed upper value");
  assert.deepEqual(automaticConcurrency(8, 2 * GB), { value: 1, why: "limited by memory: 2 GB, a quarter of it at 300 MB per worker" });
  assert.equal(defaultConcurrency(8, 4 * GB), 3, "4 GB: 1024 MB / 300 MB");
  assert.equal(automaticConcurrency(null, 32 * GB, 8).why, "half of 8 logical cores (the physical ones could not be found out)");
});

test("chooseConcurrency: no value → the automatic one; the same → nothing asked; another value → both are shown, Enter takes the automatic one, No keeps the entry's", async () => {
  const auto = { value: 4, why: "half of 8 physical cores" };
  const logs = [];
  const log = { debug: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const prompter = (answer) => ({ asked: [], async confirm(q) { this.asked.push(q); return answer; } });
  const none = prompter(true);
  assert.equal(await chooseConcurrency(none, { env: {} }, auto, { log }), 4);
  assert.deepEqual(none.asked, []);
  const same = prompter(true);
  assert.equal(await chooseConcurrency(same, { env: { ZOTERO_CONCURRENCY: "4" } }, auto, { log }), 4);
  assert.deepEqual(same.asked, []);
  const yes = prompter(true);
  assert.equal(await chooseConcurrency(yes, { env: { ZOTERO_CONCURRENCY: "2" } }, auto, { log }), 4);
  assert.deepEqual(yes.asked, ["Use the automatic value 4? No = keep 2"]);
  assert.ok(logs.includes("ZOTERO_CONCURRENCY in the entry: 2. Automatic for this machine: 4 (half of 8 physical cores)."));
  const no = prompter(false);
  assert.equal(await chooseConcurrency(no, { env: { ZOTERO_CONCURRENCY: "2" } }, auto, { log }), "2");
});

test("buildEntry: ZOTERO_CONCURRENCY is the value chooseConcurrency settled on; ZOTERO_DATA_DIR is added when missing, a value set by hand is kept", () => {
  const fresh = buildEntry({ existingEntry: { env: {} }, command: "N", targetDir: "/t", useLocal: false, apiKey: "k", concurrency: 2, dataDir: "C:/Users/u/Zotero" });
  assert.equal(fresh.env.ZOTERO_CONCURRENCY, "2");
  assert.equal(fresh.env.ZOTERO_DATA_DIR, "C:/Users/u/Zotero");
  const manual = buildEntry({ existingEntry: { env: { ZOTERO_CONCURRENCY: "3", ZOTERO_DATA_DIR: "D:/Zotero" } }, command: "N", targetDir: "/t", useLocal: false, apiKey: "k", concurrency: "3", dataDir: "C:/Users/u/Zotero" });
  assert.equal(manual.env.ZOTERO_CONCURRENCY, "3", "kept: the user chose the entry's value");
  const chosen = buildEntry({ existingEntry: { env: { ZOTERO_CONCURRENCY: "2" } }, command: "N", targetDir: "/t", useLocal: false, apiKey: "k", concurrency: 4 });
  assert.equal(chosen.env.ZOTERO_CONCURRENCY, "4", "replaced: the user chose the automatic value");
  assert.equal(manual.env.ZOTERO_DATA_DIR, "D:/Zotero");
  const none = buildEntry({ existingEntry: { env: {} }, command: "N", targetDir: "/t", useLocal: false, apiKey: "k", concurrency: 2 });
  assert.equal(none.env.ZOTERO_DATA_DIR, undefined, "no Zotero folder found: left to the MCP's default");
});

test("buildRecord: the commit and code of the installed build; program files with uncommitted changes are listed", () => {
  const git = (status) => (args) => (args[0] === "rev-parse" ? { status: 0, stdout: "3de21eb\n" } : { status: 0, stdout: status });
  assert.deepEqual(buildRecord("/r", "c0de1234", git("")), { commit: "3de21eb", code: "c0de1234" });
  assert.deepEqual(buildRecord("/r", "c0de1234", git(" M jobs.js\n?? assess.js\n")), { commit: "3de21eb", code: "c0de1234", uncommitted: ["jobs.js", "assess.js"] });
  assert.deepEqual(buildRecord("/r", "c0de1234", () => ({ status: 128, stdout: "" })), { commit: null, code: "c0de1234" });
});

test("defaultDataDir: ~/Zotero when it has a storage folder, else none", () => {
  assert.equal(defaultDataDir("/home/u", (p) => p === join("/home/u", "Zotero", "storage")), join("/home/u", "Zotero"));
  assert.equal(defaultDataDir("/home/u", () => false), null);
});
