// Tests for zotero-write.js against a mocked Zotero Web API (in-memory
// library with item versions). Run with: node --test

import test from "node:test";
import assert from "node:assert/strict";
import * as W from "./zotero-write.js";

const LIB = { type: "group", id: "6606399" };

// A minimal Web API: items with versions, /keys/current, multi-object POST
// (PATCH semantics), PATCH, DELETE, children. `hooks.before(req)` may return a
// response to inject (429, Backoff, a concurrent change …).
function mockZotero({ items = [], access = { groups: { 6606399: { library: true, write: true } } }, conflict = "object" } = {}) {
  let libVersion = 100;
  const store = new Map(items.map((i) => [i.key, { key: i.key, version: i.version || 1, data: { key: i.key, ...i.data } }]));
  const log = [];
  const hooks = { before: null };
  let nextKey = 0;
  const json = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])),
    json: async () => body,
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
  });
  const wrapHeaders = (res) => ({ ...res, headers: { get: (n) => (res.headers.has(n.toLowerCase()) ? res.headers.get(n.toLowerCase()) : null) } });
  const bump = (it) => {
    libVersion++;
    it.version = libVersion;
    it.data.version = libVersion;
  };
  async function fetch(url, opts = {}) {
    const u = new URL(url);
    const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    const req = { method, path: u.pathname, query: Object.fromEntries(u.searchParams), body, headers: opts.headers || {} };
    log.push(req);
    if (hooks.before) {
      const injected = hooks.before(req, { store, bump });
      if (injected) return wrapHeaders(json(injected.status, injected.body, injected.headers));
    }
    const p = u.pathname;
    if (p === "/keys/current") return wrapHeaders(json(200, { userID: 1, access }));
    if (method === "GET" && p === "/groups/6606399/items") {
      const keys = (req.query.itemKey || "").split(",").filter(Boolean);
      assert.ok(keys.length <= 50, "itemKey takes at most 50 keys");
      return wrapHeaders(json(200, keys.filter((k) => store.has(k)).map((k) => structuredClone(store.get(k)))));
    }
    const child = p.match(/^\/groups\/6606399\/items\/(\w+)\/children$/);
    if (method === "GET" && child) {
      return wrapHeaders(json(200, [...store.values()].filter((i) => i.data.parentItem === child[1] && (!req.query.itemType || i.data.itemType === req.query.itemType)).map((i) => structuredClone(i))));
    }
    if (method === "POST" && p === "/groups/6606399/items") {
      if (body.length > 50) return wrapHeaders(json(413, "Too many items submitted"));
      const res = { successful: {}, unchanged: {}, failed: {} };
      if (conflict === "request" && body.some((o) => o.key && store.has(o.key) && store.get(o.key).version !== o.version)) return wrapHeaders(json(412, undefined));
      body.forEach((o, i) => {
        if (o.key && store.has(o.key)) {
          const it = store.get(o.key);
          if (it.version !== o.version) {
            res.failed[i] = { key: o.key, code: 412, message: "Item has been modified since specified version" };
            return;
          }
          const { key, version, ...props } = o;
          Object.assign(it.data, props); // POST follows PATCH semantics
          bump(it);
          res.successful[i] = structuredClone(it);
        } else {
          const key = `NEW${String(nextKey++).padStart(5, "0")}`;
          const it = { key, version: 0, data: { key, ...o } };
          store.set(key, it);
          bump(it);
          res.successful[i] = structuredClone(it);
        }
      });
      return wrapHeaders(json(200, res));
    }
    const one = p.match(/^\/groups\/6606399\/items\/(\w+)$/);
    if (one && (method === "PATCH" || method === "DELETE")) {
      const it = store.get(one[1]);
      if (!it) return wrapHeaders(json(404, undefined));
      if (String(it.version) !== req.headers["If-Unmodified-Since-Version"]) return wrapHeaders(json(412, undefined));
      if (method === "DELETE") store.delete(one[1]);
      else {
        Object.assign(it.data, body);
        bump(it);
      }
      return wrapHeaders(json(204, undefined));
    }
    throw new Error(`mock: unhandled ${method} ${p}`);
  }
  return { fetch, store, log, hooks };
}

const writer = (api, opts = {}) => W.createWriter({ apiKey: "test-key", enabled: true, fetch: api.fetch, sleep: async () => {}, ...opts });
const attachment = (key, tags = [], extra = {}) => ({ key, version: 5, data: { itemType: "attachment", parentItem: "PARENT01", title: "PDF", tags, ...extra } });

