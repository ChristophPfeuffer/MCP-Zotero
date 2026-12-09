// Tests for sync-check.js (is the local copy of a library at the Web API's
// version?). A fake fetch plays the plugin and the Web API; no Zotero needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSyncCheck, pendingOf, CACHE_MS } from "./sync-check.js";

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const LIB = "groups/6606399";

// A sync state with nothing pending, at the given version.
function cleanState(version = 13328, extra = {}) {
  return {
    plugin: "0.2.0",
    zotero: "10.0.10",
    library: { type: "group", id: 6606399, libraryID: 2 },
    syncEnabled: true,
    syncInProgress: false,
    lastSync: "2026-12-07T08:27:47.000Z",
    libraryVersion: version,
    unsynced: { collection: [], search: [], item: [], setting: 0 },
    deleted: { collection: [], search: [], item: [], setting: 0 },
    filesToUpload: [],
    notIncluded: ["fulltext"],
    ...extra,
  };
}

const reply = (status, body, headers = {}) => ({
  status,
  headers: { get: (h) => headers[h] ?? null },
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});

// Installs a fake fetch. handlers: {state, sync, web} → functions (call, n)
// returning a reply, or throwing. Returns the list of calls.
function fakeFetch(handlers) {
  const calls = [];
  const count = { state: 0, sync: 0, web: 0 };
  globalThis.fetch = async (url, opts = {}) => {
    const kind = url.includes("/mcp-zotero/sync-state") ? "state" : url.includes("/mcp-zotero/sync") ? "sync" : url.startsWith("https://api.zotero.org/") ? "web" : "other";
    const call = { kind, url, method: opts.method || "GET", headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : undefined, signal: opts.signal };
    calls.push(call);
    if (!handlers[kind]) throw new Error(`unexpected request ${url}`);
    return handlers[kind](call, count[kind]++);
  };
  return calls;
}

test("pendingOf: nothing pending → []; each kind of pending work is named", () => {
  assert.deepEqual(pendingOf(cleanState()), []);
  const s = cleanState(1, {
    syncInProgress: true,
    unsynced: { collection: [], search: [], item: ["A", "B"], setting: 1 },
    deleted: { collection: ["C"], search: [], item: [], setting: 0 },
    filesToUpload: ["D"],
  });
  assert.deepEqual(pendingOf(s), ["a sync is running", "2 items changed locally", "1 setting changed locally", "1 collection deleted locally", "1 file to upload"]);
});

test("in sync: plugin nothing pending + Web 304 → verified; the key goes only to the Web API", async () => {
  const calls = fakeFetch({ state: () => reply(200, cleanState(13328)), web: () => reply(304, "") });
  const r = await createSyncCheck({ apiKey: "secret" }).check(LIB);
  assert.equal(r.verified, true);
  assert.equal(r.libraryVersion, 13328);
  assert.equal(r.synced, false);
  assert.equal(r.reason, undefined);
  assert.deepEqual(calls.map((c) => c.kind), ["state", "web"]);
  assert.equal(calls[0].url, "http://127.0.0.1:23119/mcp-zotero/sync-state?library=groups%2F6606399");
  assert.equal(calls[0].headers["Zotero-API-Key"], undefined);
  assert.equal(calls[1].url, "https://api.zotero.org/groups/6606399/items?limit=1&format=keys");
  assert.equal(calls[1].headers["If-Modified-Since-Version"], "13328");
  assert.equal(calls[1].headers["Zotero-API-Key"], "secret");
});

test("Zotero not running (connection refused) → not verified, no Web request", async () => {
  const calls = fakeFetch({ state: () => { throw new TypeError("fetch failed"); } });
  const r = await createSyncCheck().check(LIB);
  assert.equal(r.verified, false);
  assert.match(r.reason, /^Zotero not reachable \(fetch failed\)/);
  assert.equal(calls.length, 1);
});

test("plugin not installed (404 text from Zotero's server) → not verified", async () => {
  fakeFetch({ state: () => reply(404, "No endpoint found") });
  const r = await createSyncCheck().check(LIB);
  assert.equal(r.verified, false);
  assert.equal(r.reason, "Zotero plugin not installed");
});

