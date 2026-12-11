// Tests for the original-file path of item_fulltext: download (no API key to
// the file storage!), fallbacks to Zotero's index with reasons, ZIP snapshots,
// drawing/image areas, and the two tools end to end. Run with: node --test
// pdf.js / parse5 / canvas aren't needed: the PDF/HTML readers are exercised
// separately; here a missing library must lead to a clean fallback.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import * as E from "./pdf-engine.js";

const realFetch = globalThis.fetch;

// The MCP asks for the trash (/items/trash?format=keys) before it filters a
// listing. Every fake fetch of these tests answers that request with the
// keys in fakeTrash (empty unless a test sets it), so the fakes need not
// know about it.
let fakeTrash = [];
// Web mode also asks the trash for attachments and notes trashed on their
// own (to correct meta.numChildren): answered with fakeTrashChildren.
let fakeTrashChildren = [];
// Local mode asks the local API for the groups (/users/0/groups) when it
// lists the libraries; answered with none unless a test turns this off.
let stubLocalGroups = true;
let assignedFetch = realFetch;
const trashAwareFetch = async (url, opts) =>
  stubLocalGroups && String(url) === "http://127.0.0.1:23119/api/users/0/groups"
    ? { ok: true, status: 200, statusText: "", headers: { get: () => null }, json: async () => [], text: async () => "[]" }
    : String(url).includes("/items/trash?format=keys")
    ? !/\/(users|groups)\/[^/]+\/items\/trash\?format=keys$/.test(String(url))
      ? Promise.reject(new Error(`malformed trash request: ${url}`))
      : { ok: true, status: 200, statusText: "", headers: { get: () => null }, text: async () => fakeTrash.join(String.fromCharCode(10)), json: async () => fakeTrash }
    : String(url).includes("/items/trash?itemType=")
    ? { ok: true, status: 200, statusText: "", headers: { get: () => null }, json: async () => fakeTrashChildren, text: async () => JSON.stringify(fakeTrashChildren) }
    : assignedFetch(url, opts);
Object.defineProperty(globalThis, "fetch", { configurable: true, get: () => trashAwareFetch, set: (f) => { assignedFetch = f; } });
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

async function freshImport(env) {
  const prev = { ...process.env };
  Object.assign(process.env, { ZOTERO_MCP_CACHE: mkdtempSync(join(tmpdir(), "zcache-")) }, env);
  const mod = await import(`./index.js?t=${Date.now()}-${Math.random()}`);
  process.env = prev;
  return mod;
}

const res = (body, { status = 200, headers = {} } = {}) => {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    headers: { get: (h) => headers[h.toLowerCase()] ?? null },
    text: async () => buf.toString("utf8"),
    json: async () => JSON.parse(buf.toString("utf8")),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
};

const attachment = (extra = {}) => ({ key: "ATT1", data: { key: "ATT1", itemType: "attachment", linkMode: "imported_url", contentType: "application/pdf", filename: "x.pdf", ...extra } });

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

test("fetchAttachmentFile: follows Zotero's redirect to the file storage WITHOUT sending the API key there", async () => {
  const { fetchAttachmentFile } = await freshImport({ ZOTERO_API_KEY: "secret-key", ZOTERO_LOCAL: "false" });
  const bytes = Buffer.from("%PDF-1.7 test");
  const md5 = createHash("md5").update(bytes).digest("hex");
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, headers: opts.headers || {}, redirect: opts.redirect });
    const u = new URL(url);
    if (u.pathname === "/groups/9/items/ATT1") return res(attachment({ md5 }));
    if (u.pathname === "/groups/9/items/ATT1/file") return res("", { status: 302, headers: { location: "https://files.example.com/abc?sig=1" } });
    if (u.host === "files.example.com") return res(bytes);
    throw new Error(`unexpected ${url}`);
  };
  const f = await fetchAttachmentFile("ATT1", "group", "9");
  assert.equal(f.bytes.toString(), "%PDF-1.7 test");
  assert.deepEqual(f.notes, []);
  const fileCall = calls.find((c) => c.url.endsWith("/file"));
  assert.equal(fileCall.redirect, "manual", "the redirect is handled by hand");
  assert.equal(fileCall.headers["Zotero-API-Key"], "secret-key");
  const storageCall = calls.find((c) => c.url.startsWith("https://files.example.com"));
  assert.ok(!JSON.stringify(storageCall.headers).includes("secret-key"), "the API key must never go to the file storage");
});