test("textTags: known values in a fixed order; standalone values can't be combined", () => {
  assert.deepEqual(W.textTags(["ocr", "plausible", "ocr"]), ["text:plausible", "text:ocr"]);
  assert.deepEqual(W.textTags(["image-only", "garbled", "repaired"]), ["text:repaired", "text:image-only", "text:garbled"]);
  assert.deepEqual(W.textTags(["no-file"]), ["text:no-file"]);
  assert.throws(() => W.textTags(["error", "ocr"]), /can't be combined/);
  assert.throws(() => W.textTags(["assessing"]), /Unknown 'text:' value 'assessing'/, "retired: no longer written");
  assert.throws(() => W.textTags(["suspect"]), /Unknown 'text:' value 'suspect'/);
  assert.throws(() => W.textTags([]), /No 'text:' value/);
});

test("mergeTextTags: replaces the MCP's own 'text:' tags as a set, keeps every other tag (other 'text:' ones too) with type and order", () => {
  const existing = [{ tag: "DarTwin" }, { tag: "text:assessing" }, { tag: "auto", type: 1 }, { tag: "text:ocr" }, { tag: "context: text" }, { tag: "text: added by human" }, { tag: "human:check" }];
  assert.deepEqual(W.mergeTextTags(existing, ["text:plausible", "text:repaired"]), [
    { tag: "DarTwin" },
    { tag: "auto", type: 1 },
    { tag: "context: text" },
    { tag: "text: added by human" },
    { tag: "human:check" },
    { tag: "text:plausible" },
    { tag: "text:repaired" },
  ]);
  assert.deepEqual(W.mergeTextTags(undefined, ["text:error"]), [{ tag: "text:error" }]);
});

test("writes are off unless enabled, and need an API key", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA")] });
  await assert.rejects(W.createWriter({ apiKey: "k", enabled: false, fetch: api.fetch }).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["ocr"] }]), /ZOTERO_WRITE=true/);
  await assert.rejects(W.createWriter({ apiKey: "", enabled: true, fetch: api.fetch }).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["ocr"] }]), /ZOTERO_API_KEY/);
  assert.equal(api.log.length, 0, "nothing was sent");
});

test("checkWriteAccess: reads /keys/current once; a read-only key fails with a clear message before any write", async () => {
  const ok = mockZotero({ items: [attachment("AAAAAAAA")] });
  const w = writer(ok);
  await w.checkWriteAccess(LIB);
  await w.setTextTags(LIB, [{ key: "AAAAAAAA", values: ["plausible"] }]);
  assert.equal(ok.log.filter((r) => r.path === "/keys/current").length, 1, "checked once per library");
  const ro = mockZotero({ items: [attachment("AAAAAAAA")], access: { groups: { 6606399: { library: true, write: false }, all: { library: true, write: true } } } });
  await assert.rejects(writer(ro).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["ocr"] }]), /no write access to groups\/6606399/);
  assert.ok(!ro.log.some((r) => r.method !== "GET"), "no write was attempted");
  // only 'all' given: its write flag counts
  const all = mockZotero({ access: { groups: { all: { library: true, write: false } } } });
  await assert.rejects(writer(all).checkWriteAccess(LIB), /no write access/);
});

test("setTextTags: other tags and fields stay untouched; one POST per 50 items; no write when nothing changes", async () => {
  const items = Array.from({ length: 120 }, (_, i) => attachment(`K${String(i).padStart(7, "0")}`, [{ tag: "keep me" }, { tag: "text:assessing" }], { url: `u${i}` }));
  const api = mockZotero({ items });
  const r = await writer(api).setTextTags(LIB, items.map((it) => ({ key: it.key, values: ["plausible", "ocr"] })));
  assert.equal(r.written.length, 120);
  assert.deepEqual(r.failed, []);
  const posts = api.log.filter((x) => x.method === "POST");
  assert.deepEqual(posts.map((x) => x.body.length), [50, 50, 20]);
  assert.ok(posts.every((x) => x.body.every((o) => Object.keys(o).sort().join() === "key,tags,version")), "only key, version and tags are sent");
  for (const it of api.store.values()) {
    assert.deepEqual(it.data.tags, [{ tag: "keep me" }, { tag: "text:plausible" }, { tag: "text:ocr" }]);
    assert.match(it.data.url, /^u\d+$/, "other fields untouched");
  }
  const again = await writer(api).setTextTags(LIB, [{ key: "K0000000", values: ["ocr", "plausible"] }]);
  assert.deepEqual(again, { written: [], unchanged: ["K0000000"], failed: [] });
});

