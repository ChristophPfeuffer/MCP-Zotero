// Tests for source.js (which API a read goes to) and its use in index.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createSources, readMode, isLocalUrl, KINDS, WEB, LOCAL } from "./source.js";

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

test("readMode: ZOTERO_LOCAL=true (any case) → local, anything else → web", () => {
  assert.equal(readMode({ ZOTERO_LOCAL: "true" }), "local");
  assert.equal(readMode({ ZOTERO_LOCAL: "TRUE" }), "local");
  assert.equal(readMode({ ZOTERO_LOCAL: "false" }), "web");
  assert.equal(readMode({}), "web");
});

test("isLocalUrl: only Zotero desktop's server", () => {
  assert.ok(isLocalUrl("http://127.0.0.1:23119/api/users/0/items"));
  assert.ok(!isLocalUrl("https://api.zotero.org/groups/1/items"));
  assert.ok(!isLocalUrl(undefined));
});

test("createSources: the configured mode outside a call; run() sets the source for everything awaited inside", async () => {
  const s = createSources({ mode: "web", apiKey: "k" });
  assert.equal(s.current(), WEB);
  const inner = await s.run(LOCAL, async () => {
    await new Promise((r) => setTimeout(r, 1));
    return [s.current(), s.forKind("items"), await Promise.resolve().then(() => s.current())];
  });
  assert.deepEqual(inner, [LOCAL, LOCAL, LOCAL]);
  assert.equal(s.current(), WEB, "the context ends with run()");
  assert.equal(createSources({ mode: "local" }).current(), LOCAL);
});

test("createSources: two calls at once keep their own source", async () => {
  const s = createSources({ mode: "web" });
  const tick = () => new Promise((r) => setTimeout(r, 2));
  const [a, b] = await Promise.all([
    s.run(LOCAL, async () => { await tick(); return s.current(); }),
    s.run(WEB, async () => { await tick(); return s.current(); }),
  ]);
  assert.equal(a, LOCAL);
  assert.equal(b, WEB);
});

test("forKind: every known kind answers (for now the current source); an unknown kind is a bug and throws", () => {
  const s = createSources({ mode: "local" });
  for (const k of KINDS) assert.equal(s.forKind(k), LOCAL);
  assert.throws(() => s.forKind("everything"), /unknown data kind/);
});

test("headers: the API key only goes to the Web API, never to the local server", () => {
  const s = createSources({ mode: "web", apiKey: "secret" });
  assert.deepEqual(s.headers(WEB, { Accept: "application/json" }), { Accept: "application/json", "Zotero-API-Key": "secret" });
  assert.deepEqual(s.headers(LOCAL, { Accept: "application/json" }), { Accept: "application/json" });
  assert.deepEqual(createSources({ mode: "web" }).headers(WEB), {}, "no key configured → no header");
});

test("one place: no other program file names a Zotero base URL", () => {
  for (const f of ["index.js", "zotero-write.js", "jobs.js"]) {
    const code = readFileSync(new URL(`./${f}`, import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
    assert.ok(!/https:\/\/api\.zotero\.org|127\.0\.0\.1:23119\/api/.test(code), `${f} names a base URL — use source.js`);
    assert.ok(!/USE_LOCAL|BASE_URL/.test(code), `${f} still has the old constants`);
  }
});

test("trash cache is kept per source: a Web API version never goes to the local API as If-Modified-Since-Version", async () => {
  const prev = { ...process.env };
  Object.assign(process.env, { ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const mod = await import(`./index.js?t=${Date.now()}-${Math.random()}`);
  process.env = prev;
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    seen.push({ url, ims: (opts.headers || {})["If-Modified-Since-Version"], key: (opts.headers || {})["Zotero-API-Key"] });
    const local = url.startsWith("http://127.0.0.1:23119/");
    const body = url.includes("format=keys") ? "T1\n" : "[]";
    return { ok: true, status: 200, headers: { get: (h) => (h === "Last-Modified-Version" ? (local ? "5941" : "13202") : null) }, text: async () => body, json: async () => JSON.parse(body) };
  };
  await mod.trashOf("group", "6606399"); // Web: version 13202 cached
  await mod.sources.run(LOCAL, () => mod.trashOf("group", "6606399"));
  const localCall = seen.find((c) => c.url.startsWith("http://127.0.0.1:23119/"));
  assert.ok(localCall, "the local call went to the local server");
  assert.equal(localCall.ims, undefined, "no If-Modified-Since-Version from the Web API's cache");
  assert.equal(localCall.key, undefined, "no API key to the local server");
  const before = seen.length;
  await mod.trashOf("group", "6606399");
  const again = seen.slice(before).find((c) => c.url.includes("/items/trash?format=keys"));
  assert.equal(again.ims, "13202", "the Web API's own cache still works");
});

test("defineTool runs every tool in the configured source (list_libraries reports it)", async () => {
  const prev = { ...process.env };
  Object.assign(process.env, { ZOTERO_LOCAL: "true" });
  const mod = await import(`./index.js?t=${Date.now()}-${Math.random()}`);
  process.env = prev;
  globalThis.fetch = async (url) => {
    assert.ok(url.startsWith("http://127.0.0.1:23119/api/"), `local mode asked ${url}`);
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => "[]", json: async () => [] };
  };
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mod.server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  try {
    const r = await client.callTool({ name: "list_libraries", arguments: {} });
    assert.equal(JSON.parse(r.content[0].text).mode, "local");
  } finally {
    await client.close();
  }
});

test("tags come in the Web API's order (code point) from both APIs", async () => {
  const prev = { ...process.env };
  Object.assign(process.env, { ZOTERO_LOCAL: "true" });
  const mod = await import(`./index.js?t=${Date.now()}-${Math.random()}`);
  process.env = prev;
  const local = [{ tag: "Adaptation models", type: 1 }, { tag: "Runtime", type: 1 }, { tag: "Digital transformation", type: 1 }, { tag: "Digital Twin Platform", type: 1 }, { tag: "Digital Twin", type: 1 }];
  globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ key: "BETJETMN", data: { itemType: "conferencePaper", tags: local } }) });
  const it = await mod.singleFetch("groups", "6606399", "/items/BETJETMN?format=json");
  assert.deepEqual(it.data.tags.map((t) => t.tag), ["Adaptation models", "Digital Twin", "Digital Twin Platform", "Digital transformation", "Runtime"]);
});
