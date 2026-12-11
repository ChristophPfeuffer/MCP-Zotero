// Tests for addressing libraries and collections by name: resolveLibrary,
// fetchCollections / resolveCollection / fetchCollectionItems, the
// list_collections tool and the 'collection' parameter of search_items,
// list_items_by_added, audit_index_coverage and assess_attachments.
//
// Run with:  node --test
// Zotero's Web API is faked; nothing leaves this computer.

import test from "node:test";
import assert from "node:assert/strict";

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

async function freshImport(env) {
  const prevEnv = { ...process.env };
  Object.assign(process.env, env);
  const mod = await import(`./index.js?t=${Date.now()}-${Math.random()}`);
  process.env = prevEnv;
  return mod;
}

const WEB = { ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" };

// Collections of the fake DarTwin group:
//   Resources JKU (RJKU0001)
//     Papers (PAPR0001)
//       Deep (DEEP0001)
//   Archive (ARCH0001)
//     Papers (PAPR0002)        ← a second "Papers"
//   Old (OLD00001, in the trash)
const COLLECTIONS = [
  { key: "RJKU0001", data: { name: "Resources JKU", parentCollection: false }, meta: { numItems: 2, numCollections: 1 } },
  { key: "PAPR0001", data: { name: "Papers", parentCollection: "RJKU0001" }, meta: { numItems: 2, numCollections: 1 } },
  { key: "DEEP0001", data: { name: "Deep", parentCollection: "PAPR0001" }, meta: { numItems: 1, numCollections: 0 } },
  { key: "ARCH0001", data: { name: "Archive", parentCollection: false }, meta: { numItems: 0, numCollections: 1 } },
  { key: "PAPR0002", data: { name: "Papers", parentCollection: "ARCH0001" }, meta: { numItems: 1, numCollections: 0 } },
  { key: "OLD00001", data: { name: "Old", parentCollection: false, deleted: true }, meta: { numItems: 0 } },
];
const it = (key, title, dateAdded = "2026-09-01T10:00:00Z", extra = {}) => ({
  key,
  data: { key, itemType: "journalArticle", title, dateAdded, collections: [], tags: [], creators: [], ...extra },
  meta: { numChildren: 0 },
});
// direct items per collection; ITEM0002 sits in two collections of the subtree
const IN = {
  RJKU0001: [it("ITEM0001", "Top paper", "2026-09-01T10:00:00Z"), it("ITEM0002", "Shared paper", "2026-10-01T10:00:00Z")],
  PAPR0001: [it("ITEM0002", "Shared paper", "2026-10-01T10:00:00Z"), it("ITEM0003", "Sub paper", "2026-11-01T10:00:00Z")],
  DEEP0001: [it("ITEM0004", "Deep paper", "2026-12-01T10:00:00Z")],
  PAPR0002: [it("ITEM0009", "Archived paper")],
  ARCH0001: [],
};

function fakeApi({ trash = [], groups = [{ id: 6606399, data: { name: "DarTwin" } }], userCollections = [] } = {}) {
  const calls = [];
  const fetchFn = async (url) => {
    const u = new URL(url);
    const p = u.pathname;
    const q = u.searchParams;
    calls.push(p + u.search);
    const res = (body) => ({ ok: true, status: 200, statusText: "", headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body });
    const page = (list) => list.slice(Number(q.get("start") || 0), Number(q.get("start") || 0) + Number(q.get("limit") || 25));
    if (p.startsWith("/keys/")) return res({ userID: 1, username: "uwe" });
    if (p === "/users/1/groups") return res(groups);
    if (/\/items\/trash$/.test(p)) {
      if (q.get("format") === "keys") return { ok: true, status: 200, statusText: "", headers: { get: () => null }, text: async () => trash.join("\n"), json: async () => trash };
      return res([]);
    }
    if (p === "/groups/6606399/collections") return res(page(COLLECTIONS));
    if (/^\/groups\/6606399\/items\/[A-Z0-9]+\/children$/.test(p)) return res([]);
    if (p === "/users/1/collections") return res(page(userCollections));
    const m = p.match(/^\/groups\/6606399\/collections\/([A-Z0-9]+)\/items(\/top)?$/);
    if (m) {
      let list = IN[m[1]] || [];
      if (q.get("q")) list = list.filter((x) => x.data.title.toLowerCase().includes(q.get("q").toLowerCase()));
      return res(page(list));
    }
    throw new Error(`unexpected ${url}`);
  };
  return { calls, fetchFn };
}

async function mcpClient(mod) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mod.server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const raw = (name, args) => client.callTool({ name, arguments: args });
  const call = async (name, args) => {
    const r = await raw(name, args);
    assert.ok(!r.isError, `${name} failed: ${r.content[0].text}`);
    if (!r.content[0].text.startsWith("{")) return r.content[0].text;
    const value = JSON.parse(r.content[0].text);
    if (mod.outputSchemas[name]) {
      const check = mod.checkOutput(name, value);
      assert.ok(check.ok, `${name}: answer doesn't fit its output schema — update outputSchemas in index.js: ${check.error}`);
    }
    return value;
  };
  return { call, raw, close: () => client.close() };
}