test("setTextTags: an item changed in between (412 per object or for the request) is read and written again, keeping the new tag", async () => {
  for (const conflict of ["object", "request"]) {
    const api = mockZotero({ items: [attachment("AAAAAAAA", [{ tag: "old" }]), attachment("BBBBBBBB")], conflict });
    let changed = false;
    api.hooks.before = (req, { store, bump }) => {
      if (req.method === "POST" && !changed) {
        changed = true; // someone adds a tag in Zotero between our read and our write
        const it = store.get("AAAAAAAA");
        it.data.tags = [...it.data.tags, { tag: "added meanwhile" }];
        bump(it);
      }
      return null;
    };
    const r = await writer(api).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["repaired"] }, { key: "BBBBBBBB", values: ["plausible"] }]);
    assert.deepEqual(r.failed, [], conflict);
    assert.deepEqual(api.store.get("AAAAAAAA").data.tags, [{ tag: "old" }, { tag: "added meanwhile" }, { tag: "text:repaired" }], conflict);
    assert.deepEqual(api.store.get("BBBBBBBB").data.tags, [{ tag: "text:plausible" }], conflict);
  }
});

test("setTextTags with no values removes only the MCP's 'text:' tags", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA", [{ tag: "human:check" }, { tag: "text: added by human" }, { tag: "text:repaired" }])] });
  const r = await writer(api).setTextTags(LIB, [{ key: "AAAAAAAA", values: [] }]);
  assert.deepEqual(r.written, ["AAAAAAAA"]);
  assert.deepEqual(api.store.get("AAAAAAAA").data.tags, [{ tag: "human:check" }, { tag: "text: added by human" }]);
});

test("setTextTags: a missing item is reported, the others are written", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA")] });
  const r = await writer(api).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["ocr"] }, { key: "ZZZZZZZZ", values: ["ocr"] }]);
  assert.deepEqual(r.written, ["AAAAAAAA"]);
  assert.deepEqual(r.failed, [{ key: "ZZZZZZZZ", code: 404, message: "item not found" }]);
});

test("429 with Retry-After and a Backoff header are waited out; 503 gives up after the attempts", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA")] });
  const slept = [];
  let first = true;
  api.hooks.before = (req) => {
    if (req.method === "POST" && first) {
      first = false;
      return { status: 429, headers: { "Retry-After": "7" } };
    }
    if (req.method === "GET" && req.path.endsWith("/items")) return null;
    return null;
  };
  const w = writer(api, { sleep: async (ms) => slept.push(ms) });
  const r = await w.setTextTags(LIB, [{ key: "AAAAAAAA", values: ["ocr"] }]);
  assert.deepEqual(r.written, ["AAAAAAAA"]);
  assert.ok(slept.includes(7000), JSON.stringify(slept));
  // Backoff on a successful response delays the next request
  const b = mockZotero({ items: [attachment("AAAAAAAA"), attachment("BBBBBBBB")] });
  b.hooks.before = (req) => (req.path === "/keys/current" ? { status: 200, body: { access: { groups: { 6606399: { write: true } } } }, headers: { Backoff: "30" } } : null);
  const waits = [];
  await writer(b, { sleep: async (ms) => waits.push(ms) }).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["ocr"] }]);
  assert.ok(waits.length && waits[0] > 25000, JSON.stringify(waits));
  // 503 every time: fails with a clear message instead of looping
  const down = mockZotero({ items: [attachment("AAAAAAAA")] });
  down.hooks.before = (req) => (req.method === "POST" ? { status: 503 } : null);
  await assert.rejects(writer(down).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["ocr"] }]), /HTTP 503 after 4 attempts/);
});

test("a 403 on write names the missing write permission", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA")] });
  api.hooks.before = (req) => (req.method === "POST" ? { status: 403, body: "Write access denied" } : null);
  await assert.rejects(writer(api).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["ocr"] }]), /HTTP 403 — the API key has no write access/);
});