test("plugin errors: unknown library (404 JSON), missing Zotero functions (501) → reason from the body", async () => {
  fakeFetch({ state: () => reply(404, { error: "group 1 is not in this Zotero" }) });
  assert.equal((await createSyncCheck().check("groups/1")).reason, "Zotero plugin: group 1 is not in this Zotero");
  fakeFetch({ state: () => reply(501, { error: "Zotero functions missing in this Zotero version", missing: ["Zotero.Sync.Data.Local.getUnsynced"] }) });
  assert.equal((await createSyncCheck().check(LIB)).reason, "Zotero plugin: Zotero functions missing in this Zotero version (Zotero.Sync.Data.Local.getUnsynced)");
  fakeFetch({ state: () => reply(200, "<html>") });
  assert.equal((await createSyncCheck().check(LIB)).reason, "Zotero plugin: answer is not JSON");
});

test("the plugin doesn't answer in time → not verified (timeout)", async () => {
  fakeFetch({
    state: (call) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve(reply(200, cleanState())), 200);
        call.signal.addEventListener("abort", () => { clearTimeout(t); reject(call.signal.reason); });
      }),
  });
  const r = await createSyncCheck({ timeouts: { state: 10, sync: 5000, web: 3800 } }).check(LIB);
  assert.equal(r.verified, false);
  assert.equal(r.reason, "Zotero not reachable (no answer within 10 ms)");
});

test("sync disabled in Zotero → not verified, no sync started", async () => {
  const calls = fakeFetch({ state: () => reply(200, cleanState(1, { syncEnabled: false })) });
  const r = await createSyncCheck().check(LIB);
  assert.equal(r.reason, "sync is not set up in Zotero");
  assert.deepEqual(calls.map((c) => c.kind), ["state"]);
});

test("pending local changes → POST sync (library, 5 s) → nothing pending → 304 → verified", async () => {
  const pending = cleanState(13328, { unsynced: { collection: [], search: [], item: ["N1"], setting: 0 } });
  const calls = fakeFetch({
    state: () => reply(200, pending),
    sync: () => reply(200, { ...cleanState(13330), sync: { done: true, ok: true, ms: 900, errors: [] } }),
    web: () => reply(304, ""),
  });
  const r = await createSyncCheck().check(LIB);
  assert.equal(r.verified, true);
  assert.equal(r.synced, true);
  assert.equal(r.libraryVersion, 13330, "the version after the sync");
  assert.deepEqual(calls.map((c) => c.kind), ["state", "sync", "web"]);
  assert.equal(calls[1].method, "POST");
  assert.deepEqual(calls[1].body, { library: LIB, timeoutSeconds: 5 });
  assert.equal(calls[2].headers["If-Modified-Since-Version"], "13330");
});

test("a sync already running counts as pending: the MCP's sync runs after it", async () => {
  const calls = fakeFetch({
    state: () => reply(200, cleanState(5, { syncInProgress: true })),
    sync: () => reply(200, { ...cleanState(6), sync: { done: true, ok: true, ms: 1700, errors: [] } }),
    web: () => reply(304, ""),
  });
  assert.equal((await createSyncCheck().check(LIB)).verified, true);
  assert.deepEqual(calls.map((c) => c.kind), ["state", "sync", "web"]);
});

test("sync outcomes that fail the check: 202 (still running), 409, errors, still pending after it", async () => {
  const pending = cleanState(1, { filesToUpload: ["F1"] });
  const cases = [
    [reply(202, { ...pending, sync: { done: false } }), "Zotero sync still running after 5 s"],
    [reply(409, { error: "Sync is not set up in this Zotero (Settings → Sync)" }), "sync is not set up in Zotero"],
    [reply(200, { ...cleanState(2), sync: { done: true, ok: false, ms: 300, errors: ["Invalid key"] } }), "Zotero sync failed: Invalid key"],
    [reply(200, { ...pending, sync: { done: true, ok: true, ms: 300, errors: [] } }), "still pending after Zotero's sync: 1 file to upload"],
  ];
  for (const [syncReply, reason] of cases) {
    const calls = fakeFetch({ state: () => reply(200, pending), sync: () => syncReply });
    const r = await createSyncCheck().check(LIB);
    assert.equal(r.verified, false);
    assert.equal(r.reason, reason);
    assert.ok(!calls.some((c) => c.kind === "web"), "no Web request after a failed sync");
  }
});

