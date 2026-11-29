// Tests for the installer's own logic (install.js). Run with: node --test
// The shared helpers have their own tests in installer/install-lib.test.cjs.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rememberedLocations, oldLocation, existingSettings, buildEntry, needsTargetInstall, lockOutOfSync, chooseSettings, defaultConcurrency, buildRecord, defaultDataDir } from "./install.js";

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

test("defaultConcurrency: 2 worker threads (measured on the T450), never more than the machine has", () => {
  assert.deepEqual([defaultConcurrency(1), defaultConcurrency(2), defaultConcurrency(4), defaultConcurrency(16)], [1, 2, 2, 2]);
});

test("buildEntry: ZOTERO_CONCURRENCY and ZOTERO_DATA_DIR are added when missing; values set by hand are kept", () => {
  const fresh = buildEntry({ existingEntry: { env: {} }, command: "N", targetDir: "/t", useLocal: false, apiKey: "k", concurrency: 2, dataDir: "C:/Users/u/Zotero" });
  assert.equal(fresh.env.ZOTERO_CONCURRENCY, "2");
  assert.equal(fresh.env.ZOTERO_DATA_DIR, "C:/Users/u/Zotero");
  const manual = buildEntry({ existingEntry: { env: { ZOTERO_CONCURRENCY: "3", ZOTERO_DATA_DIR: "D:/Zotero" } }, command: "N", targetDir: "/t", useLocal: false, apiKey: "k", concurrency: 2, dataDir: "C:/Users/u/Zotero" });
  assert.equal(manual.env.ZOTERO_CONCURRENCY, "3");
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