test("notes: created under the parent with the marker, replaced instead of duplicated, unchanged when equal, removed again", async () => {
  const foreign = { key: "NOTE0001", version: 3, data: { itemType: "note", parentItem: "PARENT01", note: "<p>My own reading notes</p>" } };
  const api = mockZotero({ items: [attachment("AAAAAAAA"), foreign] });
  const w = writer(api);
  const marker = { attachmentKey: "AAAAAAAA", md5: "0123456789abcdef0123456789abcdef", analysis: "a1b2c3d4" };
  const c1 = await w.upsertNote(LIB, "PARENT01", marker, { title: "Text layer check", lines: ["Pages 1–10 plausible, 11–12 OCR."] });
  assert.equal(c1.action, "created");
  const created = api.store.get(c1.key);
  assert.equal(created.data.parentItem, "PARENT01");
  const parsed = W.parseMarker(created.data.note);
  assert.deepEqual({ ...parsed, lines: undefined, checked: undefined, commit: undefined }, { ...marker, lines: undefined, checked: undefined, commit: undefined });
  assert.match(parsed.checked, /^\d{4}-\d{2}-\d{2}$/, "the date of the check is in the marker");
  assert.equal(parsed.lines.length, 2, "one hash per line the MCP wrote: title and body");
  assert.ok(api.log.find((r) => r.method === "POST" && r.body[0].itemType === "note").headers["Zotero-Write-Token"], "creation is idempotent via a write token");
  const c2 = await w.upsertNote(LIB, "PARENT01", { ...marker, analysis: "e5f6a7b8" }, { title: "Text layer check", lines: ["Pages 1–12 plausible."] });
  assert.deepEqual(c2, { action: "replaced", key: c1.key });
  assert.equal([...api.store.values()].filter((i) => i.data.itemType === "note").length, 2, "one MCP note plus the user's own");
  assert.match(api.store.get(c1.key).data.note, /Pages 1–12 plausible/);
  const c3 = await w.upsertNote(LIB, "PARENT01", { ...marker, analysis: "e5f6a7b8" }, { title: "Text layer check", lines: ["Pages 1–12 plausible."] });
  assert.equal(c3.action, "unchanged");
  assert.deepEqual(await w.removeNote(LIB, "PARENT01", "AAAAAAAA"), { action: "deleted", key: c1.key });
  assert.deepEqual(await w.removeNote(LIB, "PARENT01", "AAAAAAAA"), { action: "none" });
  assert.equal(api.store.get("NOTE0001").data.note, "<p>My own reading notes</p>", "a note without the marker is never touched");
  assert.ok(!api.log.some((r) => r.path.endsWith("/NOTE0001")), "no request ever addressed the user's note");
});

test("notes: the note of another attachment under the same parent is left alone; no parent → no note", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA"), attachment("BBBBBBBB")] });
  const w = writer(api);
  const mk = (k) => ({ attachmentKey: k, md5: null, analysis: "a1b2c3d4" });
  const a = await w.upsertNote(LIB, "PARENT01", mk("AAAAAAAA"), { title: "A", lines: [] });
  const b = await w.upsertNote(LIB, "PARENT01", mk("BBBBBBBB"), { title: "B", lines: [] });
  assert.notEqual(a.key, b.key);
  await w.removeNote(LIB, "PARENT01", "AAAAAAAA");
  assert.ok(api.store.has(b.key));
  await assert.rejects(w.upsertNote(LIB, null, mk("CCCCCCCC"), { title: "C", lines: [] }), /has no parent item/);
});

test("notes: HTML is escaped; the marker survives in a plain paragraph", () => {
  const html = W.noteHtml({ attachmentKey: "AAAAAAAA", md5: null, analysis: "a1b2c3d4" }, { title: "<b>x</b>", lines: ["a < b & c"] });
  assert.match(html, /<h2>&lt;b&gt;x&lt;\/b&gt;<\/h2>/);
  assert.match(html, /<p>a &lt; b &amp; c<\/p>/);
  assert.match(html, /<p>zotero-mcp:text-assessment attachment=AAAAAAAA md5=- analysis=a1b2c3d4 lines=[0-9a-f]{8},[0-9a-f]{8}<\/p>$/);
  assert.equal(W.parseMarker("<p>some other note</p>"), null);
});

// The note as Zotero's editor stores it after a person edited it (seen on
// 2026-11-29: wrapped in a div, an empty paragraph and a line added).
const zoteroEdited = (html, extra) => `<div data-schema-version="9">${html}\n<p></p>\n${extra}\n</div>`;