test("Web API ahead → Zotero syncs once → 304 → verified", async () => {
  const calls = fakeFetch({
    state: () => reply(200, cleanState(100)),
    sync: () => reply(200, { ...cleanState(102), sync: { done: true, ok: true, ms: 1700, errors: [] } }),
    web: (call, n) => (n === 0 ? reply(200, "K1\n", { "Last-Modified-Version": "102" }) : reply(304, "")),
  });
  const r = await createSyncCheck().check(LIB);
  assert.equal(r.verified, true);
  assert.equal(r.synced, true);
  assert.deepEqual(calls.map((c) => c.kind), ["state", "web", "sync", "web"]);
  assert.equal(calls[3].headers["If-Modified-Since-Version"], "102");
});

test("Web API still ahead after the sync → not verified, both versions in the reason; no second sync", async () => {
  const calls = fakeFetch({
    state: () => reply(200, cleanState(100)),
    sync: () => reply(200, { ...cleanState(100), sync: { done: true, ok: true, ms: 900, errors: [] } }),
    web: () => reply(200, "K1\n", { "Last-Modified-Version": "105" }),
  });
  const r = await createSyncCheck().check(LIB);
  assert.equal(r.verified, false);
  assert.equal(r.reason, "Web API is ahead (Zotero synced up to 100, Web API at 105)");
  assert.equal(calls.filter((c) => c.kind === "sync").length, 1);
});

test("Web API ahead after a sync that this check already ran → no second sync", async () => {
  const calls = fakeFetch({
    state: () => reply(200, cleanState(1, { syncInProgress: true })),
    sync: () => reply(200, { ...cleanState(2), sync: { done: true, ok: true, ms: 900, errors: [] } }),
    web: () => reply(200, "K1\n", { "Last-Modified-Version": "3" }),
  });
  const r = await createSyncCheck().check(LIB);
  assert.equal(r.reason, "Web API is ahead (Zotero synced up to 2, Web API at 3)");
  assert.deepEqual(calls.map((c) => c.kind), ["state", "sync", "web"]);
});

test("Web API version check fails (403, network) → not verified", async () => {
  fakeFetch({ state: () => reply(200, cleanState()), web: () => reply(403, "Forbidden") });
  assert.equal((await createSyncCheck().check(LIB)).reason, "Web API version check: HTTP 403");
  fakeFetch({ state: () => reply(200, cleanState()), web: () => { throw new TypeError("fetch failed"); } });
  assert.equal((await createSyncCheck().check(LIB)).reason, "Web API version check: fetch failed");
});

test("cache: a positive result is kept 30 s per library; a negative one is not kept", async () => {
  let clock = 1000;
  const check = createSyncCheck({ now: () => clock });
  let calls = fakeFetch({ state: () => reply(200, cleanState()), web: () => reply(304, "") });
  assert.equal((await check.check(LIB)).cached, false);
  clock += CACHE_MS - 1;
  const again = await check.check(LIB);
  assert.equal(again.verified, true);
  assert.equal(again.cached, true);
  assert.equal(calls.length, 2, "no request within 30 s");
  clock += 1;
  await check.check(LIB);
  assert.equal(calls.length, 4, "checked again after 30 s");

  calls = fakeFetch({ state: () => reply(404, "No endpoint found") });
  await check.check("groups/1");
  await check.check("groups/1");
  assert.equal(calls.length, 2, "a negative result is checked again at once");

  check.clear();
  calls = fakeFetch({ state: () => reply(200, cleanState()), web: () => reply(304, "") });
  await check.check(LIB);
  assert.equal(calls.length, 2, "clear() forgets the cache");
});

test("checks of the same library at the same time share one run", async () => {
  const calls = fakeFetch({ state: async () => { await new Promise((r) => setTimeout(r, 5)); return reply(200, cleanState()); }, web: () => reply(304, "") });
  const check = createSyncCheck();
  const [a, b] = await Promise.all([check.check(LIB), check.check(LIB)]);
  assert.equal(a.verified, true);
  assert.equal(b.verified, true);
  assert.equal(calls.filter((c) => c.kind === "state").length, 1);
});

test("checkAll: verified only if every library is; the reason names the first that isn't", async () => {
  fakeFetch({
    state: (call) => (call.url.includes("groups%2F1") ? reply(404, { error: "group 1 is not in this Zotero" }) : reply(200, cleanState())),
    web: () => reply(304, ""),
  });
  const check = createSyncCheck();
  assert.deepEqual(await check.checkAll([LIB, "users/123"]), { verified: true });
  assert.deepEqual(await check.checkAll([LIB, "groups/1"]), { verified: false, reason: "groups/1: Zotero plugin: group 1 is not in this Zotero" });
});