// --- libraries --------------------------------------------------------------

test("resolveLibrary: a name (case-insensitive) gives the library; a numeric ID with type makes no request", async () => {
  const mod = await freshImport(WEB);
  const api = fakeApi();
  globalThis.fetch = api.fetchFn;
  assert.deepEqual(await mod.resolveLibrary(undefined, "dartwin"), { type: "groups", id: "6606399", name: "DarTwin" });
  assert.deepEqual(await mod.resolveLibrary(undefined, " My Library "), { type: "users", id: "1", name: "My Library" });
  const before = api.calls.length;
  assert.deepEqual(await mod.resolveLibrary("group", "6606399"), { type: "groups", id: "6606399", name: "DarTwin" }, "the name known from the listing above");
  assert.equal(api.calls.length, before);
});

test("resolveLibrary: an unknown name lists the accessible libraries; a name two libraries carry is refused", async () => {
  const mod = await freshImport(WEB);
  globalThis.fetch = fakeApi({ groups: [{ id: 1, data: { name: "Twin" } }, { id: 2, data: { name: "twin" } }] }).fetchFn;
  await assert.rejects(mod.resolveLibrary(undefined, "Dar"), /No accessible library with the ID or name 'Dar'[\s\S]*My Library \(user, id 1\)[\s\S]*Twin \(group, id 1\)/);
  await assert.rejects(mod.resolveLibrary(undefined, "TWIN"), /ambiguous[\s\S]*id 1[\s\S]*id 2/);
  assert.equal((await mod.resolveLibrary("group", "Twin").catch((e) => e)).constructor, Error, "the type does not split two groups");
});

test("search_items with library_id 'DarTwin' asks /groups/6606399 (was HTTP 400 'Invalid group ID')", async () => {
  const mod = await freshImport(WEB);
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname);
    const res = (body) => ({ ok: true, status: 200, statusText: "", headers: { get: () => null }, text: async () => (Array.isArray(body) ? body.join("\n") : JSON.stringify(body)), json: async () => body });
    if (u.pathname.startsWith("/keys/")) return res({ userID: 1 });
    if (u.pathname === "/users/1/groups") return res([{ id: 6606399, data: { name: "DarTwin" } }]);
    if (u.pathname.endsWith("/items/trash")) return res([]);
    if (u.pathname === "/groups/6606399/items") return res([it("ITEM0001", "Top paper")]);
    throw new Error(`unexpected ${url}`);
  };
  const c = await mcpClient(mod);
  try {
    const r = await c.call("search_items", { query: "paper", library_id: "DarTwin" });
    assert.equal(r.count, 1);
    assert.equal(r.items[0].library.name, "DarTwin");
    assert.ok(!calls.some((p) => p.includes("/groups/DarTwin")), calls.join(" "));
  } finally {
    await c.close();
  }
});

// --- collections --------------------------------------------------------------

test("fetchCollections: paths from the top, trash left out, sorted by path", async () => {
  const mod = await freshImport(WEB);
  globalThis.fetch = fakeApi().fetchFn;
  const cols = await mod.fetchCollections({ type: "groups", id: "6606399" });
  assert.deepEqual(cols.map((c) => c.path), ["Archive", "Archive/Papers", "Resources JKU", "Resources JKU/Papers", "Resources JKU/Papers/Deep"]);
  assert.deepEqual(cols.find((c) => c.key === "PAPR0001"), { key: "PAPR0001", name: "Papers", parentCollection: "RJKU0001", numItems: 2, numCollections: 1, path: "Resources JKU/Papers" });
});

test("collectionSubtree: the collection first, then every depth; a cycle does not loop", () => {
  return freshImport(WEB).then((mod) => {
    const cols = [{ key: "A" }, { key: "B", parentCollection: "A" }, { key: "C", parentCollection: "B" }, { key: "D" }];
    assert.deepEqual(mod.collectionSubtree(cols, "A"), ["A", "B", "C"]);
    assert.deepEqual(mod.collectionSubtree([{ key: "X", parentCollection: "Y" }, { key: "Y", parentCollection: "X" }], "X"), ["X", "Y"]);
  });
});