test("noteEdits: Zotero's wrapping alone is no edit; added and changed lines are listed with number and text", () => {
  const marker = { attachmentKey: "AAAAAAAA", md5: null, analysis: "a1b2c3d4" };
  const html = W.noteHtml(marker, { title: "Text layer check: repaired", lines: ["Pages 1–7: repaired.", "11 characters could not be repaired & stay U+FFFD."] });
  assert.deepEqual(W.noteEdits(`<div data-schema-version="9">${html}\n<p></p>\n</div>`), { known: true, edited: false, added: [], removed: 0, markerChanged: null });
  const added = W.noteEdits(zoteroEdited(html, "<p>This is a test, added by human</p>"));
  assert.deepEqual(added, { known: true, edited: true, added: [{ line: 5, text: "This is a test, added by human" }], removed: 0, markerChanged: null });
  const changed = W.noteEdits(html.replace("Pages 1–7: repaired.", "Pages 1–7: repaired, <b>checked</b> by hand."));
  assert.deepEqual(changed, { known: true, edited: true, added: [{ line: 2, text: "Pages 1–7: repaired, checked by hand." }], removed: 1, markerChanged: null });
  const deleted = W.noteEdits(html.replace("<p>Pages 1–7: repaired.</p>", ""));
  assert.deepEqual([deleted.edited, deleted.added, deleted.removed], [true, [], 1]);
  // a note from before the line hashes: can't be told → treated as edited
  assert.deepEqual(W.noteEdits("<p>zotero-mcp:text-assessment attachment=AAAAAAAA md5=- analysis=a1b2c3d4</p>"), { known: false, edited: true, added: [], removed: 0, markerChanged: null });
  assert.equal(W.noteEdits("<p>not ours</p>"), null);
});

test("same result: an edited note is compared line by line; the MCP's lines are restored, the person's kept as comments", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA")] });
  const content = {
    title: "Text layer check: repaired",
    lines: ["Pages 1–7: repaired.", '11 characters could not be repaired. An "=" may appear as a space.', "Whole-text check: plausible.", "What to do: check quotes."],
  };
  const marker = { attachmentKey: "AAAAAAAA", md5: "0123456789abcdef0123456789abcdef", analysis: "a1b2c3d4" };
  const { key } = await writer(api, { today: () => "2026-11-29" }).upsertNote(LIB, "PARENT01", marker, content);
  assert.equal(W.parseMarker(api.store.get(key).data.note).checked, "2026-11-29");
  // a later run on the same file, another day: nothing to write (the date is not part of the content)
  const later = writer(api, { today: () => "2026-12-03" });
  assert.equal((await later.upsertNote(LIB, "PARENT01", marker, content)).action, "unchanged");
  // Uwe's edit: one line changed, one deleted, one added
  const note = api.store.get(key);
  note.data.note = `<div data-schema-version="9">${note.data.note
    .replace(' An "=" may appear as a space.', "")
    .replace("<p>Whole-text check: plausible.</p>\n", "")
    .replace("<p>What to do", "<p>Thats put in by human.</p>\n<p>What to do")}\n<p></p>\n</div>`;
  const r = await later.upsertNote(LIB, "PARENT01", marker, content);
  assert.equal(r.action, "kept-edited");
  assert.deepEqual(r.diff, [
    { type: "changed", line: 3, from: '11 characters could not be repaired. An "=" may appear as a space.', text: "11 characters could not be repaired." },
    { type: "deleted", line: 4, text: "Whole-text check: plausible." },
    { type: "added", line: 4, text: "Thats put in by human." },
  ]);
  assert.equal(r.restored, true);
  assert.deepEqual(W.noteLines(api.store.get(key).data.note).slice(0, 7), [
    "Text layer check: repaired [modified]",
    "Pages 1–7: repaired.",
    '11 characters could not be repaired. An "=" may appear as a space.',
    "11 characters could not be repaired.",
    "Whole-text check: plausible.",
    "Thats put in by human.",
    "What to do: check quotes.",
  ], "original back in place, the changed version kept right below it, the addition where it was");
  const seen = await later.inspectNote(LIB, "PARENT01", "AAAAAAAA", { marker, content });
  assert.deepEqual(seen.diff, [
    { type: "added", line: 4, text: "11 characters could not be repaired." },
    { type: "added", line: 6, text: "Thats put in by human." },
  ], "after restoring only the person's additions differ");
  const before = api.log.length;
  assert.equal((await later.upsertNote(LIB, "PARENT01", marker, content)).restored, undefined);
  assert.ok(!api.log.slice(before).some((x) => x.method !== "GET"), "restored once: the next run writes nothing");
});

