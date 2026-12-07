// Tests for the Zotero plugin (zotero-plugin/): sync-state.js against a fake
// Zotero object, bootstrap.js registering and removing its endpoint, and the
// .xpi build. Run with: node --test

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync, crc32 } from "node:zlib";
import vm from "node:vm";
import { buildXpi, PLUGIN_DIR, PLUGIN_FILES } from "./tools/build-zotero-plugin.mjs";

const source = readFileSync(join(PLUGIN_DIR, "sync-state.js"), "utf8");
const load = () => {
  const ctx = {};
  vm.runInNewContext(source, ctx);
  return ctx.MCPZoteroSyncState;
};

// A fake Zotero: library 2 = group 6606399, library 1 = user 20982918.
function fakeZotero(overrides = {}) {
  const itemKeys = { 11: "AAAA1111", 12: "BBBB2222", 13: "CCCC3333" };
  const collectionKeys = { 21: "COLL0001" };
  const objects = (keys) => ({ getLibraryAndKeyFromID: (id) => (keys[id] ? { libraryID: 2, key: keys[id] } : false) });
  const Items = objects(itemKeys);
  const unsynced = { item: [12, 11, 99], collection: [21], search: [] };
  const deletedKeys = { item: ["DELETED1"], collection: [], search: [], setting: ["s1"] };
  const Z = {
    version: "10.0.6",
    initializationPromise: Promise.resolve(),
    Libraries: {
      userLibraryID: 1,
      get: (id) => ({ libraryID: id, libraryVersion: id === 2 ? 13202 : 4409, lastSync: new Date(Date.UTC(2026, 11, 5, 9, 41, 6)) }),
    },
    Groups: { getLibraryIDFromGroupID: (gid) => (gid === 6606399 ? 2 : false) },
    Users: { getCurrentUserID: () => 20982918 },
    DataObjectUtilities: {
      getTypesForLibrary: () => ["collection", "search", "item"],
      getObjectsClassForObjectType: (t) => (t === "item" ? Items : t === "collection" ? objects(collectionKeys) : objects({})),
    },
    Items,
    Sync: {
      Data: { Local: { getUnsynced: async (t) => unsynced[t], getDeleted: async (t) => deletedKeys[t] } },
      Storage: { Local: { getFilesToUpload: async () => [13] } },
      Runner: { enabled: true, syncInProgress: false },
    },
    SyncedSettings: { getUnsynced: async () => ({ tagColors: {} }) },
    Server: { Endpoints: {} },
    // Zotero's own delay; unref'd so a pending timeout doesn't hold the test.
    Promise: { delay: (ms) => new Promise((r) => setTimeout(r, ms).unref()) },
    debug: () => {},
  };
  return Object.assign(Z, overrides);
}

const call = async (Z, library) => {
  const [status, type, body] = await load().handle(Z, { searchParams: new URLSearchParams(library === undefined ? "" : { library }) }, "0.1.0");
  assert.equal(type, "application/json");
  return { status, body: JSON.parse(body) };
};

test("sync-state: a group's versions, unsynced and deleted keys, files to upload", async () => {
  const { status, body } = await call(fakeZotero(), "groups/6606399");
  assert.equal(status, 200);
  assert.deepEqual(body, {
    plugin: "0.1.0",
    zotero: "10.0.6",
    library: { type: "group", id: 6606399, libraryID: 2 },
    syncEnabled: true,
    syncInProgress: false,
    lastSync: "2026-12-05T09:41:06.000Z",
    libraryVersion: 13202,
    // 99 has no key (not loaded): left out; keys sorted.
    unsynced: { collection: ["COLL0001"], search: [], item: ["AAAA1111", "BBBB2222"], setting: 1 },
    deleted: { collection: [], search: [], item: ["DELETED1"], setting: 1 },
    filesToUpload: ["CCCC3333"],
    notIncluded: ["fulltext"],
  });
});

test("sync-state: library forms", async () => {
  const Z = fakeZotero();
  assert.equal((await call(Z, "group/6606399")).body.library.libraryID, 2);
  const user0 = await call(Z, "users/0");
  assert.deepEqual(user0.body.library, { type: "user", id: 20982918, libraryID: 1 });
  assert.equal(user0.body.libraryVersion, 4409);
  assert.equal((await call(Z, "users/20982918")).status, 200);
  assert.equal((await call(Z, "users/123")).status, 404);
  assert.equal((await call(Z, "groups/1")).status, 404);
  assert.equal((await call(Z, "6606399")).status, 400);
  assert.equal((await call(Z, undefined)).status, 400);
});

