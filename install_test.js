// Tests for the installer's own logic (install.js). Run with: node --test
// The shared helpers have their own tests in installer/install-lib.test.cjs.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rememberedLocations, oldLocation, existingSettings, buildEntry, needsTargetInstall, lockOutOfSync } from "./install.js";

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