test("other result: an edited note gets ' [modified]', is released, and a new note created", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA")] });
  const w = writer(api, { today: () => "2026-11-29" });
  const v6 = { attachmentKey: "AAAAAAAA", md5: "0123456789abcdef0123456789abcdef", analysis: "a1b2c3d4" };
  const { key: oldKey } = await w.upsertNote(LIB, "PARENT01", v6, { title: "Text layer check: repaired", lines: ["Pages 1–7: repaired."] });
  const old = api.store.get(oldKey);
  old.data.note = zoteroEdited(old.data.note, "<p>My remark</p>");
  const r = await w.upsertNote(LIB, "PARENT01", { ...v6, analysis: "e5f6a7b8" }, { title: "Text layer check: plausible", lines: ["Pages 1–7: plausible."] });
  assert.equal(r.action, "released-edited");
  assert.equal(r.released, oldKey);
  assert.deepEqual(r.edits.added, [{ line: 4, text: "My remark" }]);
  assert.notEqual(r.key, oldKey);
  const renamed = api.store.get(oldKey).data.note;
  assert.match(renamed, /<h2>Text layer check: repaired \[modified\]<\/h2>/);
  assert.match(renamed, /My remark/);
  assert.equal(W.parseMarker(renamed), null, "no longer the MCP's note");
  assert.match(renamed, /zotero-mcp:text-assessment-edited attachment=AAAAAAAA/, "but still says where it came from");
  assert.equal(W.parseMarker(api.store.get(r.key).data.note).analysis, "e5f6a7b8");
  // the released note is never touched again
  const before = api.log.length;
  assert.equal((await w.upsertNote(LIB, "PARENT01", { ...v6, analysis: "e5f6a7b8" }, { title: "Text layer check: plausible", lines: ["Pages 1–7: plausible."] })).action, "unchanged");
  assert.ok(!api.log.slice(before).some((x) => x.path.endsWith(`/${oldKey}`)));
});

test("removeNote: an edited note is released instead of deleted; force deletes it", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA")] });
  const w = writer(api);
  const marker = { attachmentKey: "AAAAAAAA", md5: null, analysis: "a1b2c3d4" };
  const { key } = await w.upsertNote(LIB, "PARENT01", marker, { title: "Text layer check", lines: ["Pages 1–12 OCR."] });
  api.store.get(key).data.note = zoteroEdited(api.store.get(key).data.note, "<p>My remark</p>");
  const r = await w.removeNote(LIB, "PARENT01", "AAAAAAAA");
  assert.equal(r.action, "released-edited");
  assert.ok(api.store.has(key));
  assert.match(api.store.get(key).data.note, /<h2>Text layer check \[modified\]<\/h2>/);
  assert.equal((await w.removeNote(LIB, "PARENT01", "AAAAAAAA")).action, "none", "released: not the MCP's any more");
  const { key: k2 } = await w.upsertNote(LIB, "PARENT01", marker, { title: "Text layer check", lines: ["Pages 1–12 OCR."] });
  api.store.get(k2).data.note += "<p>x</p>";
  assert.equal((await w.removeNote(LIB, "PARENT01", "AAAAAAAA", { force: true })).action, "deleted");
});

test("noteDiff: unchanged notes give no difference, Zotero's wrapping and empty paragraphs are ignored", () => {
  const html = W.noteHtml({ attachmentKey: "AAAAAAAA", md5: null, analysis: "a1b2c3d4", checked: "2026-11-29" }, { title: "T", lines: ["a", "b"] });
  assert.deepEqual(W.noteDiff(html, `<div data-schema-version="9">${html}\n<p></p>\n</div>`), []);
  assert.deepEqual(W.noteDiff(html, html.replace("<p>a</p>", "<p>a</p>\n<p>new</p>")), [{ type: "added", line: 3, text: "new" }]);
});

test("noteEdits on the note Uwe edited on 2026-11-29: two added lines, the marker line changed, nothing removed", () => {
  const title = "Text layer check: repaired";
  const lines = [
    "Attachment HA42BSMT (PDF, 7 pages), checked by zotero-mcp (test write, 2026-11-29).",
    "Pages 1–7: repaired. Four fonts carry no Unicode mapping (TimesNewRomanPS-BoldMT, -BoldItalicMT, -ItalicMT, TimesNewRomanPSMT); their glyph ids were decoded.",
    '11 characters could not be repaired and appear as U+FFFD (page 6: 2, page 7: 9). An "=" may appear as a space.',
    "Whole-text check: plausible (28.6% common function words).",
    "What to do: check quotes against the page image. Lasting fix: a ToUnicode mapping for these fonts.",
  ];
  const html = W.noteHtml({ attachmentKey: "HA42BSMT", md5: "24521b632158a5a77ab0744aae700ca0", analysis: "a1b2c3d4" }, { title, lines });
  const parts = html.split("\n");
  parts.splice(4, 0, "<p>Thats put in by human.</p>");
  const markerIdx = parts.findIndex((p) => p.includes("zotero-mcp:text-assessment"));
  parts[markerIdx] = parts[markerIdx].replace("</p>", ", new modification</p>");
  const edited = `<div data-schema-version="9">${parts.join("\n")}\n<p>and here also by human</p>\n</div>`;
  const e = W.noteEdits(edited);
  assert.deepEqual(e.added, [{ line: 5, text: "Thats put in by human." }, { line: 9, text: "and here also by human" }]);
  assert.equal(e.removed, 0, "no MCP line is missing");
  assert.equal(e.markerChanged.line, 8);
  assert.match(e.markerChanged.text, /, new modification$/);
  assert.equal(e.edited, true);
  assert.equal(W.parseMarker(edited).lines.length, 6, "the appended text doesn't spoil the hashes");
});