test("sync-state: a missing Zotero function answers 501 with its name", async () => {
  const Z = fakeZotero();
  delete Z.Sync.Data.Local.getUnsynced;
  const { status, body } = await call(Z, "groups/6606399");
  assert.equal(status, 501);
  assert.deepEqual(body.missing, ["Zotero.Sync.Data.Local.getUnsynced"]);
  assert.equal(body.zotero, "10.0.6");
});

test("sync-state: an error inside Zotero answers 500 with the message", async () => {
  const Z = fakeZotero();
  Z.Sync.Storage.Local.getFilesToUpload = async () => {
    throw new Error("database is busy");
  };
  const { status, body } = await call(Z, "groups/6606399");
  assert.equal(status, 500);
  assert.equal(body.error, "database is busy");
});

test("sync-state: never synced → lastSync null", async () => {
  const Z = fakeZotero();
  Z.Libraries.get = (id) => ({ libraryID: id, libraryVersion: 0, lastSync: false });
  const { body } = await call(Z, "groups/6606399");
  assert.equal(body.lastSync, null);
  assert.equal(body.libraryVersion, 0);
});

// POST /mcp-zotero/sync with a fake Zotero.Sync.Runner.sync.
const callSync = async (Z, data, query) => {
  const [status, type, body] = await load().runSync(Z, { data, searchParams: new URLSearchParams(query || "") }, "0.2.0");
  assert.equal(type, "application/json");
  return { status, body: JSON.parse(body) };
};

test("sync: runs Zotero's sync for this library only, in the background, and answers with the state after it", async () => {
  const Z = fakeZotero();
  const calls = [];
  Z.Sync.Runner.sync = async (options) => {
    calls.push(options);
    Z.Libraries.get = (id) => ({ libraryID: id, libraryVersion: 13300, lastSync: new Date(0) });
  };
  const { status, body } = await callSync(Z, { library: "groups/6606399" });
  assert.equal(status, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual([...calls[0].libraries], [2]);
  assert.equal(calls[0].background, true);
  assert.equal(typeof calls[0].onError, "function");
  assert.equal(body.libraryVersion, 13300);
  assert.equal(body.sync.done, true);
  assert.equal(body.sync.ok, true);
  assert.deepEqual(body.sync.errors, []);
  assert.equal(body.sync.timeoutSeconds, 120);
  // library from the query string works too
  assert.equal((await callSync(Z, null, "library=users/0")).status, 200);
  assert.deepEqual([...calls[1].libraries], [1]);
});

test("sync: errors passed to onError or thrown are returned, ok false", async () => {
  const Z = fakeZotero();
  Z.Sync.Runner.sync = async (options) => {
    options.onError(new Error("Precondition failed"));
  };
  let { status, body } = await callSync(Z, { library: "groups/6606399" });
  assert.equal(status, 200);
  assert.equal(body.sync.ok, false);
  assert.deepEqual(body.sync.errors, ["Precondition failed"]);
  Z.Sync.Runner.sync = async () => {
    throw new Error("offline");
  };
  ({ body } = await callSync(Z, { library: "groups/6606399" }));
  assert.deepEqual(body.sync.errors, ["offline"]);
  Z.Sync.Runner.sync = async () => false;
  ({ body } = await callSync(Z, { library: "groups/6606399" }));
  assert.equal(body.sync.ok, false);
  assert.match(body.sync.errors[0], /did not run/);
});

test("sync: on timeout 202 with the state so far; the sync is not cancelled", async () => {
  const Z = fakeZotero();
  let delayed = null;
  Z.Promise = { delay: async (ms) => { delayed = ms; } };
  Z.Sync.Runner.sync = () => new Promise(() => {});
  Z.Sync.Runner.syncInProgress = true;
  const { status, body } = await callSync(Z, { library: "groups/6606399", timeoutSeconds: 5 });
  assert.equal(status, 202);
  assert.equal(delayed, 5000);
  assert.equal(body.sync.done, false);
  assert.equal(body.sync.ok, false);
  assert.equal(body.syncInProgress, true);
  // the timeout is capped
  await callSync(Z, { library: "groups/6606399", timeoutSeconds: 99999 });
  assert.equal(delayed, 900000);
});

test("sync: sync not set up → 409; unknown library → 404; no Runner.sync → 501", async () => {
  const Z = fakeZotero();
  Z.Sync.Runner.sync = async () => {};
  Z.Sync.Runner.enabled = false;
  let r = await callSync(Z, { library: "groups/6606399" });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /not set up/);
  assert.equal(r.body.libraryVersion, 13202);
  Z.Sync.Runner.enabled = true;
  assert.equal((await callSync(Z, { library: "groups/1" })).status, 404);
  delete Z.Sync.Runner.sync;
  r = await callSync(Z, { library: "groups/6606399" });
  assert.equal(r.status, 501);
  assert.deepEqual(r.body.missing, ["Zotero.Sync.Runner.sync"]);
});