test("fetchAttachmentFile: second call comes from the cache (no download)", async () => {
  const { fetchAttachmentFile } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const bytes = Buffer.from("%PDF-1.7 cached");
  const md5 = createHash("md5").update(bytes).digest("hex");
  let downloads = 0;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/groups/9/items/ATT1") return res(attachment({ md5 }));
    if (u.pathname.endsWith("/file")) {
      downloads++;
      return res(bytes);
    }
    throw new Error(`unexpected ${url}`);
  };
  await fetchAttachmentFile("ATT1", "group", "9");
  const again = await fetchAttachmentFile("ATT1", "group", "9");
  assert.equal(downloads, 1);
  assert.equal(again.bytes.toString(), "%PDF-1.7 cached");
});

test("fetchAttachmentFile: MD5 mismatch is reported; links and missing files are 'unavailable', not errors", async () => {
  const { fetchAttachmentFile } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/groups/9/items/ATT1") return res(attachment({ md5: "0".repeat(32) }));
    if (u.pathname === "/groups/9/items/LNK") return res(attachment({ linkMode: "linked_url" }));
    if (u.pathname === "/groups/9/items/MISS") return res(attachment());
    if (u.pathname === "/groups/9/items/ATT1/file") return res("%PDF-other");
    if (u.pathname === "/groups/9/items/MISS/file") return res("", { status: 404 });
    throw new Error(`unexpected ${url}`);
  };
  const f = await fetchAttachmentFile("ATT1", "group", "9");
  assert.match(f.notes[0], /MD5 .* differs/);
  assert.match((await fetchAttachmentFile("LNK", "group", "9")).unavailable, /only a link/);
  assert.match((await fetchAttachmentFile("MISS", "group", "9")).unavailable, /no stored file/);
});

test("fetchAttachmentFile: a parent item instead of an attachment gives a clear error", async () => {
  const { fetchAttachmentFile } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = async () => res({ key: "P", data: { itemType: "journalArticle" } });
  await assert.rejects(() => fetchAttachmentFile("P", "group", "9"), /not an attachment — use get_children/);
});

// ---------------------------------------------------------------------------
// Fallback to Zotero's index, with reasons, and the tools end to end
// ---------------------------------------------------------------------------

const INDEX_TEXT = "I. INTRODUCTION\nDigital twins need a Model Manager.\n\nA second paragraph about data.\n\nA third paragraph closes.";

function indexOnlyServer({ fileStatus = 404 } = {}) {
  return async (url) => {
    const u = new URL(url);
    if (u.pathname.startsWith("/keys/")) return res({ userID: 1 });
    if (u.pathname === "/users/1/groups") return res([{ id: 9, data: { name: "DarTwin" } }]);
    if (u.pathname === "/groups/9/items/ATT1") return res(attachment());
    if (u.pathname === "/groups/9/items/ATT1/file") return res("", { status: fileStatus });
    if (u.pathname === "/groups/9/items/ATT1/fulltext") return res({ content: INDEX_TEXT, indexedPages: 1, totalPages: 2 });
    if (u.pathname.startsWith("/users/1/items/ATT1")) return res("", { status: 404 });
    throw new Error(`unexpected ${url}`);
  };
}