test("another commit with the same result: the edited note is still compared (self-check by line hashes), not released", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA")] });
  const marker = { attachmentKey: "AAAAAAAA", md5: "0123456789abcdef0123456789abcdef", analysis: "a1b2c3d4" };
  const content = { title: "Text layer check: repaired", lines: ["Pages 1–7: repaired."] };
  const { key } = await writer(api, { commit: "3de21eb" }).upsertNote(LIB, "PARENT01", marker, content);
  assert.equal(W.parseMarker(api.store.get(key).data.note).commit, "3de21eb");
  api.store.get(key).data.note = zoteroEdited(api.store.get(key).data.note, "<p>My remark</p>");
  const r = await writer(api, { commit: "a7c91f0" }).upsertNote(LIB, "PARENT01", marker, content);
  assert.equal(r.action, "kept-edited", "a comment changed, the result didn't: still comparable");
  assert.deepEqual(r.diff, [{ type: "added", line: 4, text: "My remark" }]);
  const changed = await writer(api, { commit: "a7c91f0" }).upsertNote(LIB, "PARENT01", marker, { title: "Text layer check: repaired", lines: ["Pages 1–7: repaired, 2 characters lost."] });
  assert.equal(changed.action, "released-edited", "the result for this file changed: not rebuildable");
  assert.equal(W.parseMarker(api.store.get(changed.key).data.note).commit, "a7c91f0");
});

test("MCP-build tag: written with the 'text:' tags, replaced on the next assessment, other tags untouched", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA", [{ tag: "MCP-build:3de21eb" }, { tag: "text:ocr" }, { tag: "MCP build notes" }])] });
  await writer(api, { commit: "a7c91f0" }).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["plausible"] }]);
  assert.deepEqual(api.store.get("AAAAAAAA").data.tags, [{ tag: "MCP build notes" }, { tag: "text:plausible" }, { tag: "MCP-build:a7c91f0" }]);
  await writer(api).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["error"] }]);
  assert.deepEqual(api.store.get("AAAAAAAA").data.tags, [{ tag: "MCP build notes" }, { tag: "text:error" }], "without a build no MCP-build tag");
  await assert.rejects(writer(api).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["ocr"], build: "main" }]), /Invalid build 'main'/);
});

test("codeHash: one value over the program files and package-lock.json; line endings don't matter; a change does", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "codehash-"));
  try {
    writeFileSync(join(dir, "document.js"), "const a = 1;\nconst b = 2;\n");
    writeFileSync(join(dir, "package-lock.json"), '{ "pdfjs-dist": "6.3.289" }\n');
    const h = W.codeHash(dir);
    assert.match(h, /^[0-9a-f]{8}$/);
    writeFileSync(join(dir, "document.js"), "const a = 1;\r\nconst b = 2;\r\n");
    assert.equal(W.codeHash(dir), h, "CRLF (Windows) and LF (macOS) give the same hash");
    writeFileSync(join(dir, "package-lock.json"), '{ "pdfjs-dist": "6.4.0" }\n');
    assert.notEqual(W.codeHash(dir), h, "a dependency update changes the build");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(W.CODE_FILES.includes("package-lock.json"));
  assert.match(W.codeHash(), /^[0-9a-f]{8}$/, "the repository's own build");
});

test("setTextTags: the same tags in another order (Zotero returns them sorted) are unchanged — nothing is written", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA", [{ tag: "MCP-build:cef9493" }, { tag: "keep me" }, { tag: "text:repaired" }])] });
  const r = await writer(api, { commit: "cef9493" }).setTextTags(LIB, [{ key: "AAAAAAAA", values: ["repaired"] }]);
  assert.deepEqual(r, { written: [], unchanged: ["AAAAAAAA"], failed: [] });
  assert.ok(!api.log.some((x) => x.method === "POST"), "no write");
});