test("bootstrap: startup registers the endpoint, shutdown removes it", async () => {
  const Z = fakeZotero();
  const ctx = {
    Zotero: Z,
    Services: {
      scriptloader: {
        loadSubScript: (uri, scope) => {
          assert.equal(uri, "jar:file:///plugin.xpi!/sync-state.js");
          vm.runInNewContext(source, scope);
        },
      },
    },
  };
  vm.runInNewContext(readFileSync(join(PLUGIN_DIR, "bootstrap.js"), "utf8"), ctx);
  vm.runInContext("startup({ version: '0.1.0', rootURI: 'jar:file:///plugin.xpi!/' })", vm.createContext(ctx));
  const Endpoint = Z.Server.Endpoints["/mcp-zotero/sync-state"];
  assert.ok(Endpoint);
  const endpoint = new Endpoint();
  assert.deepEqual([...endpoint.supportedMethods], ["GET"]);
  // Zotero's server passes one object when init takes one parameter.
  assert.equal(endpoint.init.length, 1);
  const [status, , body] = await endpoint.init({ searchParams: new URLSearchParams({ library: "groups/6606399" }) });
  assert.equal(status, 200);
  assert.equal(JSON.parse(body).plugin, "0.1.0");
  const SyncEndpoint = Z.Server.Endpoints["/mcp-zotero/sync"];
  assert.ok(SyncEndpoint);
  assert.deepEqual([...new SyncEndpoint().supportedMethods], ["POST"]);
  assert.equal(new SyncEndpoint().init.length, 1);
  vm.runInContext("shutdown()", ctx);
  assert.equal(Z.Server.Endpoints["/mcp-zotero/sync-state"], undefined);
  assert.equal(Z.Server.Endpoints["/mcp-zotero/sync"], undefined);
});

test("build: the .xpi holds the plugin files, unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "xpi-"));
  try {
    const file = buildXpi(dir);
    const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, "manifest.json"), "utf8"));
    assert.ok(file.endsWith(`mcp-zotero-sync-${manifest.version}.xpi`));
    const buf = readFileSync(file);
    // Read the local headers one after another.
    const found = {};
    let at = 0;
    while (buf.readUInt32LE(at) === 0x04034b50) {
      const size = buf.readUInt32LE(at + 18);
      const nameLen = buf.readUInt16LE(at + 26);
      const name = buf.subarray(at + 30, at + 30 + nameLen).toString("utf8");
      const data = inflateRawSync(buf.subarray(at + 30 + nameLen, at + 30 + nameLen + size));
      assert.equal(crc32(data), buf.readUInt32LE(at + 14));
      found[name] = data;
      at += 30 + nameLen + size;
    }
    assert.deepEqual(Object.keys(found), PLUGIN_FILES);
    for (const name of PLUGIN_FILES) assert.equal(found[name].toString("utf8"), readFileSync(join(PLUGIN_DIR, name), "utf8").replace(/\r\n/g, "\n"));
    assert.equal(manifest.applications.zotero.id, "mcp-zotero-sync@mcp-zotero");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Zotero refuses to install an extension whose manifest lacks one of these
// (Extension.sys.mjs, "applications.zotero.<key> not provided"); the error
// it shows only says the plugin may be incompatible.
test("manifest: the keys Zotero requires", () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, "manifest.json"), "utf8"));
  const z = manifest.applications.zotero;
  assert.match(z.id, /^[a-z0-9-._]*@[a-z0-9-._]+$/i);
  assert.match(z.update_url, /^https:\/\//);
  assert.ok(z.strict_max_version);
  assert.ok(!z.strict_min_version.split(".").includes("*"));
  assert.equal(manifest.manifest_version, 2);
});