test("resolveCollection: by name, path (spaces and case ignored) or key; subcollections by default", async () => {
  const mod = await freshImport(WEB);
  globalThis.fetch = fakeApi().fetchFn;
  const byName = await mod.resolveCollection("resources jku", { library_id: "DarTwin" });
  assert.equal(byName.collection.key, "RJKU0001");
  assert.deepEqual(byName.keys, ["RJKU0001", "PAPR0001", "DEEP0001"]);
  const byPath = await mod.resolveCollection("Resources JKU / papers", {});
  assert.equal(byPath.collection.key, "PAPR0001");
  assert.equal(byPath.library.name, "DarTwin", "found by searching every library");
  const byKey = await mod.resolveCollection("DEEP0001", { includeSubcollections: false });
  assert.deepEqual(byKey.keys, ["DEEP0001"]);
});

test("resolveCollection: an ambiguous name lists every candidate with path and key; an unknown one suggests similar ones", async () => {
  const mod = await freshImport(WEB);
  globalThis.fetch = fakeApi().fetchFn;
  await assert.rejects(mod.resolveCollection("Papers", { library_id: "6606399" }), (e) => {
    assert.match(e.message, /ambiguous — 2 collections/);
    assert.match(e.message, /Archive\/Papers \(key PAPR0002/);
    assert.match(e.message, /Resources JKU\/Papers \(key PAPR0001/);
    return true;
  });
  await assert.rejects(mod.resolveCollection("JKU", { library_id: "DarTwin" }), /No collection[\s\S]*Similar:[\s\S]*Resources JKU \(key RJKU0001/);
  await assert.rejects(mod.resolveCollection("Old", { library_id: "DarTwin" }), /No collection/, "a collection in the trash is not found");
});

test("fetchCollectionItems: each item once across the subtree, trashed items left out", async () => {
  const mod = await freshImport(WEB);
  globalThis.fetch = fakeApi({ trash: ["ITEM0004"] }).fetchFn;
  const items = await mod.fetchCollectionItems({ type: "groups", id: "6606399", name: "DarTwin" }, ["RJKU0001", "PAPR0001", "DEEP0001"]);
  assert.deepEqual(items.map((x) => x.key), ["ITEM0001", "ITEM0002", "ITEM0003"]);
});

// --- tools --------------------------------------------------------------

test("list_collections: every collection with path; query filters by path; library by name", async () => {
  const mod = await freshImport(WEB);
  globalThis.fetch = fakeApi().fetchFn;
  const c = await mcpClient(mod);
  try {
    const all = await c.call("list_collections", {});
    const dartwin = all.libraries.find((l) => l.library.id === "6606399");
    assert.equal(dartwin.count, 5);
    const jku = await c.call("list_collections", { library_id: "DarTwin", query: "jku" });
    assert.equal(jku.libraries.length, 1);
    assert.deepEqual(jku.libraries[0].collections.map((x) => x.path), ["Resources JKU", "Resources JKU/Papers", "Resources JKU/Papers/Deep"]);
  } finally {
    await c.close();
  }
});

test("search_items with collection: no query needed, subcollections by default, limit and total, query narrows", async () => {
  const mod = await freshImport(WEB);
  globalThis.fetch = fakeApi().fetchFn;
  const c = await mcpClient(mod);
  try {
    const r = await c.call("search_items", { collection: "Resources JKU", library_id: "DarTwin" });
    assert.equal(r.query, null);
    assert.deepEqual(r.items.map((x) => x.key), ["ITEM0001", "ITEM0002", "ITEM0003", "ITEM0004"]);
    assert.equal(r.total, 4);
    assert.deepEqual(r.collection, { library: r.collection.library, key: "RJKU0001", name: "Resources JKU", path: "Resources JKU", includeSubcollections: true, collectionsIncluded: 3 });
    const direct = await c.call("search_items", { collection: "Resources JKU", include_subcollections: false });
    assert.deepEqual(direct.items.map((x) => x.key), ["ITEM0001", "ITEM0002"]);
    const limited = await c.call("search_items", { collection: "RJKU0001", limit: 2 });
    assert.equal(limited.count, 2);
    assert.equal(limited.total, 4);
    assert.match(limited.notes.join(" "), /4 items match; the first 2/);
    const q = await c.call("search_items", { collection: "Resources JKU", query: "deep" });
    assert.deepEqual(q.items.map((x) => x.key), ["ITEM0004"]);
    const dated = await c.call("search_items", { collection: "Resources JKU", added_after: "2026-10-15" });
    assert.deepEqual(dated.items.map((x) => x.key), ["ITEM0004", "ITEM0003"], "newest added first");
  } finally {
    await c.close();
  }
});

test("search_items: neither query nor collection, or include_subcollections alone, is refused", async () => {
  const mod = await freshImport(WEB);
  globalThis.fetch = fakeApi().fetchFn;
  const c = await mcpClient(mod);
  try {
    const r1 = await c.raw("search_items", {});
    assert.ok(r1.isError);
    assert.match(r1.content[0].text, /give a search text, or a collection/);
    const r2 = await c.raw("search_items", { query: "x", include_subcollections: false });
    assert.ok(r2.isError);
    assert.match(r2.content[0].text, /needs 'collection'/);
  } finally {
    await c.close();
  }
});

test("list_items_by_added with collection: the subtree, newest added first, limit reported", async () => {
  const mod = await freshImport(WEB);
  globalThis.fetch = fakeApi().fetchFn;
  const c = await mcpClient(mod);
  try {
    const r = await c.call("list_items_by_added", { collection: "Resources JKU", limit: 3 });
    assert.equal(r.collection.key, "RJKU0001");
    assert.equal(r.libraries.length, 1);
    assert.deepEqual(r.libraries[0].items.map((x) => x.key), ["ITEM0004", "ITEM0003", "ITEM0002"]);
    assert.equal(r.libraries[0].limitReached, true);
  } finally {
    await c.close();
  }
});

test("audit_index_coverage with collection: only the collection's items are checked", async () => {
  const mod = await freshImport(WEB);
  const api = fakeApi();
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const res = (body) => ({ ok: true, status: 200, statusText: "", headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body });
    if (u.pathname === "/groups/6606399/items/top") return res([it("ITEM0001", "Top paper"), it("ITEM0003", "Sub paper"), it("ITEM0009", "Archived paper")]);
    if (u.pathname === "/groups/6606399/items" && u.searchParams.get("itemType") === "attachment") return res([]);
    return api.fetchFn(url);
  };
  const c = await mcpClient(mod);
  try {
    const text = await c.call("audit_index_coverage", { collection: "Resources JKU/Papers", include_subcollections: false });
    assert.match(text, /^Scope: collection 'Resources JKU\/Papers' \(key PAPR0001, DarTwin\), without subcollections, 2 top-level items\./);
    assert.match(text, /ITEM0003/);
    assert.ok(!text.includes("ITEM0001") && !text.includes("ITEM0009"), text);
  } finally {
    await c.close();
  }
});

test("assessmentAttachments: several collection keys are each listed", async () => {
  const mod = await freshImport(WEB);
  const api = fakeApi();
  globalThis.fetch = api.fetchFn;
  await mod.assessmentAttachments({ library: { type: "group", id: "6606399" }, collection: ["RJKU0001", "PAPR0001"] });
  assert.ok(api.calls.some((x) => x.startsWith("/groups/6606399/collections/RJKU0001/items/top")));
  assert.ok(api.calls.some((x) => x.startsWith("/groups/6606399/collections/PAPR0001/items/top")));
});

test("fetchAcrossLibraries: a library pinned by name carries its name; by numeric ID with type: no request, and the name once the libraries were listed", async () => {
  const mod = await freshImport(WEB);
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname);
    const res = (body) => ({ ok: true, status: 200, statusText: "", headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body });
    if (u.pathname.startsWith("/keys/")) return res({ userID: 1 });
    if (u.pathname === "/users/1/groups") return res([{ id: 6606399, data: { name: "DarTwin" } }]);
    if (u.pathname === "/groups/6606399/items/K1") return res({ key: "K1", data: { key: "K1" } });
    throw new Error(`unexpected ${url}`);
  };
  const first = await mod.fetchAcrossLibraries("/items/K1?format=json", "group", "6606399");
  assert.deepEqual(first.library, { type: "groups", id: "6606399" }, "nothing listed yet, no request for the name");
  assert.deepEqual(calls, ["/groups/6606399/items/K1"]);
  const byName = await mod.fetchAcrossLibraries("/items/K1?format=json", undefined, "DarTwin");
  assert.deepEqual(byName.library, { type: "groups", id: "6606399", name: "DarTwin" });
  calls.length = 0;
  const byId = await mod.fetchAcrossLibraries("/items/K1?format=json", "group", "6606399");
  assert.deepEqual(byId.library, { type: "groups", id: "6606399", name: "DarTwin" });
  assert.deepEqual(calls, ["/groups/6606399/items/K1"], "still one request");
});

test("audit_index_coverage with collection: '1 collection', not '1 collections'", async () => {
  const mod = await freshImport(WEB);
  const api = fakeApi();
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const res = (body) => ({ ok: true, status: 200, statusText: "", headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body });
    if (u.pathname === "/groups/6606399/items/top") return res([it("ITEM0004", "Deep paper")]);
    if (u.pathname === "/groups/6606399/items" && u.searchParams.get("itemType") === "attachment") return res([]);
    return api.fetchFn(url);
  };
  const c = await mcpClient(mod);
  try {
    assert.match(await c.call("audit_index_coverage", { collection: "DEEP0001" }), /with its subcollections \(1 collection\),/);
    assert.match(await c.call("audit_index_coverage", { collection: "Resources JKU" }), /with its subcollections \(3 collections\),/);
  } finally {
    await c.close();
  }
});