test("same result: deleted MCP lines come back, added lines (with formatting) stay, a changed marker gets its original back", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA")] });
  const w = writer(api, { today: () => "2026-11-29" });
  const marker = { attachmentKey: "AAAAAAAA", md5: "0123456789abcdef0123456789abcdef", analysis: "a1b2c3d4" };
  const content = { title: "Text layer check: repaired", lines: ["Pages 1–7: repaired.", "What to do: check quotes."] };
  const { key } = await w.upsertNote(LIB, "PARENT01", marker, content);
  api.store.get(key).data.note = zoteroEdited(
    api.store.get(key).data.note.replace("<p>What to do: check quotes.</p>\n", "").replace(/(lines=[0-9a-f,]+)<\/p>/, "$1, new modification</p>"),
    "<p><strong>That</strong> is another</p>"
  );
  const r = await w.upsertNote(LIB, "PARENT01", marker, content);
  assert.equal(r.action, "kept-edited");
  assert.equal(r.restored, true);
  const note = api.store.get(key).data.note;
  assert.deepEqual(W.noteLines(note).map((l) => l.replace(/ lines=.*/, " lines=…")), [
    "Text layer check: repaired [modified]",
    "Pages 1–7: repaired.",
    "What to do: check quotes.",
    "zotero-mcp:text-assessment attachment=AAAAAAAA md5=0123456789abcdef0123456789abcdef analysis=a1b2c3d4 checked=2026-11-29 lines=…",
    ", new modification",
    "That is another",
  ]);
  assert.ok(W.parseMarker(note).lines.length === 3 && !/new modification<\/p>$/.test(note.split("zotero-mcp")[1].split("\n")[0]), "the marker is exact again");
  assert.match(note, /<p><strong>That<\/strong> is another<\/p>/, "the person's formatting stays");
  const before = api.log.length;
  const again = await w.upsertNote(LIB, "PARENT01", marker, content);
  assert.deepEqual([again.action, again.restored], ["kept-edited", undefined]);
  assert.ok(!api.log.slice(before).some((x) => x.method !== "GET"), "nothing written the second time");
  assert.equal((note.match(/\[modified\]/g) || []).length, 1);
});

test("modifiedHtml: once, at the end of the first heading; a note without heading gets a first paragraph", () => {
  assert.equal(W.modifiedHtml("<h2>T</h2><p>a</p>"), "<h2>T [modified]</h2><p>a</p>");
  assert.equal(W.modifiedHtml("<h2>T [modified]</h2><p>a</p>"), "<h2>T [modified]</h2><p>a</p>");
  assert.equal(W.modifiedHtml('<div data-schema-version="9"><p>a</p></div>'), '<div data-schema-version="9"><p>[modified]</p><p>a</p></div>');
});

test("restoring an edited note under a new build: the marker names the new commit (matches the tags), restored once", async () => {
  const api = mockZotero({ items: [attachment("AAAAAAAA")] });
  const marker = { attachmentKey: "AAAAAAAA", md5: "0123456789abcdef0123456789abcdef", analysis: "a1b2c3d4" };
  const content = { title: "Text layer check: repaired", lines: ["Pages 1–7: repaired.", "What to do: check quotes."] };
  const { key } = await writer(api, { commit: "6ece29d", today: () => "2026-11-29" }).upsertNote(LIB, "PARENT01", marker, content);
  api.store.get(key).data.note = zoteroEdited(api.store.get(key).data.note.replace("<p>What to do: check quotes.</p>\n", ""), "<p>My remark</p>");
  const w2 = writer(api, { commit: "79c2a42", today: () => "2026-11-30" });
  const r = await w2.upsertNote(LIB, "PARENT01", marker, content);
  assert.deepEqual([r.action, r.restored], ["kept-edited", true]);
  const note = api.store.get(key).data.note;
  assert.equal(W.parseMarker(note).commit, "79c2a42");
  assert.equal((note.match(/zotero-mcp:text-assessment/g) || []).length, 1, "one marker, no copy of the old one");
  assert.match(note, /What to do: check quotes\./);
  assert.match(note, /My remark/);
  const before = api.log.length;
  assert.equal((await w2.upsertNote(LIB, "PARENT01", marker, content)).restored, undefined);
  assert.ok(!api.log.slice(before).some((x) => x.method !== "GET"));
});