test("loadDocument: no stored file -> Zotero's index, and every document message is passed on", async () => {
  const { loadDocument } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = indexOnlyServer();
  const { doc, notes } = await loadDocument("ATT1", "group", "9");
  assert.equal(doc.source, "zotero-index");
  assert.ok(notes.some((n) => /No original file/.test(n)));
  assert.ok(notes.some((n) => /Partial index: Zotero indexed only 1 of 2 pages/.test(n)), "the partial-index message is kept");
  assert.ok(notes.some((n) => /Reading order is Zotero's index order/.test(n)));
});

test("loadDocument: a file that can't be analysed (e.g. reader missing/broken) falls back with the reason", async () => {
  const { loadDocument } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const base = indexOnlyServer();
  globalThis.fetch = async (url, opts) => {
    if (new URL(url).pathname === "/groups/9/items/ATT1/file") return res("%PDF-1.7 not really a pdf");
    return base(url, opts);
  };
  const { doc, notes } = await loadDocument("ATT1", "group", "9");
  assert.equal(doc.source, "zotero-index");
  assert.ok(notes.some((n) => /Couldn't analyse the original file/.test(n)), notes.join("\n"));
  await assert.rejects(() => loadDocument("ATT1", "group", "9", { source: "file" }));
});

test("tools end to end: item_fulltext query/outline (JSON) and plain mode; get_document_element needs the file", async () => {
  const mod = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  globalThis.fetch = indexOnlyServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mod.server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  try {
    const plain = await client.callTool({ name: "item_fulltext", arguments: { item_key: "ATT1" } });
    assert.match(plain.content[0].text, /^⚠️ Partial index/, "without query/outline: the old plain-text answer");

    const q = await client.callTool({ name: "item_fulltext", arguments: { item_key: "ATT1", query: "model manager" } });
    const r = JSON.parse(q.content[0].text);
    assert.equal(r.source, "zotero-index");
    assert.equal(r.totalHits, 1);
    assert.equal(r.hits[0].match.text, "Digital twins need a Model Manager.");
    assert.equal(r.hits[0].before[0].text, "I. INTRODUCTION");
    assert.equal(r.hits[0].after[0].text, "A second paragraph about data.");
    assert.ok(r.notes.some((n) => /Partial index/.test(n)));

    const none = JSON.parse((await client.callTool({ name: "item_fulltext", arguments: { item_key: "ATT1", query: "quantum" } })).content[0].text);
    assert.equal(none.totalHits, 0);
    assert.ok(!(none.notes || []).some((n) => /quantum/.test(n)), "0 hits isn't warned about — the description says what it means");

    const bad = await client.callTool({ name: "item_fulltext", arguments: { item_key: "ATT1", query: "x", context: 0 } });
    assert.ok(bad.isError, "context below 1 is rejected");

    const el = await client.callTool({ name: "get_document_element", arguments: { attachment_key: "ATT1", page: "pos.\u00a01" } });
    assert.ok(el.isError);
    assert.match(el.content[0].text, /No original file/);
  } finally {
    await client.close();
  }
});

// ---------------------------------------------------------------------------
// pdf-engine pure parts
// ---------------------------------------------------------------------------

test("graphicsFromOperators: an embedded form's matrix is applied (figures pasted from other PDFs)", () => {
  const OPS = { save: 1, restore: 2, transform: 3, constructPath: 4, paintImageXObject: 5, paintInlineImageXObject: 6, paintImageMaskXObject: 7, paintFormXObjectBegin: 8, paintFormXObjectEnd: 9 };
  const ops = {
    fnArray: [8, 4, 9, 4],
    argsArray: [[[0.5, 0, 0, 0.5, 100, 400], [0, 0, 400, 300]], [0, [], new Float32Array([0, 0, 400, 300])], null, [0, [], new Float32Array([10, 10, 110, 110])]],
  };
  const boxes = E.graphicsFromOperators(ops, OPS, 595, 842).map((g) => g.box);
  assert.deepEqual(boxes[0], [100, 400, 300, 550], "inside the form: scaled and moved");
  assert.deepEqual(boxes[1], [10, 10, 110, 110], "after the form: back to page space");
});

test("graphicsFromOperators: images with exact areas; drawn lines merged into one drawing; page rules ignored", () => {
  const OPS = { save: 1, restore: 2, transform: 3, constructPath: 4, paintImageXObject: 5, paintInlineImageXObject: 6, paintImageMaskXObject: 7 };
  const path = (x0, y0, x1, y1) => [0, [], new Float32Array([x0, y0, x1, y1])];
  const ops = {
    fnArray: [1, 3, 5, 2, 4, 4, 4, 4],
    argsArray: [null, [200, 0, 0, 100, 50, 600], ["img", 1, 1], null, path(100, 100, 200, 160), path(205, 100, 300, 170), path(150, 165, 260, 200), path(0, 400, 595, 401)],
  };
  const g = E.graphicsFromOperators(ops, OPS, 595, 842);
  assert.deepEqual(g.find((x) => x.kind === "image").box, [50, 600, 250, 700]);
  const drawings = g.filter((x) => x.kind === "drawing");
  assert.equal(drawings.length, 1);
  assert.deepEqual(drawings[0].box, [100, 100, 300, 200]);
});

function zipOf(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content, deflate] of files) {
    const data = deflate ? deflateRawSync(content) : content;
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(deflate ? 8 : 0, 10);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(content.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test("snapshotHtml: plain HTML as is; Zotero's ZIP snapshots (stored or deflated) unpacked to the main HTML file", () => {
  assert.equal(E.snapshotHtml(Buffer.from("<p>hi</p>"), "x.html"), "<p>hi</p>");
  const zip = zipOf([
    ["style.css", Buffer.from("p{}"), false],
    ["page.html", Buffer.from("<html><body><p>From the archive</p></body></html>"), true],
  ]);
  assert.ok(E.isZip(zip));
  assert.match(E.snapshotHtml(zip, "page.html"), /From the archive/);
  assert.deepEqual(Object.keys(E.unzip(zip)), ["style.css", "page.html"]);
});

// ---------------------------------------------------------------------------
// Real pdf.js / canvas — these run where the libraries are installed (e.g. in
// the installer's test step) and are skipped elsewhere.
// ---------------------------------------------------------------------------

let hasPdfjs = false;
let hasCanvas = false;
try {
  await import("pdfjs-dist/legacy/build/pdf.mjs");
  hasPdfjs = true;
} catch {
  // not installed here
}
try {
  await import("@napi-rs/canvas");
  hasCanvas = true;
} catch {
  // not installed here
}

// A small but real PDF: two columns of text (Helvetica), a paragraph that
// continues from the left into the right column, and a drawn diagram.
function makePdf() {
  const text = (x, y, s) => `BT /F1 10 Tf ${x} ${y} Td (${s}) Tj ET`;
  const lines = [text(60, 760, "Heading I. INTRODUCTION")];
  for (let i = 0; i < 20; i++) lines.push(text(60, 740 - i * 12, `left column line ${i} keeps going`));
  lines.push(text(60, 500, "and this sentence continues into the"));
  lines.push(text(320, 740, "right column where it ends here."));
  for (let i = 0; i < 20; i++) lines.push(text(320, 728 - i * 12, `right column line ${i} keeps going`));
  const stream = [...lines, "1 w 330 300 m 540 300 l 540 420 l 330 420 l h S 350 320 m 520 400 l S"].join("\n");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

test("real pdf.js: text runs with positions, two columns, paragraph joined across columns, drawing area", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const { buildPdfDocument } = await import("./document.js");
  const r = await E.readPdf(makePdf());
  assert.equal(r.pages.length, 1);
  assert.ok(r.pages[0].runs.length > 40);
  const drawing = r.pages[0].graphics.find((g) => g.kind === "drawing");
  assert.ok(drawing, JSON.stringify(r.pages[0].graphics));
  assert.ok(Math.abs(drawing.box[0] - 330) <= 3 && Math.abs(drawing.box[3] - 420) <= 3, JSON.stringify(drawing.box));
  const doc = buildPdfDocument(r.pages);
  assert.deepEqual(doc.twoColumnPages, [0]);
  const joined = doc.blocks.find((b) => b.text.includes("continues into the right column where it ends here."));
  assert.ok(joined, doc.blocks.map((b) => b.text).join("\n"));
  assert.equal(joined.status, "inferred");
  await E.closePdf(r.handle);
});

test("real canvas: a page region renders to a PNG", { skip: !(hasPdfjs && hasCanvas) && "pdfjs-dist/@napi-rs/canvas not installed here" }, async () => {
  const r = await E.readPdf(makePdf());
  const img = await E.renderRegion(r.handle, 0, [330, 300, 540, 420]);
  assert.equal(img.png.subarray(1, 4).toString(), "PNG");
  assert.ok(img.width > 200 && img.height > 100);
  await E.closePdf(r.handle);
});

test("get_document_element end to end: element and page answers fit the output schema, with their images", { skip: !(hasPdfjs && hasCanvas) && "pdfjs-dist/@napi-rs/canvas not installed here" }, async () => {
  const mod = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const base = indexOnlyServer();
  const pdf = makePdf();
  globalThis.fetch = async (url, opts) => (new URL(url).pathname === "/groups/9/items/ATT1/file" ? res(pdf) : base(url, opts));
  const { doc } = await mod.loadDocument("ATT1", "group", "9", { source: "file" });
  const el = doc.elements.find((e) => e.box && e.position !== undefined);
  assert.ok(el, `an element with an area: ${JSON.stringify(doc.elements)}`);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mod.server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  try {
    for (const args of [{ attachment_key: "ATT1", element_id: el.id }, { attachment_key: "ATT1", page: "pos.\u00a01" }]) {
      const r = await client.callTool({ name: "get_document_element", arguments: args });
      assert.ok(!r.isError, r.content[0].text);
      const check = mod.checkOutput("get_document_element", JSON.parse(r.content[0].text));
      assert.ok(check.ok, `answer doesn't fit its output schema — update outputSchemas in index.js: ${check.error}`);
      assert.equal(r.content[1].type, "image", "the evidence image follows the JSON");
    }
  } finally {
    await client.close();
  }
});

// ---------------------------------------------------------------------------
// Book sections without their own file -> read from the book
// ---------------------------------------------------------------------------

function bookServer({ relation = false, isbn = "978-3-030-00847-5", bookIsbn = "9783030008468 978-3-030-00847-5", bookHasFile = true } = {}) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const p = u.pathname;
    if (p.startsWith("/keys/")) return res({ userID: 1 });
    if (p === "/users/1/groups") return res([{ id: 9, data: { name: "DarTwin" } }]);
    if (p === "/groups/9/items/SEC1")
      return res({ key: "SEC1", data: { itemType: "bookSection", title: "TemporalEMF: A Temporal Metamodeling Framework", bookTitle: "Conceptual Modeling", ISBN: isbn, pages: "365-381", relations: relation ? { "dc:relation": "http://zotero.org/groups/9/items/BOOK1" } : {} } });
    if (p === "/groups/9/items/SEC1/children") return res([]);
    if (p === "/groups/9/items/BOOK1") return res({ key: "BOOK1", data: { itemType: "book", title: "Conceptual Modeling", ISBN: bookIsbn } });
    if (p === "/groups/9/items" && u.searchParams.get("itemType") === "book") {
      return res([{ key: "OTHER", data: { itemType: "book", title: "Something Else", ISBN: "" } }, { key: "BOOK1", data: { itemType: "book", title: "Conceptual Modeling", ISBN: bookIsbn } }]);
    }
    if (p === "/groups/9/items/BOOK1/children") return res(bookHasFile ? [{ key: "BOOKPDF", data: { itemType: "attachment", linkMode: "imported_file", contentType: "application/pdf", title: "Full Text PDF" } }] : []);
    if (p === "/groups/9/items/BOOKPDF") return res({ key: "BOOKPDF", data: { itemType: "attachment", linkMode: "imported_file", contentType: "application/pdf" } });
    if (p === "/groups/9/items/BOOKPDF/file") return res("", { status: 404 });
    if (p === "/groups/9/items/BOOKPDF/fulltext") return res({ content: "Front matter.\n\nTemporalEMF chapter text about temporal models.", indexedPages: 2, totalPages: 2 });
    if (p.startsWith("/users/1/items")) return res("", { status: 404 });
    throw new Error(`unexpected ${url}`);
  };
  return { fn, calls };
}

test("isbnSet: several ISBNs in one field, with or without hyphens", async () => {
  const { isbnSet } = await freshImport({});
  assert.deepEqual([...isbnSet("978-3-030-00847-5 978-3-030-00846-8")].sort(), ["9783030008468", "9783030008475"]);
  assert.deepEqual([...isbnSet("")], []);
});

test("resolveReadable: book section without a file -> its book (by ISBN) -> the book's PDF, with the chapter to narrow to", async () => {
  const { resolveReadable } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const srv = bookServer();
  globalThis.fetch = srv.fn;
  const r = await resolveReadable("SEC1", "group", "9");
  assert.equal(r.attachmentKey, "BOOKPDF");
  assert.deepEqual(r.chapter, { title: "TemporalEMF: A Temporal Metamodeling Framework", pages: "365-381" });
  assert.equal(r.resolvedFrom.bookKey, "BOOK1");
  assert.equal(r.resolvedFrom.via, "same ISBN");
  assert.match(r.notes[0], /has no attachment; reading it from the book "Conceptual Modeling"/);
});

test("resolveReadable: Zotero's 'Related' link to the book is used first", async () => {
  const { resolveReadable } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const srv = bookServer({ relation: true, isbn: "" });
  globalThis.fetch = srv.fn;
  const r = await resolveReadable("SEC1", "group", "9");
  assert.equal(r.resolvedFrom.via, "Zotero 'Related' link");
  assert.ok(!srv.calls.some((c) => c.includes("itemType=book")), "no search needed");
});

test("resolveReadable: clear errors when the book isn't there or has no file", async () => {
  const { resolveReadable } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = bookServer({ bookHasFile: false }).fn;
  await assert.rejects(() => resolveReadable("SEC1", "group", "9"), /its book 'BOOK1' .* has no attachment either/);
  globalThis.fetch = bookServer({ isbn: "", bookIsbn: "" }).fn;
  // title still matches -> found by title
  const r = await resolveReadable("SEC1", "group", "9");
  assert.equal(r.resolvedFrom.via, "same book title");
});

test("item_fulltext with a book section key: reads the book, says how, and says when the chapter can't be located", async () => {
  const mod = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  globalThis.fetch = bookServer().fn;
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mod.server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  try {
    const r = JSON.parse((await client.callTool({ name: "item_fulltext", arguments: { item_key: "SEC1", query: "temporal" } })).content[0].text);
    assert.equal(r.attachmentKey, "BOOKPDF");
    assert.equal(r.resolvedFrom.sectionKey, "SEC1");
    assert.equal(r.totalHits, 1);
    assert.ok(r.notes.some((n) => /reading it from the book/.test(n)));
    assert.ok(r.notes.some((n) => /couldn't be located in the book/.test(n)), "index text has no page labels/headings -> whole book, said so");
  } finally {
    await client.close();
  }
});

// Several pages with a body line and an optional page number in the foot.
function makePagedPdf(feet, bodies = null) {
  const n = feet.length;
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", null, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const kids = [];
  feet.forEach((foot, i) => {
    const lines = [`BT /F1 10 Tf 60 700 Td (${bodies ? bodies[i] : `Body text of page ${i + 1} goes here.`}) Tj ET`];
    if (foot) lines.push(`BT /F1 9 Tf 295 30 Td (${foot}) Tj ET`);
    const stream = lines.join("\n");
    objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    const contentNo = objs.length;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNo} 0 R >>`);
    kids.push(`${objs.length} 0 R`);
  });
  objs[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${n} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

test("real pdf.js: printed page numbers from the feet — roman front matter, arabic body, blind folios filled in", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const { buildPdfDocument, pageRef, resolvePages } = await import("./document.js");
  const r = await E.readPdf(makePagedPdf([null, "ii", "iii", null, "2", "3", "4"]));
  const doc = buildPdfDocument(r.pages, { pageLabels: r.pageLabels });
  assert.deepEqual(doc.pageLabels, ["i", "ii", "iii", "1", "2", "3", "4"]);
  assert.equal(doc.pageLabelSource, "layout");
  const body = doc.blocks.find((b) => b.text.startsWith("Body text of page 5"));
  assert.equal(pageRef(doc, body.position), "p.\u00a02");
  assert.ok(!doc.blocks.some((b) => /^(ii|iii|2|3|4)$/.test(b.text)), "page numbers are furniture, not text");
  assert.deepEqual(resolvePages(doc, "p.\u00a0iii").positions, [2]);
  await E.closePdf(r.handle);
});

test("real pdf.js: appendix pages 'A-1', 'A-2' and 'Index-1' in the feet are page numbers; 'DIN A1' in a foot is not", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const { buildPdfDocument, pageRef } = await import("./document.js");
  const r = await E.readPdf(makePagedPdf(["1", "2", "3", "A-1", "A-2", "Index-1", "Index-2"]));
  const doc = buildPdfDocument(r.pages, { pageLabels: r.pageLabels });
  assert.deepEqual(doc.pageLabels, ["1", "2", "3", "A-1", "A-2", "Index-1", "Index-2"]);
  assert.equal(pageRef(doc, 4), "p.\u00a0A-2");
  await E.closePdf(r.handle);
  const r2 = await E.readPdf(makePagedPdf(["DIN A1", "DIN A1", "DIN A1"]));
  assert.equal(buildPdfDocument(r2.pages, { pageLabels: r2.pageLabels }).pageLabels, null);
  await E.closePdf(r2.handle);
});

test("real pdf.js: a sentence running over a page break is one paragraph cited as 'pp.\u00a040–41'", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const { buildPdfDocument, pageRangeRef } = await import("./document.js");
  const r = await E.readPdf(makePagedPdf(["40", "41", "42"], ["This sentence starts on one page and", "continues on the next one.", "A new paragraph."]));
  const doc = buildPdfDocument(r.pages, { pageLabels: r.pageLabels });
  const joined = doc.blocks.find((b) => b.text.includes("starts on one page and continues on the next one."));
  assert.ok(joined, doc.blocks.map((b) => b.text).join(" | "));
  assert.equal(joined.joined, "across pages");
  assert.equal(pageRangeRef(doc, joined.position, joined.endPosition), "pp.\u00a040–41");
  assert.deepEqual(joined.parts.map((p) => [p.text, pageRangeRef(doc, p.position)]), [["This sentence starts on one page and", "p.\u00a040"], ["continues on the next one.", "p.\u00a041"]]);
  await E.closePdf(r.handle);
});

test("real pdf.js: the analysed document is kept on disk as <md5>.a<fingerprint>.json and used after a restart; the PDF can still be rendered", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const { analysisFingerprint } = await import("./analysis-fingerprint.js");
  const fp = await analysisFingerprint();
  const pdf = makePagedPdf(["1", "2", "3"]);
  const md5 = createHash("md5").update(pdf).digest("hex");
  const dir = mkdtempSync(join(tmpdir(), "zcache-"));
  const env = { ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false", ZOTERO_MCP_CACHE: dir };
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/groups/9/items/ATT1") return res(attachment({ md5 }));
    if (u.pathname === "/groups/9/items/ATT1/file") return res(pdf);
    throw new Error(`unexpected ${url}`);
  };
  const first = await freshImport(env);
  const a = await first.loadDocument("ATT1", "group", "9");
  assert.deepEqual(a.doc.pageLabels, ["1", "2", "3"]);
  const file = join(dir, `${md5}.a${fp}.json`);
  assert.ok(existsSync(file), "analysis written next to the PDF");
  assert.equal(readFileSync(file, "utf8"), JSON.stringify(a.doc), "the whole document, unchanged");
  await E.closePdf(a.handle);
  // mark the stored analysis: a new process must take it from disk, not parse again
  writeFileSync(file, JSON.stringify({ ...a.doc, pageLabels: ["x", "y", "z"] }));
  const second = await freshImport(env);
  const b = await second.loadDocument("ATT1", "group", "9");
  assert.deepEqual(b.doc.pageLabels, ["x", "y", "z"]);
  assert.ok(b.handle && typeof b.handle.getPage === "function", "the PDF is opened for rendering");
  await E.closePdf(b.handle);
  // a broken analysis file is ignored: the file is analysed again
  writeFileSync(file, "{ broken");
  const third = await freshImport(env);
  const c = await third.loadDocument("ATT1", "group", "9");
  assert.deepEqual(c.doc.pageLabels, ["1", "2", "3"]);
  await E.closePdf(c.handle);
});

// ---------------------------------------------------------------------------
// Text quality: a Type 3 font without Unicode mapping (old TeX/dvips books)
// ---------------------------------------------------------------------------

// A real PDF whose text is set in a Type 3 font with meaningless glyph names
// and no ToUnicode: pdf.js can only return the character codes 1..6 — control
// characters. Page 2 is set in Helvetica and stays readable.
function makeType3Pdf() {
  const procs = [1, 2, 3, 4, 5, 6].map((i) => `0 0 0 0 500 700 d1 0 0 ${300 + i * 20} 700 re f`);
  const garbled = "<" + "010203040506 ".repeat(6).replace(/ /g, "") + ">";
  const p1 = [];
  for (let i = 0; i < 25; i++) p1.push(`BT /T3 10 Tf ${60} ${740 - i * 14} Td ${garbled} Tj ET`);
  const p2 = [];
  for (let i = 0; i < 25; i++) p2.push(`BT /F1 10 Tf 60 ${740 - i * 14} Td (The model of the twin is stored in the repository line ${i}.) Tj ET`);
  const s1 = p1.join("\n");
  const s2 = p2.join("\n");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /T3 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 6 0 R >> >> /Contents 8 0 R >>",
    "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 500 700] /FontMatrix [0.001 0 0 0.001 0 0] /FirstChar 1 /LastChar 6 /Widths [500 500 500 500 500 500] " +
      "/Encoding << /Type /Encoding /Differences [1 /C8 /D6 /CT /CU /CP /CR] >> /CharProcs << /C8 9 0 R /D6 10 0 R /CT 11 0 R /CU 12 0 R /CP 13 0 R /CR 14 0 R >> /Resources << >> >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(s1)} >>\nstream\n${s1}\nendstream`,
    `<< /Length ${Buffer.byteLength(s2)} >>\nstream\n${s2}\nendstream`,
    ...procs.map((p) => `<< /Length ${Buffer.byteLength(p)} >>\nstream\n${p}\nendstream`),
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

test("real pdf.js: a Type 3 font without Unicode mapping → runs marked type3, page unusable, note names the PDF; the readable page stays", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const { buildPdfDocument } = await import("./document.js");
  const r = await E.readPdf(makeType3Pdf());
  assert.ok(r.pages[0].runs.length > 0 && r.pages[0].runs.every((x) => x.type3), JSON.stringify(r.pages[0].runs.slice(0, 2)));
  assert.ok(r.pages[1].runs.every((x) => !x.type3));
  const doc = buildPdfDocument(r.pages);
  assert.deepEqual(doc.textQuality.unusablePages, [0]);
  assert.equal(doc.textQuality.type3, true);
  assert.ok(doc.blocks.filter((b) => b.position === 0).every((b) => b.textSource === "image-only"));
  assert.ok(doc.blocks.filter((b) => b.position === 1).every((b) => b.textSource === "original"));
  assert.deepEqual(doc.pageClasses.map((c) => c.class), ["image-only", "plausible"]);
  assert.match(doc.qualityNotes[0], /No usable text layer on 1 of 2 pages of the file \(1\).*Type 3 fonts carry no Unicode mapping/);
  await E.closePdf(r.handle);
});

const GARBLED_INDEX = "' ' ' =9 '9 A $ ' ' => '9' 6 $ ".repeat(300) + "\nThe model of the twin is stored in the repository.";

test("loadDocument: an undecodable PDF gets the quality note first, and Zotero's index is checked as a second extractor", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const { loadDocument } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const pdf = makeType3Pdf();
  const serve = (indexText) => async (url) => {
    const u = new URL(url);
    if (u.pathname.startsWith("/keys/")) return res({ userID: 1 });
    if (u.pathname === "/users/1/groups") return res([{ id: 9, data: { name: "DarTwin" } }]);
    if (u.pathname === "/groups/9/items/ATT1") return res(attachment());
    if (u.pathname === "/groups/9/items/ATT1/file") return res(pdf);
    if (u.pathname === "/groups/9/items/ATT1/fulltext") return res({ content: indexText, indexedPages: 2, totalPages: 2 });
    if (u.pathname.startsWith("/users/1/items/ATT1")) return res("", { status: 404 });
    throw new Error(`unexpected ${url}`);
  };
  globalThis.fetch = serve(GARBLED_INDEX);
  const a = await loadDocument("ATT1", "group", "9", { source: "file" });
  assert.equal(a.doc.source, "file-pdf");
  const i = a.notes.findIndex((n) => /No usable text layer/.test(n));
  assert.ok(i >= 0, a.notes.join("\n"));
  assert.match(a.notes[i + 1], /Zotero's index agrees: only [\d.]+% of its non-space characters are letters — the defect is in the PDF/);
  const fresh = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = serve("The model of the digital twin is stored in the repository and the data is synchronised. ".repeat(40));
  const b = await fresh.loadDocument("ATT1", "group", "9", { source: "file" });
  assert.ok(b.notes.some((n) => /Zotero's index has readable text .* try source 'index'/.test(n)), b.notes.join("\n"));
  await E.closePdf(a.handle);
  await E.closePdf(b.handle);
});

test("loadDocument from Zotero's index: garbled index text is reported although it is 'fully indexed'", async () => {
  const { loadDocument } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.startsWith("/keys/")) return res({ userID: 1 });
    if (u.pathname === "/users/1/groups") return res([{ id: 9, data: { name: "DarTwin" } }]);
    if (u.pathname === "/groups/9/items/ATT1/fulltext") return res({ content: GARBLED_INDEX, indexedPages: 774, totalPages: 774 });
    if (u.pathname.startsWith("/users/1/items/ATT1")) return res("", { status: 404 });
    throw new Error(`unexpected ${url}`);
  };
  const { doc, notes } = await loadDocument("ATT1", "group", "9", { source: "index" });
  assert.equal(doc.source, "zotero-index");
  assert.ok(notes.some((n) => /Fully indexed: 774 of 774 pages/.test(n)));
  assert.ok(notes.some((n) => /Zotero's index holds little readable text: only .* 'Fully indexed' counts processed pages/.test(n)), notes.join("\n"));
});
