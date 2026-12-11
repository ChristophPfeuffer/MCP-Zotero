// Test suite for the Zotero MCP server logic.
//
// Run with:  node --test
// (Node's built-in test runner — no extra dependencies needed.)
//
// Network calls are never made for real: global.fetch is replaced with a
// queue-based fake for the duration of each test and restored afterwards.
//
// Some tests re-import index.js with a cache-busting query string so each
// gets a fresh module instance (fresh in-memory caches, fresh env-derived
// config) instead of sharing state with other tests.

import test from "node:test";
import assert from "node:assert/strict";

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

function fakeFetchQueue(responses) {
  let i = 0;
  return async (url) => {
    if (i >= responses.length) {
      throw new Error(`fakeFetch called more times than expected (call #${i + 1}) for ${url}`);
    }
    const r = responses[i++];
    if (typeof r === "function") return r(url);
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      statusText: r.statusText || "",
      text: async () => r.body ?? "",
      json: async () => JSON.parse(r.body ?? "null"),
    };
  };
}

async function freshImport(env) {
  const prevEnv = { ...process.env };
  Object.assign(process.env, env);
  const mod = await import(`./index.js?t=${Date.now()}-${Math.random()}`);
  process.env = prevEnv;
  return mod;
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------------------
// Module-load sanity check — deliberately placed first. A broken
// `export { ... }` list (one that names a function that was renamed or
// removed) makes Node refuse to load the module at all — an ESM SyntaxError
// before a single test body runs — and the MCP server then doesn't start
// under Claude Desktop either, because it loads index.js the same static way.
// Every other test would fail with the same ambiguous message; this test
// names exactly what's missing, first.
// ---------------------------------------------------------------------------

test("module sanity: index.js loads without throwing, and exports the full expected public API as functions", async () => {
  let mod;
  try {
    mod = await freshImport({});
  } catch (err) {
    assert.fail(
      `index.js failed to load at all — most likely a broken 'export { ... }' list (e.g. it still names a ` +
      `function that was renamed or removed). This is the SAME failure that stops the live MCP server from ` +
      `starting under Claude Desktop, since it loads the module the same way. Underlying error: ${err.message}`
    );
    return;
  }
  const expectedFunctionExports = [
    "buildApiError",
    "buildNetworkError",
    "isNetworkError",
    "zoteroFetch",
    "normalizeType",
    "isBlank",
    "requireNonBlank",
    "validateLibraryParams",
    "resolveSearchLimit",
    "resolveSearchTag",
    "creatorDisplayName",
    "extractCreatorsByType",
    "creatorsOfType",
    "creatorFields",
    "getAccessibleLibraries",
    "fetchAcrossLibraries",
    "searchAcrossLibraries",
    "resolveFullText",
    "formatFullTextResult",
    "indexingStatusLine",
    "classifyIndexCompleteness",
    "fetchIndexableAttachments",
    "resolveTargetLibraries",
    "auditOneLibrary",
    "auditIndexCoverage",
    "formatCoverageReport",
    "coverageNotCheckedReminder",
    "findItemsWithoutAttachmentsInLibrary",
    "findItemsWithoutAttachments",
    "filterUnindexed",
    "filterPartiallyIndexed",
    "auditLibraryCompleteness",
    "formatCompletenessReport",
    "getKeyOwner",
    "parseTotalResults",
    "fetchAllAnnotations",
    "annotationFetchStatus",
    "annotationPositionIndex",
    "itemJson",
    "itemSummaryJson",
    "itemAllJson",
    "itemFieldsJson",
    "normalizeFieldList",
    "missingFieldNotes",
    "lookupProperty",
    "annotationJson",
    "childJson",
    "libraryRef",
    "listByAddedJson",
    "schemaFetch",
    "parseDateBound",
    "resolveAddedFilter",
    "itemAddedMs",
    "resolveAddedBy",
    "addedByMatches",
    "filterItemsByAdded",
    "addedFilterWarnings",
    "listItemsByAddedInLibrary",
    "listItemsByAdded",
    "anyLibraryHitLimit",
    "describeAddedFilter",
  ];
  for (const name of expectedFunctionExports) {
    assert.equal(
      typeof mod[name],
      "function",
      `expected '${name}' to be exported as a function, got ${typeof mod[name]} — check that the export ` +
      `{ ... } list and the function's own definition are still in sync`
    );
  }
  assert.equal(typeof mod.server, "object", "expected 'server' to be exported as an object");
  assert.equal(typeof mod.toolSchemas, "object", "expected 'toolSchemas' to be exported as an object");
  assert.ok(
    !("formatCreators" in mod),
    "formatCreators must not be exported: creators are formatted by creatorFields / formatCreatorLines / creatorsOfType"
  );
});

// ---------------------------------------------------------------------------
// buildApiError — security fix (key redaction) + debuggability (status
// meaning, Zotero's own message)
// ---------------------------------------------------------------------------

test("buildApiError redacts the API key from the URL", async () => {
  process.env.ZOTERO_API_KEY = "supersecretkey123";
  const { buildApiError } = await freshImport({ ZOTERO_API_KEY: "supersecretkey123" });
  const err = buildApiError(
    "https://api.zotero.org/keys/supersecretkey123",
    403,
    "Forbidden",
    ""
  );
  assert.ok(!err.message.includes("supersecretkey123"), "raw key must not appear in the error message");
  assert.ok(err.message.includes("***REDACTED***"));
});

test("buildApiError attaches a plain-language meaning for known status codes", async () => {
  const { buildApiError } = await freshImport({ ZOTERO_API_KEY: "x" });
  const err = buildApiError("https://api.zotero.org/items/ABC", 403, "Forbidden", "");
  assert.ok(err.message.includes("invalid API key"));
  assert.equal(err.status, 403);
});

test("buildApiError extracts Zotero's own message/errorCode from a JSON body", async () => {
  const { buildApiError } = await freshImport({ ZOTERO_API_KEY: "x" });
  const body = JSON.stringify({ message: "Authorization required.", errorCode: 40101 });
  const err = buildApiError("https://api.zotero.org/items/ABC", 403, "Forbidden", body);
  assert.equal(err.zoteroMessage, "Authorization required.");
  assert.equal(err.zoteroErrorCode, 40101);
  assert.ok(err.message.includes("Authorization required."));
});

test("buildApiError falls back gracefully when the body isn't JSON", async () => {
  const { buildApiError } = await freshImport({ ZOTERO_API_KEY: "x" });
  const err = buildApiError("https://api.zotero.org/items/ABC", 500, "", "<html>oops</html>");
  assert.equal(err.zoteroMessage, null);
  assert.ok(err.message.includes("<html>oops</html>"));
});

// ---------------------------------------------------------------------------
// Pure formatting / helper functions
// ---------------------------------------------------------------------------

test("normalizeType maps user/group to users/groups, else null", async () => {
  const { normalizeType } = await freshImport({});
  assert.equal(normalizeType("user"), "users");
  assert.equal(normalizeType("group"), "groups");
  assert.equal(normalizeType(undefined), null);
  assert.equal(normalizeType("nonsense"), null);
});

// ---------------------------------------------------------------------------
// Input validation — isBlank / requireNonBlank / validateLibraryParams /
// resolveSearchLimit / resolveSearchTag. These close four real gaps found
// during review: (1) library_id === "" was falsy in JS and silently fell
// back to "search everything" instead of erroring; (2) item_key/attachment_key/
// query were never checked for emptiness before being sent to the API;
// (3) `limit || 10` silently discarded an explicit `limit: 0`; (4) library_type
// without library_id was documented as invalid but never enforced.
// ---------------------------------------------------------------------------

test("isBlank: true for undefined, null, empty string, whitespace-only string", async () => {
  const { isBlank } = await freshImport({});
  assert.equal(isBlank(undefined), true);
  assert.equal(isBlank(null), true);
  assert.equal(isBlank(""), true);
  assert.equal(isBlank("   "), true);
  assert.equal(isBlank("\t\n"), true);
});

test("isBlank: false for any non-empty string (including after trimming would still leave content)", async () => {
  const { isBlank } = await freshImport({});
  assert.equal(isBlank("ABC123"), false);
  assert.equal(isBlank(" ABC123 "), false);
  assert.equal(isBlank("0"), false);
});

test("requireNonBlank: throws a parameter-named error on blank input", async () => {
  const { requireNonBlank } = await freshImport({});
  assert.throws(() => requireNonBlank("", "item_key"), /'item_key' must not be empty/);
  assert.throws(() => requireNonBlank("   ", "query"), /'query' must not be empty/);
  assert.throws(() => requireNonBlank(undefined, "attachment_key"), /'attachment_key' must not be empty/);
});

test("requireNonBlank: returns the trimmed value on valid input", async () => {
  const { requireNonBlank } = await freshImport({});
  assert.equal(requireNonBlank("  QRVTK22D  ", "item_key"), "QRVTK22D");
  assert.equal(requireNonBlank("ABC", "item_key"), "ABC");
});

test("validateLibraryParams: does not throw when both are omitted (search everything)", async () => {
  const { validateLibraryParams } = await freshImport({});
  assert.doesNotThrow(() => validateLibraryParams(undefined, undefined));
});

test("validateLibraryParams: does not throw for a valid type+id pair", async () => {
  const { validateLibraryParams } = await freshImport({});
  assert.doesNotThrow(() => validateLibraryParams("group", "6606399"));
});

test("validateLibraryParams: throws when library_id is an empty/whitespace string (the silent-fallback bug)", async () => {
  const { validateLibraryParams } = await freshImport({});
  assert.throws(() => validateLibraryParams(undefined, ""), /library_id.*empty/);
  assert.throws(() => validateLibraryParams("group", "   "), /library_id.*empty/);
});

test("validateLibraryParams: throws when library_type is given without library_id (the undocumented-but-unenforced pairing rule)", async () => {
  const { validateLibraryParams } = await freshImport({});
  assert.throws(() => validateLibraryParams("group", undefined), /library_type.*without.*library_id/);
});

test("resolveSearchLimit: defaults to 10 when omitted", async () => {
  const { resolveSearchLimit } = await freshImport({});
  assert.equal(resolveSearchLimit(undefined), 10);
});

test("resolveSearchLimit: respects an explicit valid value, including edge case 1", async () => {
  const { resolveSearchLimit } = await freshImport({});
  assert.equal(resolveSearchLimit(5), 5);
  assert.equal(resolveSearchLimit(1), 1);
});

test("resolveSearchLimit: throws on 0 instead of silently falling back to the default (the `limit || 10` bug)", async () => {
  const { resolveSearchLimit } = await freshImport({});
  assert.throws(() => resolveSearchLimit(0), /positive integer/);
});

test("resolveSearchLimit: throws on negative or non-integer values", async () => {
  const { resolveSearchLimit } = await freshImport({});
  assert.throws(() => resolveSearchLimit(-3), /positive integer/);
  assert.throws(() => resolveSearchLimit(2.5), /positive integer/);
});

test("resolveSearchTag: passes through a normal tag unchanged", async () => {
  const { resolveSearchTag } = await freshImport({});
  assert.equal(resolveSearchTag("digital twin"), "digital twin");
});

test("resolveSearchTag: trims whitespace", async () => {
  const { resolveSearchTag } = await freshImport({});
  assert.equal(resolveSearchTag("  digital twin  "), "digital twin");
});

test("resolveSearchTag: whitespace-only becomes undefined (no filter), not a literal never-matching tag", async () => {
  const { resolveSearchTag } = await freshImport({});
  assert.equal(resolveSearchTag("   "), undefined);
  assert.equal(resolveSearchTag(""), undefined);
});

test("resolveSearchTag: passes through undefined unchanged (tag was never provided)", async () => {
  const { resolveSearchTag } = await freshImport({});
  assert.equal(resolveSearchTag(undefined), undefined);
});

// ---------------------------------------------------------------------------
// Creator resolution (authors, editors, translators, ...) — replaces the old
// formatCreators, which flattened every creatorType into a single
// "Authors: ..." line regardless of role. Confirmed live against Zotero item
// ASVA55BZ (2026-09-16): editors Dingel and Solberg were correctly typed
// "editor" in Zotero itself, but formatCreators ignored creatorType entirely
// and printed them under "Authors:" — a tool bug, not a Zotero data error.
//
// creatorDisplayName -> extractCreatorsByType -> {creatorsOfType, creatorFields,
// the JSON output's creators-by-role}. Extraction is separated from lookup
// (creatorsOfType, for "give me just the authors") and from full retrieval
// (creatorFields for a fixed-shape structured record e.g. CSV export) so each
// caller pulls only what it needs and none of them re-implements the grouping
// logic.
// ---------------------------------------------------------------------------

test("creatorDisplayName: prefers .name (a single-field/institutional creator) over first/last", async () => {
  const { creatorDisplayName } = await freshImport({});
  assert.equal(creatorDisplayName({ name: "DarTwin Consortium" }), "DarTwin Consortium");
  assert.equal(
    creatorDisplayName({ name: "DarTwin Consortium", firstName: "Should", lastName: "Be Ignored" }),
    "DarTwin Consortium"
  );
});

test("creatorDisplayName: joins lastName, firstName when no .name is present", async () => {
  const { creatorDisplayName } = await freshImport({});
  assert.equal(creatorDisplayName({ firstName: "Michael", lastName: "Grieves" }), "Grieves, Michael");
});

test("creatorDisplayName: handles a lastName-only or firstName-only creator without a stray comma", async () => {
  const { creatorDisplayName } = await freshImport({});
  assert.equal(creatorDisplayName({ lastName: "Grieves" }), "Grieves");
  assert.equal(creatorDisplayName({ firstName: "Michael" }), "Michael");
});

test("creatorDisplayName: falls back to an explicit placeholder for an unnamed or malformed creator, never an empty string", async () => {
  const { creatorDisplayName } = await freshImport({});
  assert.equal(creatorDisplayName({}), "(unnamed creator)");
  assert.equal(creatorDisplayName({ creatorType: "author" }), "(unnamed creator)");
  assert.equal(creatorDisplayName(null), "(unnamed creator)");
  assert.equal(creatorDisplayName(undefined), "(unnamed creator)");
  assert.equal(creatorDisplayName("not an object"), "(unnamed creator)");
  assert.equal(creatorDisplayName(42), "(unnamed creator)");
});

test("extractCreatorsByType: groups creators into a Map keyed by creatorType", async () => {
  const { extractCreatorsByType } = await freshImport({});
  const byType = extractCreatorsByType([
    { creatorType: "author", firstName: "Michael", lastName: "Grieves" },
    { creatorType: "editor", firstName: "Edward", lastName: "Dingel" },
  ]);
  assert.deepEqual(byType.get("author"), ["Grieves, Michael"]);
  assert.deepEqual(byType.get("editor"), ["Dingel, Edward"]);
});

test("extractCreatorsByType: this is exactly the ASVA55BZ case — editors stay under 'editor', never fold into 'author'", async () => {
  const { extractCreatorsByType } = await freshImport({});
  const byType = extractCreatorsByType([
    { creatorType: "editor", firstName: "Edward", lastName: "Dingel" },
    { creatorType: "editor", firstName: "Susanne", lastName: "Solberg" },
  ]);
  assert.equal(byType.has("author"), false);
  assert.deepEqual(byType.get("editor"), ["Dingel, Edward", "Solberg, Susanne"]);
});

test("extractCreatorsByType: preserves multiple creators of the same type, in input order", async () => {
  const { extractCreatorsByType } = await freshImport({});
  const byType = extractCreatorsByType([
    { creatorType: "author", lastName: "Grieves" },
    { creatorType: "author", lastName: "Vickers" },
    { creatorType: "author", lastName: "Helton" },
  ]);
  assert.deepEqual(byType.get("author"), ["Grieves", "Vickers", "Helton"]);
});

test("extractCreatorsByType: a missing or blank creatorType is grouped under 'unknown', never silently dropped", async () => {
  const { extractCreatorsByType } = await freshImport({});
  const byType = extractCreatorsByType([
    { lastName: "NoType" },
    { creatorType: "", lastName: "BlankType" },
    { creatorType: "   ", lastName: "WhitespaceType" },
  ]);
  assert.deepEqual(byType.get("unknown"), ["NoType", "BlankType", "WhitespaceType"]);
});

test("extractCreatorsByType: an unrecognized/non-standard creatorType keeps its own key, not folded into 'unknown'", async () => {
  const { extractCreatorsByType } = await freshImport({});
  const byType = extractCreatorsByType([{ creatorType: "castMember", lastName: "SomeoneNew" }]);
  assert.deepEqual(byType.get("castMember"), ["SomeoneNew"]);
  assert.equal(byType.has("unknown"), false);
});

test("extractCreatorsByType: empty, null, or undefined creators list returns an empty Map, not an error", async () => {
  const { extractCreatorsByType } = await freshImport({});
  assert.equal(extractCreatorsByType([]).size, 0);
  assert.equal(extractCreatorsByType(null).size, 0);
  assert.equal(extractCreatorsByType(undefined).size, 0);
});

test("extractCreatorsByType: internal grouping invariant — every input creator ends up counted exactly once across all buckets", async () => {
  const { extractCreatorsByType } = await freshImport({});
  const creators = [
    { creatorType: "author", lastName: "A" },
    { creatorType: "author", lastName: "B" },
    { creatorType: "editor", lastName: "C" },
    { lastName: "D" }, // -> unknown
  ];
  const byType = extractCreatorsByType(creators);
  const total = [...byType.values()].reduce((n, arr) => n + arr.length, 0);
  assert.equal(total, creators.length);
});

test("extractCreatorsByType: rejects a non-array, non-null/undefined 'creators' argument instead of silently returning nothing useful", async () => {
  const { extractCreatorsByType } = await freshImport({});
  assert.throws(() => extractCreatorsByType("not an array"), /'creators' must be an array/);
  assert.throws(() => extractCreatorsByType({ 0: "x" }), /'creators' must be an array/);
  assert.throws(() => extractCreatorsByType(42), /'creators' must be an array/);
});

test("creatorsOfType: returns just the display names for the requested role", async () => {
  const { creatorsOfType } = await freshImport({});
  const creators = [
    { creatorType: "author", lastName: "Grieves" },
    { creatorType: "editor", lastName: "Dingel" },
  ];
  assert.deepEqual(creatorsOfType(creators, "author"), ["Grieves"]);
  assert.deepEqual(creatorsOfType(creators, "editor"), ["Dingel"]);
});

test("creatorsOfType: returns an empty array — not undefined, not a throw — for a role with no matching creators", async () => {
  const { creatorsOfType } = await freshImport({});
  assert.deepEqual(creatorsOfType([{ creatorType: "author", lastName: "Grieves" }], "translator"), []);
  assert.deepEqual(creatorsOfType([], "author"), []);
  assert.deepEqual(creatorsOfType(undefined, "author"), []);
});

test("creatorsOfType: rejects a blank or non-string 'type' argument", async () => {
  const { creatorsOfType } = await freshImport({});
  assert.throws(() => creatorsOfType([], ""), /'type' must be a non-empty string/);
  assert.throws(() => creatorsOfType([], "   "), /'type' must be a non-empty string/);
  assert.throws(() => creatorsOfType([], undefined), /'type' must be a non-empty string/);
  assert.throws(() => creatorsOfType([], 42), /'type' must be a non-empty string/);
});

// creatorFields — fixed-shape, CSV/postprocessing-friendly output. Every
// known role is always present as a key; a role with no creators is "",
// never absent, null, or undefined — so a downstream consumer (e.g. CSV
// export) never has to check whether a column exists before reading it,
// and never has to re-split a merged/delimited string to get names back
// out per role.

test("creatorFields: returns every standard role as a key, even when the item has none of that role", async () => {
  const { creatorFields } = await freshImport({});
  const fields = creatorFields([{ creatorType: "author", lastName: "Grieves" }]);
  for (const role of ["author", "editor", "seriesEditor", "translator", "contributor", "bookAuthor", "reviewedAuthor"]) {
    assert.ok(Object.prototype.hasOwnProperty.call(fields, role), `missing key: ${role}`);
    assert.equal(typeof fields[role], "string", `${role} should be a string, not null/undefined/absent`);
  }
  assert.equal(fields.author, "Grieves");
  assert.equal(fields.editor, "");
  assert.equal(fields.translator, "");
});

test("creatorFields: joins multiple names within one role with '; ' as a single string, not a nested array", async () => {
  const { creatorFields } = await freshImport({});
  const fields = creatorFields([
    { creatorType: "author", lastName: "Grieves" },
    { creatorType: "author", lastName: "Vickers" },
  ]);
  assert.equal(fields.author, "Grieves; Vickers");
  assert.equal(typeof fields.author, "string");
  assert.ok(!Array.isArray(fields.author));
});

test("creatorFields: an item with no creators at all still returns the full fixed shape, every field empty", async () => {
  const { creatorFields } = await freshImport({});
  const fields = creatorFields([]);
  assert.equal(fields.author, "");
  assert.equal(fields.editor, "");
  assert.equal(fields.seriesEditor, "");
  assert.ok(Object.keys(fields).length >= 7, "all seven standard roles should be present as keys");
});

test("creatorFields: an unrecognized creatorType still gets its own key, appended after the standard roles — not dropped", async () => {
  const { creatorFields } = await freshImport({});
  const fields = creatorFields([{ creatorType: "castMember", lastName: "Someone" }]);
  assert.equal(fields.castMember, "Someone");
  assert.equal(fields.author, "", "standard roles remain present even when an extra role is added");
});

test("creatorFields: a mixed-role item (the ASVA55BZ shape) keeps authors and editors in separate fields", async () => {
  const { creatorFields } = await freshImport({});
  const fields = creatorFields([
    { creatorType: "editor", firstName: "Edward", lastName: "Dingel" },
    { creatorType: "editor", firstName: "Susanne", lastName: "Solberg" },
  ]);
  assert.equal(fields.author, "");
  assert.equal(fields.editor, "Dingel, Edward; Solberg, Susanne");
});

// ---------------------------------------------------------------------------
// JSON item output: detail "summary" / "all" / dedicated "fields". Creators
// always come grouped by role (editors are never shown as authors — e.g.
// item ASVA55BZ).
// ---------------------------------------------------------------------------

function jsonItem(data, extra = {}) {
  return {
    key: "K1",
    data: {
      key: "K1",
      version: 7,
      itemType: "journalArticle",
      title: "A Paper",
      creators: [
        { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
        { creatorType: "editor", firstName: "Edward", lastName: "Dingel" },
      ],
      abstractNote: "",
      publicationTitle: "Journal of Things",
      volume: "12",
      issue: "",
      pages: "1-10",
      date: "2024",
      DOI: "10.1/x",
      ISSN: "",
      extra: "Note line",
      tags: [{ tag: "manual" }, { tag: "auto", type: 1 }],
      collections: ["COL1"],
      relations: { "dc:relation": "http://zotero.org/groups/1/items/ABC" },
      dateAdded: "2026-09-01T10:00:00Z",
      dateModified: "2026-09-02T10:00:00Z",
      ...data,
    },
    meta: { numChildren: 2, parsedDate: "2024", createdByUser: { id: 5, username: "anna", name: "Anna M" }, lastModifiedByUser: { id: 6, username: "bob" } },
    _library: { type: "groups", id: "6606399", name: "DarTwin" },
    ...extra,
  };
}

test("libraryRef: group/user with the ID form links use; name only if known", async () => {
  const { libraryRef } = await freshImport({});
  assert.deepEqual(libraryRef({ type: "groups", id: 6606399, name: "DarTwin" }), { type: "group", id: "6606399", name: "DarTwin" });
  assert.deepEqual(libraryRef({ type: "groups", id: "6606399", name: null }), { type: "group", id: "6606399" });
  assert.deepEqual(libraryRef({ type: "users", id: "1" }), { type: "user", id: "1" });
});

test("itemSummaryJson: compact overview in Zotero's names; creators and tags as Zotero gives them (each creator with its role)", async () => {
  const { itemSummaryJson } = await freshImport({});
  const s = itemSummaryJson(jsonItem());
  assert.deepEqual(s, {
    key: "K1",
    library: { type: "group", id: "6606399", name: "DarTwin" },
    itemType: "journalArticle",
    title: "A Paper",
    creators: [
      { creatorType: "author", firstName: "Ada", lastName: "Lovelace" },
      { creatorType: "editor", firstName: "Edward", lastName: "Dingel" },
    ],
    date: "2024",
    publicationTitle: "Journal of Things",
    DOI: "10.1/x",
    tags: [{ tag: "manual" }, { tag: "auto", type: 1 }],
    dateAdded: "2026-09-01T10:00:00Z",
    meta: { createdByUser: { id: "5", username: "anna", name: "Anna M" }, numChildren: 2 },
  });
});

test("itemSummaryJson: where it was published under the item type's own field (bookTitle for a book section)", async () => {
  const { itemSummaryJson } = await freshImport({});
  const s = itemSummaryJson(jsonItem({ itemType: "bookSection", publicationTitle: undefined, bookTitle: "The Book" }));
  assert.equal(s.bookTitle, "The Book");
  assert.ok(!("publicationTitle" in s) && !("source" in s));
});

test("itemSummaryJson: an attachment shows title and filename apart", async () => {
  const { itemSummaryJson } = await freshImport({});
  const s = itemSummaryJson(jsonItem({ itemType: "attachment", title: "Full Text PDF", filename: "paper.pdf", creators: [] }));
  assert.equal(s.title, "Full Text PDF");
  assert.equal(s.filename, "paper.pdf");
  const untitled = itemSummaryJson(jsonItem({ itemType: "attachment", title: "", filename: "paper.pdf" }));
  assert.ok(!("title" in untitled), "no title -> no title (the filename is not put there)");
});

test("itemSummaryJson: long abstracts are cut to 300 characters as abstractExcerpt and flagged", async () => {
  const { itemSummaryJson } = await freshImport({});
  const s = itemSummaryJson(jsonItem({ abstractNote: "x".repeat(400) }));
  assert.equal(s.abstractExcerpt.length, 300);
  assert.equal(s.abstractTruncated, true);
  assert.ok(!("abstractNote" in s), "a cut abstract doesn't carry Zotero's name for the whole one");
  const short = itemSummaryJson(jsonItem({ abstractNote: "short" }));
  assert.equal(short.abstractExcerpt, "short");
  assert.ok(!("abstractTruncated" in short));
});

test("itemAllJson: loops over everything — non-empty data fields in Zotero's order, all non-empty meta, no names listed", async () => {
  const { itemAllJson } = await freshImport({});
  const a = itemAllJson(jsonItem({ someFutureField: "new" }, { meta: { numChildren: 2, parsedDate: "2024", creatorSummary: "Lovelace", createdByUser: { id: 5, username: "anna", name: "Anna M" }, futureMeta: 1 } }));
  assert.deepEqual(Object.keys(a.data), ["title", "creators", "publicationTitle", "volume", "pages", "date", "DOI", "extra", "tags", "collections", "relations", "dateAdded", "dateModified", "someFutureField"]);
  assert.ok(!("issue" in a.data) && !("ISSN" in a.data) && !("abstractNote" in a.data), "empty fields are left out");
  assert.ok(!("key" in a.data) && !("version" in a.data) && !("itemType" in a.data), "key and itemType are in the head; version differs between the APIs");
  assert.equal(a.data.someFutureField, "new", "a field the code has never heard of still shows up");
  assert.deepEqual(a.data.creators, jsonItem().data.creators, "creators as Zotero gives them");
  assert.deepEqual(a.data.tags, [{ tag: "manual" }, { tag: "auto", type: 1 }], "tags as Zotero gives them, automatic ones with type 1");
  assert.ok(!("automaticTags" in a) && !("addedBy" in a) && !("fields" in a) && !("title" in a) && !("filename" in a));
  assert.deepEqual(a.meta.createdByUser, { id: "5", username: "anna", name: "Anna M" });
  assert.equal(a.meta.numChildren, 2, "numChildren comes from meta (it was read from data before and never shown)");
  assert.equal(a.meta.creatorSummary, "Lovelace");
  assert.equal(a.meta.futureMeta, 1);
});

test("itemFieldsJson: any names, resolved per item — computed, then data, then meta; null when empty; notInType when absent", async () => {
  const { itemFieldsJson } = await freshImport({});
  const f = itemFieldsJson(jsonItem(), ["volume", "issue", "ISBN", "numChildren", "creatorSummary", "createdByUser", "creators", "collections"]);
  assert.deepEqual(f.fields, {
    volume: "12",
    issue: null,
    numChildren: 2,
    createdByUser: { id: "5", username: "anna", name: "Anna M" },
    creators: jsonItem().data.creators,
    collections: ["COL1"],
  });
  assert.deepEqual(f.notInType, ["ISBN", "creatorSummary"]);
  assert.equal(f.title, "A Paper");
});

test("lookupProperty: data field before meta property; unknown -> not found", async () => {
  const { lookupProperty } = await freshImport({});
  const item = { data: { x: "data" }, meta: { x: "meta", y: 3 } };
  assert.deepEqual(lookupProperty(item, "x"), { found: true, value: "data" });
  assert.deepEqual(lookupProperty(item, "y"), { found: true, value: 3 });
  assert.deepEqual(lookupProperty(item, "z"), { found: false });
});

test("itemJson: fields win over detail; default detail is summary", async () => {
  const { itemJson } = await freshImport({});
  assert.ok("fields" in itemJson(jsonItem(), { detail: "all", fields: ["volume"] }));
  assert.ok(!("fields" in itemJson(jsonItem())) && !("data" in itemJson(jsonItem())));
  assert.ok("data" in itemJson(jsonItem(), { detail: "all" }));
});

test("normalizeFieldList: trims and de-duplicates; no fixed list of allowed names", async () => {
  const { normalizeFieldList } = await freshImport({});
  assert.equal(normalizeFieldList(undefined), null);
  assert.deepEqual(normalizeFieldList([" volume ", "volume", "anythingAtAll"]), ["volume", "anythingAtAll"]);
  assert.throws(() => normalizeFieldList([]), /non-empty list/);
  assert.throws(() => normalizeFieldList(["  "]), /at least one/);
});

test("missingFieldNotes: names found in no returned item are reported, with a capitalisation hint", async () => {
  const { missingFieldNotes } = await freshImport({});
  const items = [jsonItem()];
  assert.deepEqual(missingFieldNotes(["volume", "numChildren", "createdByUser"], items), []);
  const notes = missingFieldNotes(["doi", "nonsense"], items);
  assert.match(notes[0], /'doi'.*did you mean 'DOI'/);
  assert.match(notes[1], /'nonsense' exists in none of the returned items/);
  assert.deepEqual(missingFieldNotes(["x"], []), [], "no items -> nothing to say about names");
});

test("annotationJson: Zotero's names; page as 'p. <label>' or 'pos.\u00a0N', link with the annotation; absent values left out", async () => {
  const { annotationJson } = await freshImport({});
  const a = annotationJson({
    key: "AN1",
    data: { itemType: "annotation", annotationType: "highlight", annotationPageLabel: "345", annotationPosition: '{"pageIndex":11}', annotationText: "hi", annotationColor: "#ffd400", annotationComment: "" , tags: [] },
  });
  assert.deepEqual(a, { key: "AN1", annotationType: "highlight", page: "p.\u00a0345", annotationColor: "#ffd400", annotationText: "hi" });
  const first = annotationJson({ key: "AN0", data: { annotationType: "note", annotationPosition: '{"pageIndex":0}' } });
  assert.equal(first.page, "pos.\u00a01", "no label -> the place in the file, counted from 1 (position 0 isn't dropped)");
  const roman = annotationJson({ key: "AN2", data: { annotationPageLabel: "xiv", annotationPosition: '{"pageIndex":15}' } });
  assert.equal(roman.page, "p.\u00a0xiv");
  const appendix = annotationJson({ key: "AN3", data: { annotationPageLabel: "A-3", annotationPosition: '{"pageIndex":40}' } });
  assert.equal(appendix.page, "p.\u00a0A-3", "appendix numbering (ISO 7144)");
  const word = annotationJson({ key: "AN4", data: { annotationPageLabel: "Cover", annotationPosition: '{"pageIndex":0}' } });
  assert.equal(word.page, "pos.\u00a01", "a word is no page number");
  const linked = annotationJson(
    { key: "F57R3RMX", data: { annotationPageLabel: "1", annotationPosition: '{"pageIndex":1}' } },
    { library: { type: "groups", id: 6606399 }, attachmentKey: "LCRN49GQ" }
  );
  assert.deepEqual(linked, { key: "F57R3RMX", page: "p.\u00a01", link: "zotero://open-pdf/groups/6606399/items/LCRN49GQ?page=2&annotation=F57R3RMX" });
});

test("childJson: attachment and note children", async () => {
  const { childJson } = await freshImport({});
  assert.deepEqual(childJson({ key: "A", data: { itemType: "attachment", title: "PDF", contentType: "application/pdf", linkMode: "imported_url", filename: "x.pdf" } }), {
    key: "A", itemType: "attachment", title: "PDF", contentType: "application/pdf", filename: "x.pdf", linkMode: "imported_url",
  });
  assert.equal(childJson({ key: "N", data: { itemType: "note", note: "<p>Hello   <b>world</b></p>" } }).notePreview, "Hello world");
});

// ---------------------------------------------------------------------------
// getAccessibleLibraries — discovery + in-flight-promise caching fix
// ---------------------------------------------------------------------------

test("getAccessibleLibraries discovers My Library + groups from the Web API", async () => {
  const { getAccessibleLibraries } = await freshImport({
    ZOTERO_API_KEY: "testkey",
    ZOTERO_LOCAL: "false",
  });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 999 }) },
    {
      status: 200,
      body: JSON.stringify([{ id: 6606399, data: { name: "DarTwin" } }]),
    },
  ]);
  const libs = await getAccessibleLibraries();
  assert.deepEqual(libs, [
    { type: "users", id: "999", name: "My Library" },
    { type: "groups", id: "6606399", name: "DarTwin" },
  ]);
});

test("getAccessibleLibraries caches results — a second call makes no new requests", async () => {
  const { getAccessibleLibraries } = await freshImport({
    ZOTERO_API_KEY: "testkey",
    ZOTERO_LOCAL: "false",
  });
  let callCount = 0;
  globalThis.fetch = async (url) => {
    callCount++;
    if (url.includes("/keys/")) {
      return { ok: true, status: 200, text: async () => "", json: async () => ({ userID: 999 }) };
    }
    return { ok: true, status: 200, text: async () => "", json: async () => [] };
  };
  await getAccessibleLibraries();
  await getAccessibleLibraries();
  assert.equal(callCount, 2, "discovery should only hit the network once (2 requests), not twice more on the second call");
});

test("getAccessibleLibraries dedupes concurrent first calls into a single discovery", async () => {
  const { getAccessibleLibraries } = await freshImport({
    ZOTERO_API_KEY: "testkey",
    ZOTERO_LOCAL: "false",
  });
  let callCount = 0;
  globalThis.fetch = async (url) => {
    callCount++;
    if (url.includes("/keys/")) {
      return { ok: true, status: 200, text: async () => "", json: async () => ({ userID: 1 }) };
    }
    return { ok: true, status: 200, text: async () => "", json: async () => [] };
  };
  // Two "simultaneous" calls, as could happen if two tools race on startup.
  const [a, b] = await Promise.all([getAccessibleLibraries(), getAccessibleLibraries()]);
  assert.deepEqual(a, b);
  assert.equal(callCount, 2, "concurrent first calls must share one discovery, not trigger two");
});

test("getAccessibleLibraries in local mode: My Library (/users/0) and the groups from the local API's /users/0/groups, as in web mode", async () => {
  const { getAccessibleLibraries } = await freshImport({ ZOTERO_LOCAL: "true" });
  stubLocalGroups = false;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const body = [{ id: 6606399, data: { name: "DarTwin" } }];
    return { ok: true, status: 200, statusText: "", headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const libs = await getAccessibleLibraries();
  assert.deepEqual(libs, [{ type: "users", id: "0", name: "My Library" }, { type: "groups", id: "6606399", name: "DarTwin" }]);
  assert.deepEqual(urls, ["http://127.0.0.1:23119/api/users/0/groups"]);
  await getAccessibleLibraries();
  assert.equal(urls.length, 1, "asked once");
  stubLocalGroups = true;
});

// ---------------------------------------------------------------------------
// fetchAcrossLibraries — the core "correctness" fix: 404 skips to the next
// library, but any other error aborts immediately instead of being masked.
// ---------------------------------------------------------------------------

test("fetchAcrossLibraries skips a 404 and tries the next library", async () => {
  const { fetchAcrossLibraries } = await freshImport({
    ZOTERO_API_KEY: "testkey",
    ZOTERO_LOCAL: "false",
  });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) }, // /keys
    {
      status: 200,
      body: JSON.stringify([{ id: 2, data: { name: "GroupB" } }]),
    }, // /groups
    { status: 404, body: JSON.stringify({ message: "not found" }) }, // My Library: miss
    { status: 200, body: JSON.stringify({ key: "XYZ", data: { title: "Found it" } }) }, // GroupB: hit
  ]);
  const { data, library } = await fetchAcrossLibraries("/items/XYZ?format=json");
  assert.equal(data.key, "XYZ");
  assert.equal(library.name, "GroupB");
});

test("fetchAcrossLibraries aborts immediately on a non-404 error (e.g. bad key) instead of trying every library", async () => {
  const { fetchAcrossLibraries } = await freshImport({
    ZOTERO_API_KEY: "badkey",
    ZOTERO_LOCAL: "false",
  });
  let networkCalls = 0;
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) }, // /keys
    {
      status: 200,
      body: JSON.stringify([
        { id: 2, data: { name: "GroupB" } },
        { id: 3, data: { name: "GroupC" } },
      ]),
    }, // /groups
    () => {
      networkCalls++;
      return {
        ok: false,
        status: 403,
        statusText: "Forbidden",
        text: async () => JSON.stringify({ message: "Invalid key" }),
      };
    },
  ]);
  await assert.rejects(
    () => fetchAcrossLibraries("/items/XYZ?format=json"),
    (err) => {
      assert.equal(err.status, 403);
      return true;
    }
  );
  assert.equal(networkCalls, 1, "must not continue probing other libraries after a real (non-404) error");
});

test("fetchAcrossLibraries with an explicit library_id makes exactly one request, no discovery", async () => {
  const { fetchAcrossLibraries } = await freshImport({
    ZOTERO_API_KEY: "testkey",
    ZOTERO_LOCAL: "false",
  });
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    assert.ok(url.includes("/groups/6606399/items/XYZ"));
    return { ok: true, status: 200, text: async () => "", json: async () => ({ key: "XYZ" }) };
  };
  const { data, library } = await fetchAcrossLibraries("/items/XYZ?format=json", "group", "6606399");
  assert.equal(data.key, "XYZ");
  assert.equal(library.id, "6606399");
  assert.equal(calls, 1, "explicit library_id should skip discovery entirely");
});

test("fetchAcrossLibraries reports which libraries were checked when nothing matches", async () => {
  const { fetchAcrossLibraries } = await freshImport({
    ZOTERO_API_KEY: "testkey",
    ZOTERO_LOCAL: "false",
  });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([{ id: 2, data: { name: "GroupB" } }]) },
    { status: 404, body: "{}" },
    { status: 404, body: "{}" },
  ]);
  await assert.rejects(
    () => fetchAcrossLibraries("/items/NOPE?format=json"),
    (err) => {
      assert.ok(err.message.includes("My Library"));
      assert.ok(err.message.includes("GroupB"));
      return true;
    }
  );
});

test("fetchAcrossLibraries rejects an empty-string library_id instead of silently searching every library", async () => {
  const { fetchAcrossLibraries } = await freshImport({ ZOTERO_API_KEY: "testkey", ZOTERO_LOCAL: "false" });
  let networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls++;
    return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
  };
  await assert.rejects(
    () => fetchAcrossLibraries("/items/XYZ?format=json", undefined, ""),
    /library_id.*empty/
  );
  assert.equal(networkCalls, 0, "must fail fast, before making any network request");
});

test("fetchAcrossLibraries rejects library_type given without library_id", async () => {
  const { fetchAcrossLibraries } = await freshImport({ ZOTERO_API_KEY: "testkey", ZOTERO_LOCAL: "false" });
  let networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls++;
    return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
  };
  await assert.rejects(
    () => fetchAcrossLibraries("/items/XYZ?format=json", "group", undefined),
    /library_type.*without.*library_id/
  );
  assert.equal(networkCalls, 0);
});

// ---------------------------------------------------------------------------
// searchAcrossLibraries — the error-swallowing fix: real errors are surfaced
// in `errors`, not silently discarded as if there were simply no results.
// ---------------------------------------------------------------------------

test("searchAcrossLibraries merges results from every library and tags each with its source", async () => {
  const { searchAcrossLibraries } = await freshImport({
    ZOTERO_API_KEY: "testkey",
    ZOTERO_LOCAL: "false",
  });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([{ id: 2, data: { name: "GroupB" } }]) },
    { status: 200, body: JSON.stringify([{ key: "A1", data: { title: "From my library" } }]) },
    { status: 200, body: JSON.stringify([{ key: "B1", data: { title: "From group B" } }]) },
  ]);
  const { items, errors } = await searchAcrossLibraries("q=test");
  assert.equal(errors.length, 0);
  assert.equal(items.length, 2);
  assert.equal(items[0]._library.name, "My Library");
  assert.equal(items[1]._library.name, "GroupB");
});

test("searchAcrossLibraries surfaces a real error (e.g. expired key) instead of pretending there are no results", async () => {
  const { searchAcrossLibraries } = await freshImport({
    ZOTERO_API_KEY: "expiredkey",
    ZOTERO_LOCAL: "false",
  });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([{ id: 2, data: { name: "GroupB" } }]) },
    { status: 403, body: JSON.stringify({ message: "Invalid key" }) },
    { status: 403, body: JSON.stringify({ message: "Invalid key" }) },
  ]);
  const { items, errors } = await searchAcrossLibraries("q=test");
  assert.equal(items.length, 0);
  assert.equal(errors.length, 2);
  assert.ok(errors[0].includes("Invalid key"));
});

test("searchAcrossLibraries rejects an empty-string library_id instead of silently searching every library", async () => {
  const { searchAcrossLibraries } = await freshImport({ ZOTERO_API_KEY: "testkey", ZOTERO_LOCAL: "false" });
  let networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls++;
    return { ok: true, status: 200, text: async () => "", json: async () => [] };
  };
  await assert.rejects(() => searchAcrossLibraries("q=test", undefined, ""), /library_id.*empty/);
  assert.equal(networkCalls, 0);
});

// ---------------------------------------------------------------------------
// resolveFullText — the three-way disambiguation fix (content / no-index /
// exists-but-no-index / genuinely-not-found), instead of one misleading
// "not found" message covering every case.
// ---------------------------------------------------------------------------

test("resolveFullText: returns content when the index exists", async () => {
  const { resolveFullText } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([]) },
    { status: 200, body: JSON.stringify({ content: "the full text" }) },
  ]);
  const result = await resolveFullText("QRVTK22D");
  assert.equal(result.status, "content");
  assert.equal(result.content, "the full text");
});

test("resolveFullText: rejects a blank item_key before making any network call", async () => {
  const { resolveFullText } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  let networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls++;
    return { ok: true, status: 200, text: async () => "", json: async () => ({}) };
  };
  await assert.rejects(() => resolveFullText(""), /item_key.*empty/);
  await assert.rejects(() => resolveFullText("   "), /item_key.*empty/);
  assert.equal(networkCalls, 0);
});

test("resolveFullText: item exists but the fulltext response is empty -> 'no-index'", async () => {
  const { resolveFullText } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([]) },
    { status: 200, body: JSON.stringify({}) }, // no `content` field
  ]);
  const result = await resolveFullText("QRVTK22D");
  assert.equal(result.status, "no-index");
});

test("resolveFullText: 404 on /fulltext but item exists via /items -> 'exists-no-index' (the bug we fixed)", async () => {
  const { resolveFullText } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) }, // /keys
    { status: 200, body: JSON.stringify([]) }, // /groups
    { status: 404, body: "{}" }, // /fulltext -> 404
    { status: 200, body: JSON.stringify({ key: "QRVTK22D", data: {} }) }, // /items -> exists!
  ]);
  const result = await resolveFullText("QRVTK22D");
  assert.equal(result.status, "exists-no-index");
});

test("resolveFullText: 404 on both /fulltext and /items -> 'not-found'", async () => {
  const { resolveFullText } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([]) },
    { status: 404, body: "{}" }, // /fulltext
    { status: 404, body: "{}" }, // /items
  ]);
  const result = await resolveFullText("NOPE");
  assert.equal(result.status, "not-found");
  assert.ok(result.detail.includes("My Library"));
});

test("resolveFullText: a failed /fulltext request (not a 404) is thrown, never reported as a missing index", async () => {
  const { resolveFullText } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([]) },
    { status: 500, body: "Internal error" }, // /fulltext
    { status: 200, body: JSON.stringify({ key: "QRVTK22D", data: {} }) }, // /items would answer — must not be asked
  ]);
  await assert.rejects(() => resolveFullText("QRVTK22D"), (e) => e.status === 500);
});

test("resolveFullText: 404 on /fulltext, then a failed /items request -> thrown, never 'not-found'", async () => {
  const { resolveFullText } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([]) },
    { status: 404, body: "{}" }, // /fulltext
    { status: 403, body: "Forbidden" }, // /items
  ]);
  await assert.rejects(() => resolveFullText("QRVTK22D"), (e) => e.status === 403);
});

test("resolveFullText: a network failure is thrown with its own message", async () => {
  const { resolveFullText } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  };
  await assert.rejects(() => resolveFullText("QRVTK22D", "group", "6606399"), (e) => !/does not exist|no full-text index/i.test(e.message));
});

test("formatFullTextResult produces a distinct, informative message for each status", async () => {
  const { formatFullTextResult } = await freshImport({});
  const lib = { type: "groups", id: "1", name: "DarTwin" };
  assert.ok(formatFullTextResult({ status: "content", content: "hi" }, "K").endsWith("hi"));
  assert.ok(formatFullTextResult({ status: "no-index", library: lib }, "K").includes("DarTwin"));
  assert.ok(formatFullTextResult({ status: "exists-no-index", library: lib }, "K").includes("exists in library"));
  assert.ok(formatFullTextResult({ status: "not-found", detail: "xyz" }, "K123").includes("K123"));
});

// ---------------------------------------------------------------------------
// indexingStatusLine — always reports indexing completeness (not just on a
// detected shortfall), because the API sometimes omits indexedPages/totalPages
// and indexedChars/totalChars entirely. Confirmed live against NASA/SP-2016-
// 6105-SUPPL Vol. 1 (a ~380+ page document): item_fulltext returned 248,610
// characters cut off mid-sentence, with NO indexing fields in the response at
// all — the old truncationWarning() silently returned null in that case,
// indistinguishable from "verified complete". indexingStatusLine surfaces
// that gap explicitly instead of staying silent.
// ---------------------------------------------------------------------------

test("indexingStatusLine: flags a partially indexed PDF (indexedPages < totalPages)", async () => {
  const { indexingStatusLine } = await freshImport({});
  const line = indexingStatusLine({ indexedPages: 100, totalPages: 143 });
  assert.ok(line.startsWith("⚠️"));
  assert.ok(line.includes("100"));
  assert.ok(line.includes("143"));
});

test("indexingStatusLine: flags a partially indexed text document (indexedChars < totalChars)", async () => {
  const { indexingStatusLine } = await freshImport({});
  const line = indexingStatusLine({ indexedChars: 500000, totalChars: 812345 });
  assert.ok(line.startsWith("⚠️"));
  assert.ok(line.includes("500000"));
  assert.ok(line.includes("812345"));
});

test("indexingStatusLine: confirms completeness (ℹ️, not ⚠️) when indexed === total", async () => {
  const { indexingStatusLine } = await freshImport({});
  const pagesLine = indexingStatusLine({ indexedPages: 7, totalPages: 7 });
  assert.ok(pagesLine.startsWith("ℹ️"));
  assert.ok(pagesLine.includes("7"));
  const charsLine = indexingStatusLine({ indexedChars: 200, totalChars: 200 });
  assert.ok(charsLine.startsWith("ℹ️"));
});

test("indexingStatusLine: flags UNKNOWN completeness (ℹ️) when Zotero reports no indexing fields at all — the real-world gap found via the NASA SP-2016-6105-SUPPL test", async () => {
  const { indexingStatusLine } = await freshImport({});
  const line = indexingStatusLine({});
  assert.ok(line.startsWith("ℹ️"));
  assert.ok(line.toLowerCase().includes("did not report"));
});

test("indexingStatusLine: prefers page fields over char fields when (implausibly) both are present", async () => {
  const { indexingStatusLine } = await freshImport({});
  const line = indexingStatusLine({ indexedPages: 5, totalPages: 5, indexedChars: 10, totalChars: 20 });
  assert.ok(line.includes("pages"));
  assert.ok(!line.includes("characters"));
});

// ---------------------------------------------------------------------------
// Schema-level validation — exercises the ACTUAL Zod inputSchema objects the
// server hands to the MCP SDK (exported as `toolSchemas` by index.js), not
// just the JS-level helper functions above. This is what the SDK runs before
// a tool handler is ever invoked, so it's the layer that should catch wrong
// JS *types* (e.g. a number where a string was expected) — the JS-level
// helpers above exist for *semantic* checks (blank, cross-field pairing)
// that a flat, single-field Zod schema can't express on its own.
//
// Read through toolSchema() below — our own export, not the SDK's private
// `_registeredTools` field. That the SDK really registered each tool with
// these fields is checked separately, via the public MCP client (listTools).
// ---------------------------------------------------------------------------

function toolSchema(mod, name) {
  const schema = mod.toolSchemas && mod.toolSchemas[name];
  if (!schema) {
    throw new Error(
      `No input schema for tool '${name}' in toolSchemas — was it registered via defineTool() in index.js?`
    );
  }
  return schema;
}

test("search_items schema: query rejects empty and whitespace-only strings", async () => {
  const mod = await freshImport({});
  const querySchema = toolSchema(mod, "search_items").query;
  assert.throws(() => querySchema.parse(""));
  assert.throws(() => querySchema.parse("   "));
});

test("search_items schema: query trims valid input", async () => {
  const mod = await freshImport({});
  const querySchema = toolSchema(mod, "search_items").query;
  assert.equal(querySchema.parse("  Digital Twin  "), "Digital Twin");
});

test("search_items schema: query rejects a non-string type (e.g. a number)", async () => {
  const mod = await freshImport({});
  const querySchema = toolSchema(mod, "search_items").query;
  assert.throws(() => querySchema.parse(123), /Expected string/);
});

test("search_items schema: limit rejects 0, negative, and non-integer values", async () => {
  const mod = await freshImport({});
  const limitSchema = toolSchema(mod, "search_items").limit;
  assert.throws(() => limitSchema.parse(0));
  assert.throws(() => limitSchema.parse(-5));
  assert.throws(() => limitSchema.parse(2.5));
});

test("search_items schema: limit accepts a valid positive integer, and is optional", async () => {
  const mod = await freshImport({});
  const limitSchema = toolSchema(mod, "search_items").limit;
  assert.equal(limitSchema.parse(5), 5);
  assert.equal(limitSchema.parse(undefined), undefined);
});

test("search_items schema: limit rejects a non-number type (e.g. a numeric string)", async () => {
  const mod = await freshImport({});
  const limitSchema = toolSchema(mod, "search_items").limit;
  assert.throws(() => limitSchema.parse("5"), /Expected number/);
});

test("search_items schema: tag trims but stays optional (blank tag is a schema-valid, app-level 'no filter' case)", async () => {
  const mod = await freshImport({});
  const tagSchema = toolSchema(mod, "search_items").tag;
  assert.equal(tagSchema.parse(undefined), undefined);
  assert.equal(tagSchema.parse("  digital twin  "), "digital twin");
  assert.equal(tagSchema.parse("   "), ""); // schema-valid; resolveSearchTag() turns this into "no filter"
});

test("item_metadata / item_fulltext / get_children schema: item_key rejects blank, trims valid input", async () => {
  const mod = await freshImport({});
  for (const tool of ["item_metadata", "item_fulltext", "get_children"]) {
    const schema = toolSchema(mod, tool).item_key;
    assert.throws(() => schema.parse(""), `${tool}.item_key should reject ""`);
    assert.throws(() => schema.parse("   "), `${tool}.item_key should reject whitespace-only`);
    assert.equal(schema.parse("  QRVTK22D  "), "QRVTK22D", `${tool}.item_key should trim valid input`);
  }
});

test("get_annotations schema: attachment_key rejects blank, trims valid input", async () => {
  const mod = await freshImport({});
  const schema = toolSchema(mod, "get_annotations").attachment_key;
  assert.throws(() => schema.parse(""));
  assert.throws(() => schema.parse("   "));
  assert.equal(schema.parse("  725KSLRB  "), "725KSLRB");
});

test("resolveFullText: carries indexedPages/totalPages through on a 'content' result", async () => {
  const { resolveFullText } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([]) },
    {
      status: 200,
      body: JSON.stringify({ content: "excerpt of a long PDF...", indexedPages: 100, totalPages: 143 }),
    },
  ]);
  const result = await resolveFullText("RK55W6H8");
  assert.equal(result.status, "content");
  assert.equal(result.indexedPages, 100);
  assert.equal(result.totalPages, 143);
});

test("resolveFullText: content result with no indexing fields reported by the API (real case: NASA/SP-2016-6105-SUPPL)", async () => {
  const { resolveFullText } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([]) },
    { status: 200, body: JSON.stringify({ content: "a long excerpt with no metadata fields" }) },
  ]);
  const result = await resolveFullText("I5KWNF2L");
  assert.equal(result.status, "content");
  assert.equal(result.indexedPages, undefined);
  assert.equal(result.totalPages, undefined);
});

test("formatFullTextResult prepends a ⚠️ warning when a source was only partially indexed", async () => {
  const { formatFullTextResult } = await freshImport({});
  const text = formatFullTextResult(
    { status: "content", content: "some excerpt", indexedPages: 100, totalPages: 143 },
    "K"
  );
  assert.ok(text.startsWith("⚠️"));
  assert.ok(text.includes("100"));
  assert.ok(text.includes("143"));
  assert.ok(text.endsWith("some excerpt"));
});

test("formatFullTextResult prepends an ℹ️ confirmation (not a false ⚠️) when fully indexed", async () => {
  const { formatFullTextResult } = await freshImport({});
  const text = formatFullTextResult(
    { status: "content", content: "full text here", indexedPages: 7, totalPages: 7 },
    "K"
  );
  assert.ok(text.startsWith("ℹ️"));
  assert.ok(!text.startsWith("⚠️"));
  assert.ok(text.endsWith("full text here"));
});

test("formatFullTextResult opens with a ⚠️ warning, not 'Fully indexed', when the index text is garbled", async () => {
  const { formatFullTextResult } = await freshImport({});
  // glyph ids passed through (ACUV7ZMC): "'LJLWDO 7ZLQ" = "Digital Twin"
  const garbled = Array(60).fill("'LJLWDO 7ZLQ :RUNVKRS $UFKLWHFWXUH 'HVLJQ %DVHG RQ 8$) 7KH GLJLWDO WZLQ ZRUNVKRS LV DQ LPSRUWDQW VFHQH").join(" ");
  const text = formatFullTextResult({ status: "content", content: garbled, indexedPages: 7, totalPages: 7 }, "K");
  assert.ok(text.startsWith("⚠️"), text.slice(0, 80));
  assert.ok(text.includes("Fully indexed: 7 of 7 pages"));
  assert.ok(text.includes("Pass 'query' or 'outline'"));
  assert.ok(text.endsWith(garbled));
  // readable text keeps the plain status line
  const plain = Array(60).fill("The digital twin workshop is an important scene of intelligent manufacturing in the future").join(" ");
  assert.ok(formatFullTextResult({ status: "content", content: plain, indexedPages: 7, totalPages: 7 }, "K").startsWith("ℹ️ Fully indexed"));
});

test("formatFullTextResult prepends an ℹ️ unknown-completeness notice when no indexing fields are present at all", async () => {
  const { formatFullTextResult } = await freshImport({});
  const text = formatFullTextResult({ status: "content", content: "248610 chars, cuts off mid-sentence" }, "K");
  assert.ok(text.startsWith("ℹ️"));
  assert.ok(text.toLowerCase().includes("did not report"));
  assert.ok(text.endsWith("248610 chars, cuts off mid-sentence"));
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Library-wide index coverage audit — classifyIndexCompleteness,
// fetchIndexableAttachments, resolveTargetLibraries, auditOneLibrary,
// auditIndexCoverage, formatCoverageReport. Addresses the bigger risk
// directly: a document missing from search results entirely because its
// matching text falls outside what's indexed (the free coverageNotCheckedReminder
// only names this risk; this is what actually verifies it, on request).
// ---------------------------------------------------------------------------

test("classifyIndexCompleteness: no content at all -> no-index", async () => {
  const { classifyIndexCompleteness } = await freshImport({});
  assert.deepEqual(classifyIndexCompleteness({}), { status: "no-index", pct: null });
  assert.deepEqual(classifyIndexCompleteness({ content: "" }), { status: "no-index", pct: null });
});

test("classifyIndexCompleteness: pages - partial", async () => {
  const { classifyIndexCompleteness } = await freshImport({});
  const r = classifyIndexCompleteness({ content: "x", indexedPages: 100, totalPages: 383 });
  assert.equal(r.status, "partial");
  assert.equal(r.pct, 26); // round(100/383*100) = 26
  assert.equal(r.indexed, 100);
  assert.equal(r.total, 383);
  assert.equal(r.unit, "pages");
});

test("classifyIndexCompleteness: pages - full", async () => {
  const { classifyIndexCompleteness } = await freshImport({});
  const r = classifyIndexCompleteness({ content: "x", indexedPages: 7, totalPages: 7 });
  assert.equal(r.status, "full");
  assert.equal(r.pct, 100);
});

test("classifyIndexCompleteness: chars - partial and full", async () => {
  const { classifyIndexCompleteness } = await freshImport({});
  const partial = classifyIndexCompleteness({ content: "x", indexedChars: 500000, totalChars: 1000000 });
  assert.equal(partial.status, "partial");
  assert.equal(partial.pct, 50);
  assert.equal(partial.unit, "characters");

  const full = classifyIndexCompleteness({ content: "x", indexedChars: 200, totalChars: 200 });
  assert.equal(full.status, "full");
  assert.equal(full.pct, 100);
});

test("classifyIndexCompleteness: content present but no extent fields -> unknown-extent", async () => {
  const { classifyIndexCompleteness } = await freshImport({});
  const r = classifyIndexCompleteness({ content: "some text" });
  assert.equal(r.status, "unknown-extent");
  assert.equal(r.pct, null);
});

test("classifyIndexCompleteness: prefers pages over chars when both are (implausibly) present", async () => {
  const { classifyIndexCompleteness } = await freshImport({});
  const r = classifyIndexCompleteness({ content: "x", indexedPages: 5, totalPages: 5, indexedChars: 10, totalChars: 20 });
  assert.equal(r.unit, "pages");
});

test("fetchIndexableAttachments: includes PDF, HTML snapshot, and plain text; excludes non-indexable types, across pagination", async () => {
  const { fetchIndexableAttachments } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const page1 = [
    { key: "P1", data: { itemType: "attachment", contentType: "application/pdf" } },
    { key: "H1", data: { itemType: "attachment", contentType: "text/html" } }, // HTML snapshot — must be included
    { key: "T1", data: { itemType: "attachment", contentType: "text/plain" } }, // plain text — must be included
    { key: "IMG1", data: { itemType: "attachment", contentType: "image/jpeg" } }, // not indexable — must be excluded
    { key: "NOCT", data: { itemType: "attachment" } }, // no contentType at all — must be excluded
    ...Array.from({ length: 95 }, (_, i) => ({ key: `PAD${i}`, data: { itemType: "attachment", contentType: "image/png" } })),
  ];
  const page2 = [{ key: "P2", data: { itemType: "attachment", contentType: "application/pdf" } }];
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify(page1) },
    { status: 200, body: JSON.stringify(page2) },
  ]);
  const found = await fetchIndexableAttachments("groups", "6606399");
  const keys = found.map((f) => f.key).sort();
  assert.deepEqual(keys, ["H1", "P1", "P2", "T1"]);
});

test("fetchIndexableAttachments: stops after a single short page (no unnecessary extra request)", async () => {
  const { fetchIndexableAttachments } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => [{ key: "X1", data: { itemType: "attachment", contentType: "application/pdf" } }],
    };
  };
  const found = await fetchIndexableAttachments("users", "123");
  assert.equal(found.length, 1);
  assert.equal(calls, 1, "a page shorter than the page size should not trigger another request");
});

test("resolveTargetLibraries: pinned library_id returns just that one, without calling getAccessibleLibraries", async () => {
  const { resolveTargetLibraries } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new Error("should not be called for a pinned library_id");
  };
  const libs = await resolveTargetLibraries("group", "6606399");
  assert.equal(libs.length, 1);
  assert.equal(libs[0].type, "groups");
  assert.equal(libs[0].id, "6606399");
  assert.equal(calls, 0);
});

test("resolveTargetLibraries: no library_id returns every accessible library", async () => {
  const { resolveTargetLibraries } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 42 }) },
    { status: 200, body: JSON.stringify([{ id: 99, data: { name: "GroupX" } }]) },
  ]);
  const libs = await resolveTargetLibraries(undefined, undefined);
  assert.equal(libs.length, 2);
  assert.equal(libs[0].name, "My Library");
  assert.equal(libs[1].name, "GroupX");
});

test("resolveTargetLibraries: rejects blank library_id (reuses validateLibraryParams)", async () => {
  const { resolveTargetLibraries } = await freshImport({});
  await assert.rejects(() => resolveTargetLibraries(undefined, ""), /library_id.*empty/);
});

test("auditOneLibrary: classifies each PDF, treats a 404 fulltext as no-index, and records other errors without aborting", async () => {
  const { auditOneLibrary } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "1", name: "DarTwin" };
  globalThis.fetch = fakeFetchQueue([
    // /items?itemType=attachment... — one page, 3 PDFs
    {
      status: 200,
      body: JSON.stringify([
        { key: "P1", data: { itemType: "attachment", contentType: "application/pdf", title: "Fully indexed doc" } },
        { key: "P2", data: { itemType: "attachment", contentType: "application/pdf", title: "Never indexed doc" } },
        { key: "P3", data: { itemType: "attachment", contentType: "application/pdf", title: "Errored doc" } },
      ]),
    },
    // P1 fulltext: fully indexed
    { status: 200, body: JSON.stringify({ content: "x", indexedPages: 10, totalPages: 10 }) },
    // P2 fulltext: 404 -> no-index
    { status: 404, body: "{}" },
    // P3 fulltext: some other error (e.g. 500)
    { status: 500, body: "{}" },
  ]);
  const { library, results } = await auditOneLibrary(lib);
  assert.equal(library, lib);
  assert.equal(results.length, 3);
  assert.equal(results[0].status, "full");
  assert.equal(results[1].status, "no-index");
  assert.equal(results[2].status, "error");
});

test("auditOneLibrary: stops at the first partial finding by default, leaving later attachments unchecked", async () => {
  const { auditOneLibrary } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "1", name: "DarTwin" };
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    if (url.includes("/items?")) {
      return {
        ok: true,
        status: 200,
        text: async () => "",
        json: async () => [
          { key: "P1", data: { itemType: "attachment", contentType: "application/pdf", title: "Fine doc" } },
          { key: "P2", data: { itemType: "attachment", contentType: "application/pdf", title: "Partial doc" } },
          { key: "P3", data: { itemType: "attachment", contentType: "application/pdf", title: "Never reached" } },
        ],
      };
    }
    if (url.includes("P1/fulltext")) {
      return { ok: true, status: 200, text: async () => "", json: async () => ({ content: "x", indexedPages: 10, totalPages: 10 }) };
    }
    if (url.includes("P2/fulltext")) {
      return { ok: true, status: 200, text: async () => "", json: async () => ({ content: "x", indexedPages: 5, totalPages: 10 }) };
    }
    throw new Error("P3 should never be checked — auditOneLibrary should have stopped at P2");
  };
  const result = await auditOneLibrary(lib); // stopAtFirstPartial defaults to true
  assert.equal(result.stoppedEarly, true);
  assert.equal(result.totalAttachments, 3);
  assert.equal(result.results.length, 2, "only P1 and P2 should have been checked");
  assert.equal(result.results[1].status, "partial");
});

test("auditOneLibrary: stopAtFirstPartial: false checks everything, matching prior exhaustive behavior", async () => {
  const { auditOneLibrary } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "1", name: "DarTwin" };
  globalThis.fetch = fakeFetchQueue([
    {
      status: 200,
      body: JSON.stringify([
        { key: "P1", data: { itemType: "attachment", contentType: "application/pdf", title: "Fully indexed doc" } },
        { key: "P2", data: { itemType: "attachment", contentType: "application/pdf", title: "Never indexed doc" } },
        { key: "P3", data: { itemType: "attachment", contentType: "application/pdf", title: "Errored doc" } },
      ]),
    },
    { status: 200, body: JSON.stringify({ content: "x", indexedPages: 10, totalPages: 10 }) },
    { status: 404, body: "{}" },
    { status: 500, body: "{}" },
  ]);
  const { library, results, stoppedEarly } = await auditOneLibrary(lib, { stopAtFirstPartial: false });
  assert.equal(library, lib);
  assert.equal(stoppedEarly, false);
  assert.equal(results.length, 3);
  assert.equal(results[0].status, "full");
  assert.equal(results[1].status, "no-index");
  assert.equal(results[2].status, "error");
});

test("auditIndexCoverage: stops checking further libraries once one reports a partial finding (default behavior)", async () => {
  const { auditIndexCoverage } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([{ id: 99, data: { name: "GroupX" } }]) }, // 2 libraries total
    // "My Library": one PDF, partially indexed -> should trigger stop here
    { status: 200, body: JSON.stringify([{ key: "P1", data: { itemType: "attachment", contentType: "application/pdf", title: "Doc" } }]) },
    { status: 200, body: JSON.stringify({ content: "x", indexedPages: 3, totalPages: 10 }) },
    // NOTE: no further mocked responses — if GroupX gets queried at all, fakeFetchQueue throws
  ]);
  const result = await auditIndexCoverage(undefined, undefined);
  assert.equal(result.stoppedEarly, true);
  assert.equal(result.libraries.length, 1, "should stop after the first library, never reaching GroupX");
  assert.equal(result.librariesSkipped, 1);
});

test("auditIndexCoverage: audits each resolved library independently when stopAtFirstPartial is false", async () => {
  const { auditIndexCoverage } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify({ userID: 1 }) },
    { status: 200, body: JSON.stringify([]) }, // no groups -> just "My Library"
    { status: 200, body: JSON.stringify([{ key: "P1", data: { itemType: "attachment", contentType: "application/pdf", title: "Doc" } }]) },
    { status: 200, body: JSON.stringify({ content: "x", indexedPages: 5, totalPages: 10 }) },
  ]);
  const result = await auditIndexCoverage(undefined, undefined, { stopAtFirstPartial: false });
  assert.equal(result.stoppedEarly, false);
  assert.equal(result.librariesSkipped, 0);
  assert.equal(result.libraries.length, 1);
  assert.equal(result.libraries[0].results[0].status, "partial");
  assert.equal(result.libraries[0].results[0].pct, 50);
});

test("formatCoverageReport: summarizes counts per category and lists worst-indexed items sorted ascending by %", async () => {
  const { formatCoverageReport } = await freshImport({});
  const auditResult = {
    stoppedEarly: false,
    librariesSkipped: 0,
    libraries: [
      {
        library: { type: "groups", id: "1", name: "DarTwin" },
        stoppedEarly: false,
        totalAttachments: 5,
        results: [
          { key: "A", title: "Full doc", status: "full", pct: 100 },
          { key: "B", title: "Half doc", status: "partial", pct: 50, indexed: 50, total: 100, unit: "pages" },
          { key: "C", title: "Barely indexed doc", status: "partial", pct: 10, indexed: 10, total: 100, unit: "pages" },
          { key: "D", title: "Never indexed", status: "no-index", pct: null },
          { key: "E", title: "Unclear", status: "unknown-extent", pct: null },
        ],
      },
    ],
  };
  const text = formatCoverageReport(auditResult);
  assert.ok(text.includes("DarTwin"));
  assert.ok(text.includes("Indexable attachments checked: 5"));
  assert.ok(text.includes("Fully indexed: 1"));
  assert.ok(text.includes("Partially indexed: 2"));
  assert.ok(text.includes("No full-text index at all: 1"));
  assert.ok(text.includes("Unknown extent"));
  // Worst (10%) should be listed before the 50% one.
  const idxC = text.indexOf("Barely indexed doc");
  const idxB = text.indexOf("Half doc");
  assert.ok(idxC > -1 && idxB > -1 && idxC < idxB, "10% item should be listed before the 50% item");
});

test("formatCoverageReport: caps the worst-indexed list at 20 and notes how many more exist", async () => {
  const { formatCoverageReport } = await freshImport({});
  const manyPartial = Array.from({ length: 25 }, (_, i) => ({
    key: `K${i}`,
    title: `Doc ${i}`,
    status: "partial",
    pct: i,
    indexed: i,
    total: 100,
    unit: "pages",
  }));
  const auditResult = {
    stoppedEarly: false,
    librariesSkipped: 0,
    libraries: [{ library: { type: "groups", id: "1", name: "Lib" }, stoppedEarly: false, totalAttachments: 25, results: manyPartial }],
  };
  const text = formatCoverageReport(auditResult);
  assert.ok(text.includes("...and 5 more partially-indexed item(s) not shown."));
});

test("formatCoverageReport: lists no-index items by name and key, not just a count", async () => {
  const { formatCoverageReport } = await freshImport({});
  const auditResult = {
    stoppedEarly: false,
    librariesSkipped: 0,
    libraries: [
      {
        library: { type: "groups", id: "1", name: "DarTwin" },
        stoppedEarly: false,
        totalAttachments: 2,
        results: [
          { key: "N1", title: "Scanned report with no OCR layer", status: "no-index", pct: null },
          { key: "N2", title: "Never processed file", status: "no-index", pct: null },
        ],
      },
    ],
  };
  const text = formatCoverageReport(auditResult);
  assert.ok(text.includes("No full-text index at all:"));
  assert.ok(text.includes("Scanned report with no OCR layer (N1)"));
  assert.ok(text.includes("Never processed file (N2)"));
});

test("formatCoverageReport: caps the no-index list at 20 and notes how many more exist", async () => {
  const { formatCoverageReport } = await freshImport({});
  const manyNoIndex = Array.from({ length: 22 }, (_, i) => ({
    key: `N${i}`,
    title: `Unindexed doc ${i}`,
    status: "no-index",
    pct: null,
  }));
  const auditResult = {
    stoppedEarly: false,
    librariesSkipped: 0,
    libraries: [{ library: { type: "groups", id: "1", name: "Lib" }, stoppedEarly: false, totalAttachments: 22, results: manyNoIndex }],
  };
  const text = formatCoverageReport(auditResult);
  assert.ok(text.includes("...and 2 more not shown."));
});

test("formatCoverageReport: shows the stopped-early note and the fix instructions when the audit stopped early", async () => {
  const { formatCoverageReport } = await freshImport({});
  const auditResult = {
    stoppedEarly: true,
    librariesSkipped: 1,
    libraries: [
      {
        library: { type: "groups", id: "1", name: "DarTwin" },
        stoppedEarly: true,
        totalAttachments: 40,
        results: [
          { key: "A", title: "Fine", status: "full", pct: 100 },
          { key: "B", title: "The one that stopped it", status: "partial", pct: 26, indexed: 100, total: 383, unit: "pages" },
        ],
      },
    ],
  };
  const text = formatCoverageReport(auditResult);
  assert.ok(text.includes("Stopped early"));
  assert.ok(text.includes("checking 2 of 40"));
  assert.ok(text.toLowerCase().includes("raise the full-text indexing limit"));
  assert.ok(text.includes("1 further library was not"));
});

test("coverageNotCheckedReminder: only fires for qmode 'everything'", async () => {
  const { coverageNotCheckedReminder } = await freshImport({});
  assert.equal(coverageNotCheckedReminder("titleCreatorYear"), "");
  assert.equal(coverageNotCheckedReminder(undefined), "");
  const note = coverageNotCheckedReminder("everything");
  assert.ok(note.includes("check_library_coverage"));
});

test("search_items schema: stop_at_first_partial is an optional boolean", async () => {
  const mod = await freshImport({});
  const schema = toolSchema(mod, "search_items").stop_at_first_partial;
  assert.equal(schema.parse(true), true);
  assert.equal(schema.parse(false), false);
  assert.equal(schema.parse(undefined), undefined);
});

test("audit_index_coverage tool schema includes stop_at_first_partial", async () => {
  const mod = await freshImport({});
  const schema = toolSchema(mod, "audit_index_coverage").stop_at_first_partial;
  assert.ok(schema);
  assert.equal(schema.parse(false), false);
});

test("search_items schema: check_library_coverage is an optional boolean", async () => {
  const mod = await freshImport({});
  const schema = toolSchema(mod, "search_items").check_library_coverage;
  assert.equal(schema.parse(true), true);
  assert.equal(schema.parse(false), false);
  assert.equal(schema.parse(undefined), undefined);
  assert.throws(() => schema.parse("true"), /Expected boolean/);
});

test("audit_index_coverage tool is registered with library scoping params", async () => {
  const mod = await freshImport({});
  const schema = toolSchema(mod, "audit_index_coverage");
  assert.ok(schema.library_type);
  assert.ok(schema.library_id);
});

// ---------------------------------------------------------------------------
// Case 1 — findItemsWithoutAttachmentsInLibrary / findItemsWithoutAttachments.
// The cheapest of the three checks: Zotero's /items/top listing already
// includes meta.numChildren per item, so most items need zero extra
// requests. Only items with numChildren > 0 need a follow-up children check,
// since numChildren counts notes too.
// ---------------------------------------------------------------------------

test("findItemsWithoutAttachmentsInLibrary: numChildren === 0 is flagged with no extra request", async () => {
  const { findItemsWithoutAttachmentsInLibrary } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "1", name: "DarTwin" };
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => [{ key: "A1", data: { itemType: "journalArticle", title: "No file" }, meta: { numChildren: 0 } }],
    };
  };
  const result = await findItemsWithoutAttachmentsInLibrary(lib);
  assert.equal(result.length, 1);
  assert.equal(result[0].key, "A1");
  assert.equal(calls, 1, "no follow-up request needed when numChildren is already 0");
});

test("findItemsWithoutAttachmentsInLibrary: numChildren > 0 with only a note (no attachment) is still flagged", async () => {
  const { findItemsWithoutAttachmentsInLibrary } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "1", name: "DarTwin" };
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify([{ key: "A2", data: { itemType: "journalArticle", title: "Note only" }, meta: { numChildren: 1 } }]) },
    { status: 200, body: JSON.stringify([{ key: "N1", data: { itemType: "note" } }]) }, // children: just a note
  ]);
  const result = await findItemsWithoutAttachmentsInLibrary(lib);
  assert.equal(result.length, 1);
  assert.equal(result[0].key, "A2");
});

test("findItemsWithoutAttachmentsInLibrary: numChildren > 0 with an actual attachment is correctly excluded", async () => {
  const { findItemsWithoutAttachmentsInLibrary } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "1", name: "DarTwin" };
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify([{ key: "A3", data: { itemType: "journalArticle", title: "Has PDF" }, meta: { numChildren: 1 } }]) },
    { status: 200, body: JSON.stringify([{ key: "P1", data: { itemType: "attachment", contentType: "application/pdf" } }]) },
  ]);
  const result = await findItemsWithoutAttachmentsInLibrary(lib);
  assert.equal(result.length, 0);
});

test("findItemsWithoutAttachmentsInLibrary: skips standalone attachment/note top-level items themselves", async () => {
  const { findItemsWithoutAttachmentsInLibrary } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "1", name: "DarTwin" };
  globalThis.fetch = fakeFetchQueue([
    {
      status: 200,
      body: JSON.stringify([
        { key: "ATT1", data: { itemType: "attachment" }, meta: { numChildren: 0 } },
        { key: "NOTE1", data: { itemType: "note" }, meta: { numChildren: 0 } },
      ]),
    },
  ]);
  const result = await findItemsWithoutAttachmentsInLibrary(lib);
  assert.equal(result.length, 0);
});

test("findItemsWithoutAttachments: resolves target libraries the same way as the rest of the file (pinned vs. all)", async () => {
  const { findItemsWithoutAttachments } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new Error("should not be called for a pinned library_id");
  };
  globalThis.fetch = fakeFetchQueue([{ status: 200, body: JSON.stringify([]) }]);
  const libraries = await findItemsWithoutAttachments("group", "6606399");
  assert.equal(libraries.length, 1);
  assert.equal(libraries[0].library.id, "6606399");
  assert.deepEqual(libraries[0].items, []);
});

// ---------------------------------------------------------------------------
// Cases 2 & 3 combined — filterUnindexed/filterPartiallyIndexed are plain
// synchronous filters over an already-fetched auditIndexCoverage result, not
// separate self-fetching functions, so deriving both never doubles the scan.
// ---------------------------------------------------------------------------

test("filterUnindexed / filterPartiallyIndexed: both derived from ONE auditIndexCoverage call, no second fetch", async () => {
  const { auditIndexCoverage, filterUnindexed, filterPartiallyIndexed } = await freshImport({
    ZOTERO_API_KEY: "k",
    ZOTERO_LOCAL: "false",
  });
  globalThis.fetch = fakeFetchQueue([
    {
      status: 200,
      body: JSON.stringify([
        { key: "P1", data: { itemType: "attachment", contentType: "application/pdf", title: "Full" } },
        { key: "P2", data: { itemType: "attachment", contentType: "application/pdf", title: "Never indexed" } },
        { key: "P3", data: { itemType: "attachment", contentType: "application/pdf", title: "Half done" } },
      ]),
    },
    { status: 200, body: JSON.stringify({ content: "x", indexedPages: 5, totalPages: 5 }) },
    { status: 404, body: "{}" },
    { status: 200, body: JSON.stringify({ content: "x", indexedPages: 2, totalPages: 10 }) },
  ]);
  // stopAtFirstPartial: false so all three get classified in this one pass
  const audit = await auditIndexCoverage("group", "6606399", { stopAtFirstPartial: false });

  const unindexed = filterUnindexed(audit);
  assert.equal(unindexed[0].items.length, 1);
  assert.equal(unindexed[0].items[0].key, "P2");

  const partial = filterPartiallyIndexed(audit);
  assert.equal(partial[0].items.length, 1);
  assert.equal(partial[0].items[0].key, "P3");
  // No further fetch calls were queued beyond the 4 above — fakeFetchQueue
  // would have thrown if either filter function had triggered a new request.
});

// ---------------------------------------------------------------------------
// The wrapper — auditLibraryCompleteness / formatCompletenessReport
// ---------------------------------------------------------------------------

test("auditLibraryCompleteness: all three checks run by default", async () => {
  const { auditLibraryCompleteness } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    // findItemsWithoutAttachments: /items/top
    { status: 200, body: JSON.stringify([{ key: "A1", data: { itemType: "journalArticle", title: "No file" }, meta: { numChildren: 0 } }]) },
    // auditIndexCoverage: /items?itemType=attachment
    { status: 200, body: JSON.stringify([{ key: "P1", data: { itemType: "attachment", contentType: "application/pdf", title: "Doc" } }]) },
    { status: 200, body: JSON.stringify({ content: "x", indexedPages: 5, totalPages: 10 }) },
  ]);
  const result = await auditLibraryCompleteness("group", "6606399");
  assert.ok(result.noAttachment, "case 1 should have run");
  assert.equal(result.noAttachment[0].items.length, 1);
  assert.ok(result.indexAudit, "cases 2+3 should have run");
  assert.equal(result.indexAudit.libraries[0].results[0].status, "partial");
});

test("auditLibraryCompleteness: checkNoAttachment: false skips that fetch entirely", async () => {
  const { auditLibraryCompleteness } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    // only the index-audit calls should happen — no /items/top call
    { status: 200, body: JSON.stringify([]) },
  ]);
  const result = await auditLibraryCompleteness("group", "6606399", { checkNoAttachment: false });
  assert.equal(result.noAttachment, null);
  assert.ok(result.indexAudit);
});

test("auditLibraryCompleteness: checkNoIndex, checkPartial and checkImplausible all false skips the index-audit fetch entirely", async () => {
  const { auditLibraryCompleteness } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    // only the no-attachment call should happen
    { status: 200, body: JSON.stringify([]) },
  ]);
  const result = await auditLibraryCompleteness("group", "6606399", { checkNoIndex: false, checkPartial: false, checkImplausible: false });
  assert.ok(result.noAttachment);
  assert.equal(result.indexAudit, null);
});

test("auditLibraryCompleteness: checkImplausible alone still runs the index audit (it reads the same /fulltext answers)", async () => {
  const { auditLibraryCompleteness } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify([]) }, // no-attachment: none
    { status: 200, body: JSON.stringify([{ key: "P1", data: { itemType: "attachment", contentType: "application/pdf", title: "Book" } }]) },
    { status: 200, body: JSON.stringify({ content: "' ' =9 $ ".repeat(500), indexedPages: 9, totalPages: 9 }) },
  ]);
  const result = await auditLibraryCompleteness("group", "6606399", { checkNoIndex: false, checkPartial: false });
  assert.ok(result.indexAudit);
  assert.equal(result.indexAudit.libraries[0].results[0].implausible.why, "few letters");
});

test("auditLibraryCompleteness: respects stopAtFirstPartial for the index-audit portion", async () => {
  const { auditLibraryCompleteness } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify([]) }, // no-attachment: none
    {
      status: 200,
      body: JSON.stringify([
        { key: "P1", data: { itemType: "attachment", contentType: "application/pdf", title: "Partial" } },
        { key: "P2", data: { itemType: "attachment", contentType: "application/pdf", title: "Never reached" } },
      ]),
    },
    { status: 200, body: JSON.stringify({ content: "x", indexedPages: 2, totalPages: 10 }) },
    // no third fulltext response queued — P2 must never be checked
  ]);
  const result = await auditLibraryCompleteness("group", "6606399", { stopAtFirstPartial: true });
  assert.equal(result.indexAudit.stoppedEarly, true);
  assert.equal(result.indexAudit.libraries[0].results.length, 1);
});

test("formatCompletenessReport: renders both sections with correct counts", async () => {
  const { formatCompletenessReport } = await freshImport({});
  const completeness = {
    noAttachment: [{ library: { type: "groups", id: "1", name: "DarTwin" }, items: [{ key: "A1", title: "Missing file" }] }],
    indexAudit: {
      stoppedEarly: false,
      librariesSkipped: 0,
      libraries: [
        {
          library: { type: "groups", id: "1", name: "DarTwin" },
          stoppedEarly: false,
          totalAttachments: 2,
          results: [
            { key: "P1", title: "Full", status: "full", pct: 100 },
            { key: "P2", title: "Half", status: "partial", pct: 50, indexed: 5, total: 10, unit: "pages" },
          ],
        },
      ],
    },
  };
  const text = formatCompletenessReport(completeness);
  assert.ok(text.includes("Case 1"));
  assert.ok(text.includes("Missing file"));
  assert.ok(text.includes("Case 2–4"));
  assert.ok(text.includes("Partially indexed: 1"));
});

test("formatCompletenessReport: check_no_index/check_partial act as display filters without re-checking", async () => {
  const { formatCompletenessReport } = await freshImport({});
  const completeness = {
    noAttachment: null,
    indexAudit: {
      stoppedEarly: false,
      librariesSkipped: 0,
      libraries: [
        {
          library: { type: "groups", id: "1", name: "DarTwin" },
          stoppedEarly: false,
          totalAttachments: 2,
          results: [
            { key: "P1", title: "Never indexed", status: "no-index", pct: null },
            { key: "P2", title: "Half", status: "partial", pct: 50, indexed: 5, total: 10, unit: "pages" },
          ],
        },
      ],
    },
  };
  const onlyPartial = formatCompletenessReport(completeness, { checkNoIndex: false, checkPartial: true });
  assert.ok(onlyPartial.includes("No full-text index at all: 0"));
  assert.ok(onlyPartial.includes("Partially indexed: 1"));
});

test("search_items schema: check_no_attachment / check_no_index / check_partial are optional booleans", async () => {
  const mod = await freshImport({});
  const schema = toolSchema(mod, "search_items");
  for (const field of ["check_no_attachment", "check_no_index", "check_partial"]) {
    assert.equal(schema[field].parse(true), true);
    assert.equal(schema[field].parse(false), false);
    assert.equal(schema[field].parse(undefined), undefined);
  }
});

test("audit_index_coverage tool schema includes check_no_attachment / check_no_index / check_partial", async () => {
  const mod = await freshImport({});
  const schema = toolSchema(mod, "audit_index_coverage");
  for (const field of ["check_no_attachment", "check_no_index", "check_partial"]) {
    assert.ok(schema[field], `${field} should be present`);
  }
});

// ---------------------------------------------------------------------------
// "Date added" / "added by" filtering (list_items_by_added, search_items
// added_* params). Zotero can't filter on either server-side, so these
// exercise the client-side filter plus every guard that turns a silent
// wrong answer into a visible warning.
// ---------------------------------------------------------------------------

function jsonRes(body) {
  return { ok: true, status: 200, statusText: "", text: async () => JSON.stringify(body), json: async () => body };
}

function mkItem(key, dateAdded, createdByUser, extra = {}) {
  const it = { key, data: { key, title: `Title ${key}`, itemType: "journalArticle", dateAdded, creators: [] }, meta: {} };
  if (createdByUser) it.meta.createdByUser = createdByUser;
  return { ...it, ...extra };
}

test("parseDateBound: date-only lower bound = start of day UTC, upper bound = end of day UTC (inclusive)", async () => {
  const { parseDateBound } = await freshImport({});
  assert.equal(parseDateBound("2026-09-01", "added_after"), Date.parse("2026-09-01T00:00:00.000Z"));
  assert.equal(parseDateBound("2026-09-01", "added_before", { endOfDay: true }), Date.parse("2026-09-01T23:59:59.999Z"));
});

test("parseDateBound: accepts a full ISO date-time, and undefined means 'no bound'", async () => {
  const { parseDateBound } = await freshImport({});
  assert.equal(parseDateBound("2026-09-01T08:30:00Z", "added_after"), Date.parse("2026-09-01T08:30:00Z"));
  assert.equal(parseDateBound(undefined, "added_after"), null);
});

test("parseDateBound: rejects garbage, rolled-over dates (2026-02-31) and non-ISO formats with a parameter-named error", async () => {
  const { parseDateBound } = await freshImport({});
  for (const bad of ["yesterday", "2026-02-31", "01.09.2026", "2026-13-01", "   "]) {
    assert.throws(() => parseDateBound(bad, "added_after"), /added_after/, `expected '${bad}' to be rejected`);
  }
});

test("resolveAddedFilter: null when nothing requested; throws when added_after > added_before; rejects blank added_by", async () => {
  const { resolveAddedFilter } = await freshImport({});
  assert.equal(resolveAddedFilter({}), null);
  assert.throws(() => resolveAddedFilter({ added_after: "2026-09-10", added_before: "2026-09-01" }), /later than/);
  assert.throws(() => resolveAddedFilter({ added_by: "  " }), /added_by/);
  const f = resolveAddedFilter({ added_after: "2026-09-01", added_before: "2026-09-01", added_by: " Anna " });
  assert.equal(f.addedBy, "Anna");
  assert.ok(f.afterMs < f.beforeMs, "same-day after/before must form a non-empty one-day window");
});

test("resolveAddedBy: prefers meta.createdByUser; personal-library items fall back to the key owner; else 'unknown'", async () => {
  const { resolveAddedBy } = await freshImport({});
  const owner = { id: "1", username: "uwe", displayName: "Uwe P" };
  const grp = { type: "groups", id: "9", name: "G" };
  const usr = { type: "users", id: "1", name: "My Library" };
  const a = resolveAddedBy({ ...mkItem("A", "2026-09-01T00:00:00Z", { id: 5, username: "anna", name: "Anna M" }), _library: grp }, owner);
  assert.equal(a.source, "createdByUser");
  assert.equal(a.username, "anna");
  assert.equal(a.id, "5");
  const b = resolveAddedBy({ ...mkItem("B", "2026-09-01T00:00:00Z"), _library: usr }, owner);
  assert.equal(b.source, "libraryOwner");
  assert.equal(b.username, "uwe");
  assert.equal(resolveAddedBy({ ...mkItem("C", "2026-09-01T00:00:00Z"), _library: grp }, owner).source, "unknown");
  assert.equal(resolveAddedBy({ ...mkItem("D", "2026-09-01T00:00:00Z"), _library: usr }, null).source, "unknown");
});

test("addedByMatches: exact, case-insensitive on username / display name / id — no substring matches", async () => {
  const { addedByMatches } = await freshImport({});
  const info = { source: "createdByUser", id: "5", username: "anna", name: "Anna M" };
  assert.ok(addedByMatches(info, "ANNA"));
  assert.ok(addedByMatches(info, "anna m"));
  assert.ok(addedByMatches(info, "5"));
  assert.ok(!addedByMatches(info, "ann"), "substring must not match (would make 'anna' also hit 'johanna')");
  assert.ok(!addedByMatches({ source: "unknown" }, "anna"));
});

test("filterItemsByAdded: date window + user filter, with every exclusion reason counted (none silently dropped)", async () => {
  const { filterItemsByAdded, resolveAddedFilter } = await freshImport({});
  const grp = { type: "groups", id: "9", name: "G" };
  const items = [
    mkItem("IN", "2026-09-05T10:00:00Z", { id: 5, username: "anna" }),
    mkItem("OTHERUSER", "2026-09-05T10:00:00Z", { id: 6, username: "bob" }),
    mkItem("TOOOLD", "2026-08-01T10:00:00Z", { id: 5, username: "anna" }),
    mkItem("NODATE", undefined, { id: 5, username: "anna" }),
    mkItem("NOUSER", "2026-09-05T10:00:00Z"),
  ].map((it) => ({ ...it, _library: grp }));
  const filter = resolveAddedFilter({ added_after: "2026-09-01", added_by: "anna" });
  const { items: kept, stats } = filterItemsByAdded(items, filter, null);
  assert.deepEqual(kept.map((i) => i.key), ["IN"]);
  assert.equal(stats.missingDate, 1);
  assert.equal(stats.userUnknown, 1);
  assert.equal(stats.userReported, 2);
});

test("addedFilterWarnings: when NO item reported 'added by', says the user filter could not be applied (not '0 results')", async () => {
  const { addedFilterWarnings, resolveAddedFilter } = await freshImport({});
  const filter = resolveAddedFilter({ added_by: "anna" });
  const text = addedFilterWarnings({ missingDate: 0, userReported: 0, userUnknown: 4 }, filter);
  assert.match(text, /could NOT be applied/);
  assert.match(text, /anna/);
  const partial = addedFilterWarnings({ missingDate: 0, userReported: 3, userUnknown: 1 }, filter);
  assert.match(partial, /1 date-matching item\(s\) had no "added by"/);
  assert.equal(addedFilterWarnings({ missingDate: 0, userReported: 3, userUnknown: 0 }, filter), "");
});

test("listItemsByAddedInLibrary: requests sort=dateAdded desc and stops after the page that passes added_after", async () => {
  const { listItemsByAddedInLibrary, resolveAddedFilter } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "9", name: "DarTwin" };
  // Full page of 100: 3 in range, then older ones -> must stop after this page.
  const page1 = [];
  for (let i = 0; i < 100; i++) {
    const day = i < 3 ? "2026-09-2" + (9 - i) : "2026-08-" + String(28 - Math.min(i, 27)).padStart(2, "0");
    page1.push(mkItem(`K${i}`, `${day}T12:00:00Z`, { id: 5, username: "anna" }));
  }
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(url); return jsonRes(page1); };
  const r = await listItemsByAddedInLibrary(lib, resolveAddedFilter({ added_after: "2026-09-01" }), { limit: 25, owner: null });
  assert.equal(urls.length, 1, "must not fetch a second page once past added_after");
  assert.match(urls[0], /\/groups\/9\/items\/top\?/);
  assert.match(urls[0], /sort=dateAdded/);
  assert.match(urls[0], /direction=desc/);
  assert.deepEqual(r.items.map((i) => i.key), ["K0", "K1", "K2"]);
  assert.equal(r.stats.unsorted, false);
});

test("listItemsByAddedInLibrary: an unsorted response disables the early stop and scans on (guard 4)", async () => {
  const { listItemsByAddedInLibrary, resolveAddedFilter } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "9", name: "G" };
  const page1 = [];
  for (let i = 0; i < 100; i++) page1.push(mkItem(`P${i}`, "2026-08-01T00:00:00Z", { id: 5, username: "anna" }));
  page1[50] = mkItem("OUTOFORDER", "2026-09-15T00:00:00Z", { id: 5, username: "anna" }); // newer after older = unsorted
  const page2 = [mkItem("LATE", "2026-09-20T00:00:00Z", { id: 5, username: "anna" })];
  globalThis.fetch = fakeFetchQueue([{ status: 200, body: JSON.stringify(page1) }, { status: 200, body: JSON.stringify(page2) }]);
  const r = await listItemsByAddedInLibrary(lib, resolveAddedFilter({ added_after: "2026-09-01" }), { limit: 25, owner: null });
  assert.equal(r.stats.unsorted, true);
  assert.deepEqual(r.items.map((i) => i.key).sort(), ["LATE", "OUTOFORDER"]);
});

test("listItemsByAddedInLibrary: reports hitLimit instead of silently truncating", async () => {
  const { listItemsByAddedInLibrary } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "9", name: "G" };
  const page = [1, 2, 3].map((n) => mkItem(`L${n}`, `2026-09-0${4 - n}T00:00:00Z`, { id: 5, username: "anna" }));
  globalThis.fetch = async () => jsonRes(page);
  const r = await listItemsByAddedInLibrary(lib, null, { limit: 2, owner: null });
  assert.equal(r.items.length, 2);
  assert.equal(r.hitLimit, true);
});

test("LOCAL mode: 'added by' (Zotero's 'Hinzugefügt von' column) present as meta.createdByUser is filtered on", async () => {
  // Assumption confirmed by the user: the local Zotero database exposes the
  // 'added by' column, so the local API is expected to return
  // meta.createdByUser just like the Web API does. This test pins that path.
  const { listItemsByAdded, resolveAddedFilter } = await freshImport({ ZOTERO_LOCAL: "true" });
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    return jsonRes([
      mkItem("MINE", "2026-09-10T09:00:00Z", { id: 11, username: "uwe", name: "Uwe Pfeuffer" }),
      mkItem("THEIRS", "2026-09-09T09:00:00Z", { id: 12, username: "anna", name: "Anna M" }),
    ]);
  };
  const filter = resolveAddedFilter({ added_by: "Uwe Pfeuffer" });
  const { libraries, errors } = await listItemsByAdded(filter, {});
  assert.deepEqual(errors, []);
  assert.match(urls[0], /^http:\/\/127\.0\.0\.1:23119\/api\/users\/0\/items\/top\?/);
  assert.equal(libraries.length, 1);
  assert.deepEqual(libraries[0].items.map((i) => i.key), ["MINE"]);
  assert.equal(libraries[0].stats.userUnknown, 0);
});

test("LOCAL mode: if the local API does NOT return 'added by', the JSON notes say the filter could not be applied", async () => {
  const { listItemsByAdded, resolveAddedFilter, listByAddedJson } = await freshImport({ ZOTERO_LOCAL: "true" });
  globalThis.fetch = async () => jsonRes([mkItem("X", "2026-09-10T09:00:00Z"), mkItem("Y", "2026-09-09T09:00:00Z")]);
  const filter = resolveAddedFilter({ added_by: "uwe" });
  const result = await listItemsByAdded(filter, {});
  assert.equal(result.libraries[0].items.length, 0);
  assert.equal(result.libraries[0].stats.userUnknown, 2);
  const json = listByAddedJson(result, filter, { limit: 25 });
  assert.deepEqual(json.filter, { addedBy: "uwe" });
  assert.equal(json.libraries[0].count, 0);
  assert.ok(json.libraries[0].notes.some((n) => /could NOT be applied/.test(n)));
  assert.ok(json.libraries[0].notes.some((n) => /library owner is unknown in local mode/.test(n)));
});

test("WEB mode: My Library items count as added by the key owner (from /keys), group items by meta.createdByUser", async () => {
  const { listItemsByAdded, resolveAddedFilter, getKeyOwner } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = async (url) => {
    if (url.includes("/keys/")) return jsonRes({ userID: 1, username: "uwe" });
    if (url.endsWith("/users/1/groups")) return jsonRes([{ id: 9, data: { name: "DarTwin" } }]);
    if (url.includes("/users/1/items")) return jsonRes([mkItem("MYLIB", "2026-09-10T00:00:00Z")]);
    if (url.includes("/groups/9/items")) {
      return jsonRes([
        mkItem("G_UWE", "2026-09-10T00:00:00Z", { id: 1, username: "uwe" }),
        mkItem("G_ANNA", "2026-09-09T00:00:00Z", { id: 2, username: "anna" }),
      ]);
    }
    throw new Error(`unexpected url ${url}`);
  };
  const { libraries } = await listItemsByAdded(resolveAddedFilter({ added_by: "uwe" }), {});
  assert.equal(getKeyOwner().username, "uwe");
  assert.deepEqual(libraries.map((l) => l.items.map((i) => i.key)), [["MYLIB"], ["G_UWE"]]);
});

test("listItemsByAdded: one library failing is reported, not silently skipped; a pinned library failing throws", async () => {
  const { listItemsByAdded } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = async (url) => {
    if (url.includes("/keys/")) return jsonRes({ userID: 1 });
    if (url.endsWith("/users/1/groups")) return jsonRes([{ id: 9, data: { name: "DarTwin" } }]);
    if (url.includes("/users/1/items")) return jsonRes([]);
    return { ok: false, status: 403, statusText: "Forbidden", text: async () => JSON.stringify({ message: "no access" }), json: async () => ({}) };
  };
  const { errors } = await listItemsByAdded(null, {});
  assert.equal(errors.length, 1);
  assert.match(errors[0], /DarTwin/);
  await assert.rejects(() => listItemsByAdded(null, { library_type: "group", library_id: "9" }), /403/);
});


// ---------------------------------------------------------------------------
// get_annotations: count first (Total-Results), then fetch exactly that many.
// Without a usable count, max_annotations (default 500) is the safety cap.
// ---------------------------------------------------------------------------

function annRes(items, total) {
  const headers = { get: (h) => (h.toLowerCase() === "total-results" && total !== undefined ? String(total) : null) };
  return { ok: true, status: 200, statusText: "", headers, text: async () => JSON.stringify(items), json: async () => items };
}

function mkAnnotations(n, offset = 0) {
  return Array.from({ length: n }, (_, i) => ({
    key: `A${offset + i}`,
    data: { itemType: "annotation", annotationType: "highlight", annotationText: `t${offset + i}`, annotationSortIndex: String(offset + i).padStart(6, "0") },
  }));
}

function mkNote(key) {
  return { key, data: { itemType: "note", note: "n" } };
}

// Serves a virtual list of child items; honors limit/start; optional header.
function childServer(items, { header, urls = [] } = {}) {
  return async (url) => {
    urls.push(url);
    const u = new URL(url);
    const limit = Number(u.searchParams.get("limit"));
    const start = Number(u.searchParams.get("start") || 0);
    return annRes(items.slice(start, start + limit), header);
  };
}

const pageUrls = (urls) => urls.filter((u) => !/[?&]limit=1(&|$)/.test(u));

test("parseTotalResults: integer header -> number; missing, blank or garbage -> null (never a guess)", async () => {
  const { parseTotalResults } = await freshImport({});
  const r = (v) => ({ headers: { get: () => v } });
  assert.equal(parseTotalResults(r("250")), 250);
  assert.equal(parseTotalResults(r("0")), 0);
  assert.equal(parseTotalResults(r(null)), null);
  assert.equal(parseTotalResults(r("abc")), null);
  assert.equal(parseTotalResults(r("-3")), null);
  assert.equal(parseTotalResults({}), null, "a response object without headers at all must not throw");
});

test("WEB, header 250: 1 count request + exactly 3 page requests, all 250 fetched, one-line status", async () => {
  const { fetchAllAnnotations, annotationFetchStatus } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const urls = [];
  globalThis.fetch = childServer(mkAnnotations(250), { header: 250, urls });
  const r = await fetchAllAnnotations("PDFKEY", "group", "9");
  assert.equal(urls.length, 4);
  assert.match(urls[0], /itemType=annotation/);
  assert.match(urls[3], /limit=50&start=200/, "last page asks only for what's left");
  assert.equal(r.annotations.length, 250);
  assert.equal(r.complete, true);
  assert.equal(annotationFetchStatus(r), "✅ Complete: 250 of 250 annotations fetched.");
});

test("WEB, header 0: only the count request", async () => {
  const { fetchAllAnnotations } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const urls = [];
  globalThis.fetch = childServer([], { header: 0, urls });
  const r = await fetchAllAnnotations("PDFKEY", "group", "9");
  assert.equal(urls.length, 1);
  assert.equal(r.complete, true);
});

test("header count wins over max_annotations: header 800 fetches all 800 even with the default cap of 500", async () => {
  const { fetchAllAnnotations } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = childServer(mkAnnotations(800), { header: 800 });
  const r = await fetchAllAnnotations("PDFKEY", "group", "9");
  assert.equal(r.annotations.length, 800);
  assert.equal(r.fetches, 8);
  assert.equal(r.complete, true);
});

test("LOCAL, header known: one single page request (local API has no max limit)", async () => {
  const { fetchAllAnnotations } = await freshImport({ ZOTERO_LOCAL: "true" });
  const urls = [];
  globalThis.fetch = childServer(mkAnnotations(250), { header: 250, urls });
  const r = await fetchAllAnnotations("PDFKEY");
  assert.deepEqual(pageUrls(urls).length, 1);
  assert.match(pageUrls(urls)[0], /limit=250&start=0/);
  assert.equal(r.annotations.length, 250);
});

test("no header, fewer than 500: fetches to the end; status says the total was counted by paging", async () => {
  const { fetchAllAnnotations, annotationFetchStatus } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = childServer(mkAnnotations(230));
  const r = await fetchAllAnnotations("PDFKEY", "group", "9");
  assert.equal(r.countSource, "none");
  assert.equal(r.annotations.length, 230);
  assert.equal(r.complete, true);
  assert.equal(
    annotationFetchStatus(r),
    "✅ Complete: 230 annotations fetched, end reached.\nℹ️ No Total-Results header from Zotero, total counted by paging."
  );
});

test("no header, more than 500: stops at exactly 500 (5 web requests) and asks whether to continue", async () => {
  const { fetchAllAnnotations, annotationFetchStatus } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const urls = [];
  globalThis.fetch = childServer(mkAnnotations(10000), { urls });
  const r = await fetchAllAnnotations("PDFKEY", "group", "9");
  assert.equal(pageUrls(urls).length, 5, "never more than the cap without a count");
  assert.equal(r.annotations.length, 500);
  assert.equal(r.stopReason, "cap");
  assert.equal(r.nextStart, 500);
  assert.equal(
    annotationFetchStatus(r, "PDF1"),
    [
      "⚠️ INCOMPLETE: 500 annotations fetched. More may exist.",
      "ℹ️ No Total-Results header from Zotero, fetching stopped at safety cap.",
      "❓ Ask the user: continue fetching — 500 more (default) or how many?",
      "  → get_annotations(attachment_key='PDF1', start=500, max_annotations=<n, omit for 500>)",
    ].join("\n")
  );
});

test("no header, LOCAL: the cap is one request of max_annotations", async () => {
  const { fetchAllAnnotations } = await freshImport({ ZOTERO_LOCAL: "true" });
  const urls = [];
  globalThis.fetch = childServer(mkAnnotations(10000), { urls });
  const r = await fetchAllAnnotations("PDFKEY");
  assert.equal(pageUrls(urls).length, 1);
  assert.match(pageUrls(urls)[0], /limit=500&start=0/);
  assert.equal(r.stopReason, "cap");
});

test("no header, continue with start=500 and a user-chosen max_annotations=250: exactly 250 more, no rounding", async () => {
  const { fetchAllAnnotations, annotationFetchStatus } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const urls = [];
  globalThis.fetch = childServer(mkAnnotations(10000), { urls });
  const r = await fetchAllAnnotations("PDFKEY", "group", "9", { start: 500, maxAnnotations: 250 });
  assert.equal(r.annotations.length, 250);
  assert.equal(r.annotations[0].key, "A500");
  assert.equal(r.nextStart, 750);
  assert.match(pageUrls(urls).at(-1), /limit=50&start=700/);
  assert.match(annotationFetchStatus(r), /INCOMPLETE: 250 annotations fetched\. More may exist\./);
  assert.match(annotationFetchStatus(r), /start=750/);
});

test("header says 250 but the server runs dry at 120: stops, bounded, reports the mismatch", async () => {
  const { fetchAllAnnotations, annotationFetchStatus } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const urls = [];
  globalThis.fetch = childServer(mkAnnotations(120), { header: 250, urls });
  const r = await fetchAllAnnotations("PDFKEY", "group", "9");
  assert.ok(pageUrls(urls).length <= 3);
  assert.equal(r.complete, false);
  assert.equal(annotationFetchStatus(r), "⚠️ INCOMPLETE: Zotero reported 250, fetched 120 — the attachment probably changed; run again.");
});

test("a non-numeric Total-Results header is named in the status and treated as 'no count'", async () => {
  const { fetchAllAnnotations, annotationFetchStatus } = await freshImport({ ZOTERO_LOCAL: "true" });
  globalThis.fetch = childServer(mkAnnotations(30), { header: "lots" });
  const r = await fetchAllAnnotations("PDFKEY");
  assert.equal(r.headerIssue, "invalid");
  assert.equal(r.annotations.length, 30);
  assert.match(annotationFetchStatus(r), /header from Zotero is not a number \('lots'\), total counted by paging/);
});

test("count sample isn't an annotation -> the header is not trusted; skipped non-annotations are counted", async () => {
  const { fetchAllAnnotations, annotationFetchStatus } = await freshImport({ ZOTERO_LOCAL: "true" });
  const mixed = [mkNote("N0"), ...mkAnnotations(20)];
  globalThis.fetch = childServer(mixed, { header: mixed.length });
  const r = await fetchAllAnnotations("PDFKEY");
  assert.equal(r.headerIssue, "not-an-annotation-count");
  assert.equal(r.total, null);
  assert.equal(r.annotations.length, 20);
  const s = annotationFetchStatus(r);
  assert.match(s, /counts all child items, not annotations/);
  assert.match(s, /1 non-annotation child items were skipped/);
});

test("a full page with NO annotations stops immediately instead of paging on to the cap", async () => {
  const { fetchAllAnnotations, annotationFetchStatus } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const urls = [];
  globalThis.fetch = childServer(Array.from({ length: 1000 }, (_, i) => mkNote(`N${i}`)), { urls });
  const r = await fetchAllAnnotations("PDFKEY", "group", "9");
  assert.equal(pageUrls(urls).length, 1);
  assert.equal(r.stopReason, "page-without-annotations");
  assert.match(annotationFetchStatus(r), /^⚠️ INCOMPLETE: stopped after 0 annotations — Zotero returned a page without annotations/);
});

test("with a header, a page holding no annotations also stops the loop", async () => {
  const { fetchAllAnnotations } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const items = [...mkAnnotations(100), ...Array.from({ length: 100 }, (_, i) => mkNote(`N${i}`)), ...mkAnnotations(100, 100)];
  const urls = [];
  globalThis.fetch = childServer(items, { header: 300, urls });
  const r = await fetchAllAnnotations("PDFKEY", "group", "9");
  assert.equal(pageUrls(urls).length, 2);
  assert.equal(r.stopReason, "page-without-annotations");
});

test("rejects an invalid max_annotations before any request", async () => {
  const { fetchAllAnnotations } = await freshImport({ ZOTERO_LOCAL: "true" });
  globalThis.fetch = async () => { throw new Error("must not be called"); };
  await assert.rejects(() => fetchAllAnnotations("K", undefined, undefined, { maxAnnotations: 0 }), /max_annotations/);
});

// ---------------------------------------------------------------------------
// Annotation output: "Page" = printed page label, "Position" = physical page
// in the PDF, 0-based, from annotationPosition.pageIndex.
// ---------------------------------------------------------------------------

test("annotationPositionIndex: reads pageIndex from the JSON string Zotero stores (and from an object)", async () => {
  const { annotationPositionIndex } = await freshImport({});
  assert.equal(annotationPositionIndex({ annotationPosition: '{"pageIndex":11,"rects":[[1,2,3,4]]}' }), 11);
  assert.equal(annotationPositionIndex({ annotationPosition: '{"pageIndex":0,"rects":[]}' }), 0, "0 is a valid position, not 'missing'");
  assert.equal(annotationPositionIndex({ annotationPosition: { pageIndex: 3 } }), 3);
});

test("annotationPositionIndex: missing, broken JSON or a non-integer pageIndex -> null, never a guess", async () => {
  const { annotationPositionIndex } = await freshImport({});
  assert.equal(annotationPositionIndex({}), null);
  assert.equal(annotationPositionIndex({ annotationPosition: "{not json" }), null);
  assert.equal(annotationPositionIndex({ annotationPosition: '{"rects":[]}' }), null);
  assert.equal(annotationPositionIndex({ annotationPosition: '{"pageIndex":"4"}' }), null);
  assert.equal(annotationPositionIndex({ annotationPosition: '{"pageIndex":-1}' }), null);
});



// ---------------------------------------------------------------------------
// Registration check through the PUBLIC MCP interface: a real MCP client
// connected in-memory lists the tools, exactly as Claude Desktop would see
// them. Confirms that every schema in toolSchemas was actually registered,
// with the same fields — without touching any SDK internals.
// ---------------------------------------------------------------------------

test("every tool in toolSchemas is registered with the SDK, with the same input fields (via public listTools)", async () => {
  const mod = await freshImport({ ZOTERO_LOCAL: "true" });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await mod.server.connect(serverSide);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientSide);
  try {
    const { tools } = await client.listTools();
    const listed = Object.fromEntries(tools.map((t) => [t.name, Object.keys(t.inputSchema.properties || {}).sort()]));
    assert.deepEqual(Object.keys(listed).sort(), Object.keys(mod.toolSchemas).sort());
    for (const [name, shape] of Object.entries(mod.toolSchemas)) {
      assert.deepEqual(listed[name], Object.keys(shape).sort(), `input fields of '${name}' differ between toolSchemas and the SDK`);
    }
  } finally {
    await client.close();
  }
});

// ---------------------------------------------------------------------------
// Network errors — fetch() failing to reach Zotero at all (most commonly:
// the Zotero desktop app is not running in local mode) must produce an
// actionable message instead of Node's opaque "fetch failed".
// ---------------------------------------------------------------------------

function fetchFailed(code) {
  const err = new TypeError("fetch failed");
  err.cause = Object.assign(new Error(`connect ${code} 127.0.0.1:23119`), { code });
  return err;
}

test("isNetworkError recognizes 'fetch failed' with a cause code, and timeouts; ignores unrelated errors", async () => {
  const { isNetworkError } = await freshImport({ ZOTERO_API_KEY: "x" });
  assert.equal(isNetworkError(fetchFailed("ECONNREFUSED")), true);
  assert.equal(isNetworkError(new TypeError("fetch failed")), true);
  assert.equal(isNetworkError(Object.assign(new Error("t"), { name: "TimeoutError" })), true);
  assert.equal(isNetworkError(Object.assign(new Error("a"), { name: "AbortError" })), true);
  assert.equal(isNetworkError(new Error("boom")), false);
  assert.equal(isNetworkError(new TypeError("Cannot read properties of undefined")), false);
  assert.equal(isNetworkError(null), false);
});

test("buildNetworkError (local, ECONNREFUSED): first line says Zotero is not running; mentions the local API setting", async () => {
  const { buildNetworkError } = await freshImport({ ZOTERO_LOCAL: "true" });
  const err = buildNetworkError("http://127.0.0.1:23119/api/users/0/items", fetchFailed("ECONNREFUSED"));
  const first = err.message.split("\n")[0];
  assert.match(first, /local API/);
  assert.match(first, /connection refused/);
  assert.match(first, /Zotero desktop app does not seem to be running/);
  assert.match(err.message, /Start Zotero/);
  assert.match(err.message, /Allow other applications on this computer to communicate with Zotero/);
  assert.match(err.message, /Web API mode/);
  assert.match(err.message, /Endpoint: http:\/\/127\.0\.0\.1:23119\/api\/users\/0\/items/);
  assert.equal(err.networkError, true);
  assert.equal(err.code, "ECONNREFUSED");
  assert.equal(err.status, undefined, "must not look like an HTTP error (no .status)");
});

test("buildNetworkError (local, timeout and other codes)", async () => {
  const { buildNetworkError } = await freshImport({ ZOTERO_LOCAL: "true" });
  const t = buildNetworkError("http://127.0.0.1:23119/api/x", Object.assign(new Error("t"), { name: "TimeoutError" }));
  assert.match(t.message.split("\n")[0], /timed out/);
  const o = buildNetworkError("http://127.0.0.1:23119/api/x", fetchFailed("EHOSTUNREACH"));
  assert.match(o.message.split("\n")[0], /EHOSTUNREACH/);
  assert.match(o.message, /desktop app is running/);
});

test("buildNetworkError (web): DNS, TLS, timeout and generic cases each get a specific first line", async () => {
  const { buildNetworkError } = await freshImport({ ZOTERO_API_KEY: "x", ZOTERO_LOCAL: "false" });
  const u = "https://api.zotero.org/users/1/items";
  assert.match(buildNetworkError(u, fetchFailed("ENOTFOUND")).message.split("\n")[0], /DNS lookup failed.*ENOTFOUND/);
  assert.match(buildNetworkError(u, fetchFailed("EAI_AGAIN")).message.split("\n")[0], /DNS lookup failed/);
  assert.match(buildNetworkError(u, fetchFailed("UNABLE_TO_VERIFY_LEAF_SIGNATURE")).message.split("\n")[0], /TLS certificate problem/);
  assert.match(buildNetworkError(u, fetchFailed("ETIMEDOUT")).message.split("\n")[0], /timed out or was interrupted/);
  assert.match(buildNetworkError(u, fetchFailed("ECONNRESET")).message.split("\n")[0], /timed out or was interrupted/);
  const g = buildNetworkError(u, fetchFailed("EPIPE"));
  assert.match(g.message.split("\n")[0], /api\.zotero\.org.*EPIPE/);
  assert.match(g.message, /local API \(ZOTERO_LOCAL=true\)/);
});

test("buildNetworkError redacts the API key from the URL", async () => {
  const { buildNetworkError } = await freshImport({ ZOTERO_API_KEY: "supersecretkey123", ZOTERO_LOCAL: "false" });
  const err = buildNetworkError("https://api.zotero.org/keys/supersecretkey123", fetchFailed("ENOTFOUND"));
  assert.ok(!err.message.includes("supersecretkey123"));
  assert.ok(err.message.includes("***REDACTED***"));
});

test("singleFetch in local mode turns a refused connection into a readable error", async () => {
  const { singleFetch } = await freshImport({ ZOTERO_LOCAL: "true" });
  globalThis.fetch = async () => {
    throw fetchFailed("ECONNREFUSED");
  };
  await assert.rejects(
    () => singleFetch("users", "0", "/items?limit=1"),
    (e) => e.networkError === true && /Zotero desktop app does not seem to be running/.test(e.message)
  );
});

test("zoteroFetchRaw (web mode) turns an unreachable host into a readable error", async () => {
  const { zoteroFetchRaw } = await freshImport({ ZOTERO_API_KEY: "testkey", ZOTERO_LOCAL: "false" });
  globalThis.fetch = async () => {
    throw fetchFailed("ENOTFOUND");
  };
  await assert.rejects(() => zoteroFetchRaw("/keys/testkey"), /DNS lookup failed/);
});

test("zoteroFetch passes unrelated errors through unchanged", async () => {
  const { zoteroFetch } = await freshImport({ ZOTERO_LOCAL: "true" });
  const original = new Error("boom");
  globalThis.fetch = async () => {
    throw original;
  };
  await assert.rejects(
    () => zoteroFetch("http://127.0.0.1:23119/api/x"),
    (e) => e === original && e.networkError === undefined
  );
});

test("searchAcrossLibraries (local mode) reports 'Zotero not running' in the errors list instead of 'fetch failed'", async () => {
  const { searchAcrossLibraries } = await freshImport({ ZOTERO_LOCAL: "true" });
  globalThis.fetch = async () => {
    throw fetchFailed("ECONNREFUSED");
  };
  const { items, errors } = await searchAcrossLibraries("q=test");
  assert.equal(items.length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Zotero desktop app does not seem to be running/);
  assert.ok(!/^.*: fetch failed$/.test(errors[0]));
});

test("buildApiError: HTTP 403 in local mode points to the local API setting; in web mode it still says invalid API key", async () => {
  const local = await freshImport({ ZOTERO_LOCAL: "true" });
  const e1 = local.buildApiError("http://127.0.0.1:23119/api/users/0/items", 403, "Forbidden", "");
  assert.match(e1.message, /local API is not enabled/);
  assert.match(e1.message, /Allow other applications on this computer to communicate with Zotero/);
  assert.ok(!e1.message.includes("invalid API key"));
  const web = await freshImport({ ZOTERO_API_KEY: "x", ZOTERO_LOCAL: "false" });
  const e2 = web.buildApiError("https://api.zotero.org/items/ABC", 403, "Forbidden", "");
  assert.ok(e2.message.includes("invalid API key"));
});

// ---------------------------------------------------------------------------
// End to end through the real MCP client: every tool answers with valid JSON
// in the documented shape (Zotero's Web API is faked; nothing leaves this
// computer).
// ---------------------------------------------------------------------------

test("tools end to end: JSON answers from search_items, item_metadata, list_items_by_added, get_children, get_annotations, list_libraries, list_item_fields", async () => {
  const mod = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const item = jsonItem();
  const annotation = { key: "AN1", data: { itemType: "annotation", annotationType: "highlight", annotationPageLabel: "3", annotationPosition: '{"pageIndex":2}', annotationText: "t", annotationSortIndex: "00002|000001|00010" } };
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const p = u.pathname;
    const res = (body, total) => ({ ok: true, status: 200, statusText: "", headers: { get: (h) => (h.toLowerCase() === "total-results" && total !== undefined ? String(total) : null) }, text: async () => JSON.stringify(body), json: async () => body });
    if (p.startsWith("/keys/")) return res({ userID: 1, username: "uwe" });
    if (p === "/users/1/groups") return res([{ id: 6606399, data: { name: "DarTwin" } }]);
    if (p === "/itemFields") return res([{ field: "title" }, { field: "volume" }, { field: "DOI" }, { field: "ISBN" }]);
    if (p === "/itemTypes") return res([{ itemType: "journalArticle", localized: "Journal Article" }]);
    if (p === "/itemTypeFields") return res([{ field: "title", localized: "Titel" }, { field: "volume", localized: "Band" }]);
    if (p === "/itemTypeCreatorTypes") return res([{ creatorType: "author", localized: "Autor" }, { creatorType: "editor", localized: "Herausgeber" }, { creatorType: "contributor", localized: "Mitarbeiter" }]);
    if (p === "/users/1/items" || p === "/users/1/items/top") return res([]);
    if (p === "/groups/6606399/items" || p === "/groups/6606399/items/top") return res([item]);
    if (p === "/groups/6606399/items/K1") return res(item);
    if (p === "/groups/6606399/collections") return res([{ key: "COL1", data: { key: "COL1", name: "Resources JKU", parentCollection: false }, meta: { numItems: 1, numCollections: 0 } }]);
    if (p === "/users/1/items/K1") return { ok: false, status: 404, statusText: "Not Found", text: async () => "", json: async () => ({}) };
    // children only where the item is (the real API answers 404 in another library)
    if (p === "/groups/6606399/items/K1/children") return res([{ key: "PDF1", data: { itemType: "attachment", title: "PDF", contentType: "application/pdf", parentItem: "K1" } }]);
    if (p === "/groups/6606399/items/PDF1/children") return res([annotation], 1);
    if (p === "/groups/6606399/items/PDF1") return res({ key: "PDF1", data: { key: "PDF1", itemType: "attachment", contentType: "application/pdf", parentItem: "K1" } });
    if (p === "/users/1/items/K1/children") return { ok: false, status: 404, statusText: "Not Found", text: async () => "", json: async () => ({}) };
    if (p.startsWith("/users/1/items/PDF1")) return { ok: false, status: 404, statusText: "Not Found", text: async () => "", json: async () => ({}) };
    throw new Error(`unexpected ${url}`);
  };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mod.server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, `${name} failed: ${r.content[0].text}`);
    assert.equal(r.structuredContent, undefined, "text only: no structuredContent");
    const value = JSON.parse(r.content[0].text);
    const check = mod.checkOutput(name, value);
    assert.ok(check.ok, `${name}: answer doesn't fit its output schema — update outputSchemas in index.js: ${check.error}`);
    return value;
  };
  try {
    const search = await call("search_items", { query: "paper" });
    assert.equal(search.count, 1);
    assert.equal(search.items[0].key, "K1");
    assert.equal(search.items[0].library.name, "DarTwin");

    const all = await call("item_metadata", { item_key: "K1" });
    assert.equal(all.item.data.volume, "12", "item_metadata defaults to detail 'all'");
    assert.equal(all.item.meta.numChildren, 2);
    assert.deepEqual(all.item.collectionPaths, [{ key: "COL1", name: "Resources JKU", path: "Resources JKU" }], "item_metadata names the collections");

    const only = await call("item_metadata", { item_key: "K1", fields: ["volume", "ISBN"] });
    assert.deepEqual(only.item.fields, { volume: "12" });
    assert.deepEqual(only.item.notInType, ["ISBN"]);

    const hint = await call("item_metadata", { item_key: "K1", fields: ["doi"] });
    assert.deepEqual(hint.item.notInType, ["doi"]);
    assert.match(hint.notes[0], /did you mean 'DOI'/);

    const listed = await call("list_items_by_added", { added_after: "2026-08-01", fields: ["DOI"] });
    const dartwin = listed.libraries.find((l) => l.library.id === "6606399");
    assert.deepEqual(dartwin.items[0].fields, { DOI: "10.1/x" });

    const children = await call("get_children", { item_key: "K1" });
    assert.equal(children.children[0].key, "PDF1");

    const ann = await call("get_annotations", { attachment_key: "PDF1" });
    assert.equal(ann.status.complete, true);
    assert.equal(ann.status.total, 1);
    assert.deepEqual(ann.annotations[0], { key: "AN1", annotationType: "highlight", page: "p.\u00a03", link: "zotero://open-pdf/groups/6606399/items/PDF1?page=3&annotation=AN1", annotationText: "t" }, "PDF1 lives in DarTwin: the link names the group");

    const libs = await call("list_libraries", {});
    assert.deepEqual(libs.libraries.map((l) => l.name), ["My Library", "DarTwin"]);

    const f1 = await call("list_item_fields", { item_type: "journalArticle" });
    assert.deepEqual(f1.fields, ["title", "volume"], "no display names unless a locale is asked for");
    assert.deepEqual(f1.creatorTypes, ["author", "contributor", "editor"], "the primary type first, the others by name (as the Web API sorts them; the local API does not)");
    const f2 = await call("list_item_fields", { item_type: "journalArticle", locale: "de-DE" });
    assert.deepEqual(f2.fields[1], { field: "volume", localized: "Band" });
  } finally {
    await client.close();
  }
});

test("withPages: every 'position' becomes 'page' + 'link'; usedPos says when a page had no printed number", async () => {
  const { withPages, pdfLink } = await freshImport({});
  const doc = { source: "file-pdf", pageLabels: [null, "167653"] };
  const lib = { type: "groups", id: 6606399 };
  const r = withPages({ hits: [{ match: { id: "b1", text: "x", position: 1 } }], evidence: [{ kind: "rendered page", position: 0 }] }, doc, "TDML3GI2", lib);
  assert.deepEqual(r.value.hits[0].match, { id: "b1", text: "x", page: "p.\u00a0167653", link: "zotero://open-pdf/groups/6606399/items/TDML3GI2?page=2" });
  assert.deepEqual(r.value.evidence[0], { kind: "rendered page", page: "pos.\u00a01", link: "zotero://open-pdf/groups/6606399/items/TDML3GI2?page=1" });
  assert.equal(r.usedPos, true);
  assert.equal(pdfLink({ type: "users", id: 1 }, "K", 0), "zotero://open-pdf/library/items/K?page=1");
});

test("withPages: a block over a page break becomes 'pp. a–b' with the link to its first page; endPosition isn't shown", async () => {
  const { withPages } = await freshImport({});
  const doc = { source: "file-pdf", pageLabels: ["40", "41"] };
  const r = withPages({ match: { id: "b1", position: 0, endPosition: 1, joined: "across pages" } }, doc, "ATT", { type: "groups", id: 9 });
  assert.deepEqual(r.value.match, { id: "b1", page: "pp.\u00a040–41", link: "zotero://open-pdf/groups/9/items/ATT?page=1", joined: "across pages" });
});

test("auditOneLibrary: an indexed attachment whose text is garbled is marked implausible; normal text and short text are not", async () => {
  const { auditOneLibrary } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "1", name: "DarTwin" };
  const english = "The model of the digital twin is synchronised with the physical asset and the data is stored in a repository. ".repeat(40);
  const shifted = english.replace(/[a-z]/gi, (c) => {
    const b = c <= "Z" ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - b + 3) % 26) + b);
  });
  const symbols = "' ' ' =9 '9 A $ ' ' => '9' 6 $ ".repeat(300) + " Software Engineering";
  globalThis.fetch = fakeFetchQueue([
    {
      status: 200,
      body: JSON.stringify([
        { key: "P1", data: { itemType: "attachment", contentType: "application/pdf", title: "Good" } },
        { key: "P2", data: { itemType: "attachment", contentType: "application/pdf", title: "Shifted" } },
        { key: "P3", data: { itemType: "attachment", contentType: "application/pdf", title: "Type 3 book" } },
        { key: "P4", data: { itemType: "attachment", contentType: "application/pdf", title: "Short" } },
      ]),
    },
    { status: 200, body: JSON.stringify({ content: english, indexedPages: 10, totalPages: 10 }) },
    { status: 200, body: JSON.stringify({ content: shifted, indexedPages: 10, totalPages: 10 }) },
    { status: 200, body: JSON.stringify({ content: symbols, indexedPages: 774, totalPages: 774 }) },
    { status: 200, body: JSON.stringify({ content: "x", indexedPages: 1, totalPages: 1 }) },
  ]);
  const { results } = await auditOneLibrary(lib);
  assert.equal(results.length, 4);
  assert.equal(results[0].implausible, undefined);
  assert.equal(results[1].implausible.why, "no function words");
  assert.equal(results[2].implausible.why, "few letters");
  assert.equal(results[3].implausible, undefined);
  for (const r of results) assert.equal(r.status, "full");
});

test("auditOneLibrary: checkImplausible: false leaves garbled text unmarked", async () => {
  const { auditOneLibrary } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = { type: "groups", id: "1", name: "DarTwin" };
  globalThis.fetch = fakeFetchQueue([
    { status: 200, body: JSON.stringify([{ key: "P1", data: { itemType: "attachment", contentType: "application/pdf", title: "Book" } }]) },
    { status: 200, body: JSON.stringify({ content: "' ' =9 $ ".repeat(500), indexedPages: 9, totalPages: 9 }) },
  ]);
  const { results } = await auditOneLibrary(lib, { checkImplausible: false });
  assert.equal(results[0].implausible, undefined);
});

test("formatCoverageReport: counts and lists implausible indexed attachments with the reason", async () => {
  const { formatCoverageReport } = await freshImport({});
  const text = formatCoverageReport({
    stoppedEarly: false,
    librariesSkipped: 0,
    libraries: [
      {
        library: { type: "groups", id: "1", name: "DarTwin" },
        stoppedEarly: false,
        totalAttachments: 2,
        results: [
          { key: "A", title: "Full doc", status: "full", pct: 100 },
          { key: "EYIHK836", title: "Software Engineering 3", status: "full", pct: 100, implausible: { why: "few letters", letterShare: 0.185, stopwordShare: 0.04 } },
        ],
      },
    ],
  });
  assert.ok(text.includes("Fully indexed: 2"));
  assert.ok(text.includes("not the document's real text: 1"));
  assert.ok(text.includes("only 18.5% letters — Software Engineering 3 (EYIHK836)"));
});

// ---------------------------------------------------------------------------
// Text-layer assessment: input resolution (library type as the tools take it)
// ---------------------------------------------------------------------------

// A fake Web API for the listing: items by key, children per parent, pages
// of attachments/notes; records every request path (with query).
function fakeLibrary({ items, children = {}, attachments = [], notes = [], totals = false }) {
  const calls = [];
  const fetchFn = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname + u.search);
    const p = u.pathname.replace("/groups/6606399", "");
    const q = u.searchParams;
    const start = Number(q.get("start") || 0);
    const page = (list) => list.slice(start, start + Number(q.get("limit") || 25));
    let body = null;
    let total = null;
    if (p === "/items" && q.get("itemType") === "attachment") total = attachments.length;
    if (p === "/items" && q.get("itemType") === "note") total = notes.length;
    if (p === "/items" && q.get("itemKey")) body = q.get("itemKey").split(",").map((k) => items[k]).filter(Boolean);
    else if (p === "/items" && q.get("itemType") === "attachment") body = page(attachments);
    else if (p === "/items" && q.get("itemType") === "note") body = page(notes);
    else if (/^\/items\/[A-Z0-9]{8}\/children$/.test(p)) body = page(children[p.split("/")[2]] || []);
    else if (p.startsWith("/collections/")) body = page(Object.values(items).filter((it) => it.inCollection));
    const headers = { get: (n) => (totals && total !== null && String(n).toLowerCase() === "total-results" ? String(total) : null) };
    return { ok: Boolean(body), status: body ? 200 : 404, statusText: "", headers, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { calls, fetchFn };
}
const pdfItem = (key, extra = {}) => ({ key, data: { key, itemType: "attachment", contentType: "application/pdf", linkMode: "imported_file", parentItem: "PARENT01", md5: "m" + key, ...extra } });
const parentItem = (key, extra = {}) => ({ key, data: { key, itemType: "journalArticle" }, ...extra });
const mcpNote = (key, attachmentKey, md5) => ({ key, data: { key, itemType: "note", note: `<h1>Text layer check</h1><p>zotero-mcp:text-assessment attachment=${attachmentKey} md5=${md5} analysis=a1b2c3d4</p>` } });

test("assessmentAttachments: item keys in one itemKey request (not the whole library); a parent stands for its PDFs; linked URLs and other files are left out; URLs use /groups/<id>/", async () => {
  const { assessmentAttachments } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const lib = fakeLibrary({
    items: { PARENT01: parentItem("PARENT01"), DIRECT01: pdfItem("DIRECT01", { parentItem: "PARENT02" }) },
    children: {
      PARENT01: [pdfItem("AAAAAAAA"), pdfItem("BBBBBBBB", { linkMode: "linked_url" }), pdfItem("DDDDDDDD", { contentType: "text/html" })],
      PARENT02: [pdfItem("DIRECT01", { parentItem: "PARENT02" }), pdfItem("SIBLING1", { parentItem: "PARENT02" })],
    },
  });
  globalThis.fetch = lib.fetchFn;
  const r = await assessmentAttachments({ library: { type: "group", id: "6606399" }, itemKeys: ["PARENT01", "DIRECT01"] });
  assert.deepEqual(r.attachments.map((a) => a.key).sort(), ["AAAAAAAA", "DIRECT01"], "a named attachment is taken alone, not its siblings");
  assert.deepEqual(r.attachments[0].library, { type: "group", id: "6606399" }, "the library is handed on as the writer takes it");
  assert.equal(lib.calls.filter((c) => c.includes("itemKey=")).length, 1);
  assert.ok(!lib.calls.some((c) => c.includes("itemType=attachment") || c.includes("itemType=note")), "no listing of the whole library: " + lib.calls.join(" "));
  assert.ok(lib.calls.every((c) => c.startsWith("/groups/6606399/")), lib.calls.join(" "));
});

test("assessmentAttachments: the MCP's notes come from the parents' children — one request per parent; more than 50 keys are split; a key the library doesn't have fails", async () => {
  const { assessmentAttachments } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const keys = Array.from({ length: 60 }, (_, i) => `K${String(i).padStart(7, "0")}`);
  const items = Object.fromEntries(keys.map((k, i) => [k, pdfItem(k, { parentItem: `P${String(i % 30).padStart(7, "0")}` })]));
  const children = { P0000000: [pdfItem("K0000000", { parentItem: "P0000000" }), mcpNote("NOTE0001", "K0000000", "a".repeat(32)), { key: "NOTE0002", data: { itemType: "note", note: "<p>someone's own note</p>" } }] };
  const lib = fakeLibrary({ items, children });
  globalThis.fetch = lib.fetchFn;
  const r = await assessmentAttachments({ library: { type: "group", id: "6606399" }, itemKeys: keys });
  assert.equal(r.attachments.length, 60);
  assert.equal(lib.calls.filter((c) => c.includes("itemKey=")).length, 2, "60 keys → 2 requests of at most 50");
  assert.equal(lib.calls.filter((c) => c.includes("/children")).length, 30, "one per parent");
  assert.equal(r.markers.get("K0000000").md5, "a".repeat(32));
  assert.equal(r.markers.size, 1, "only the MCP's notes");
  await assert.rejects(assessmentAttachments({ library: { type: "group", id: "6606399" }, itemKeys: ["K0000001", "NOTTHERE"] }), /Not in library 6606399: NOTTHERE/);
});

test("assessmentAttachments: requests go through the job's Zotero slots — at most 4 at once; all: true lists the library's attachments and notes page by page", async () => {
  const { assessmentAttachments } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const { createLimiter } = await import("./jobs.js");
  const keys = Array.from({ length: 20 }, (_, i) => `K${String(i).padStart(7, "0")}`);
  const items = Object.fromEntries(keys.map((k, i) => [k, pdfItem(k, { parentItem: `P${String(i).padStart(7, "0")}` })]));
  const lib = fakeLibrary({ items, attachments: [pdfItem("ALL00001"), pdfItem("ALL00002", { linkMode: "linked_url" })], notes: [mcpNote("NOTE0001", "ALL00001", "d".repeat(32))] });
  let active = 0;
  let peak = 0;
  globalThis.fetch = async (url) => {
    peak = Math.max(peak, ++active);
    await new Promise((res) => setTimeout(res, 3));
    active--;
    return lib.fetchFn(url);
  };
  const lim = createLimiter(4);
  await assessmentAttachments({ library: { type: "group", id: "6606399" }, itemKeys: keys }, (fn) => lim.run(fn));
  assert.equal(peak, 4, "20 parents' children in parallel, 4 at a time");
  const all = await assessmentAttachments({ library: { type: "group", id: "6606399" }, all: true });
  assert.deepEqual(all.attachments.map((a) => a.key), ["ALL00001"]);
  assert.equal(all.markers.get("ALL00001").md5, "d".repeat(32));
});

test("assessmentAttachments: above 50 parents the MCP's notes come from the library's note listing, /children only where PDFs are needed", async () => {
  const { assessmentAttachments } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const keys = Array.from({ length: 51 }, (_, i) => `K${String(i).padStart(7, "0")}`);
  const items = Object.fromEntries(keys.map((k, i) => [k, pdfItem(k, { parentItem: `P${String(i).padStart(7, "0")}` })]));
  items.WANTED01 = parentItem("WANTED01");
  const notes = [mcpNote("NOTE0001", "K0000003", "c".repeat(32)), ...Array.from({ length: 150 }, (_, i) => ({ key: `N${String(i).padStart(7, "0")}`, data: { itemType: "note", note: "<p>own</p>" } }))];
  const lib = fakeLibrary({ items, children: { WANTED01: [pdfItem("WPDF0001", { parentItem: "WANTED01" })] }, notes, totals: true });
  globalThis.fetch = lib.fetchFn;
  const r = await assessmentAttachments({ library: { type: "group", id: "6606399" }, itemKeys: [...keys, "WANTED01"] });
  assert.equal(r.attachments.length, 52);
  assert.ok(r.attachments.some((a) => a.key === "WPDF0001"), "a parent named in the input still gets its PDFs");
  assert.deepEqual(lib.calls.filter((c) => c.includes("/children")).map((c) => c.split("?")[0]), ["/groups/6606399/items/WANTED01/children"]);
  assert.equal(lib.calls.filter((c) => c.includes("itemType=note")).length, 2, "151 notes: 2 pages");
  assert.equal(r.markers.get("K0000003").md5, "c".repeat(32));
  assert.equal(r.markers.get("K0000003").noteKey, "NOTE0001");
});

test("assessmentAttachments: pages of a listing come in parallel once the first page tells the total; without the total, page by page", async () => {
  const { assessmentAttachments } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const { createLimiter } = await import("./jobs.js");
  const attachments = Array.from({ length: 950 }, (_, i) => pdfItem(`A${String(i).padStart(7, "0")}`));
  for (const totals of [true, false]) {
    const lib = fakeLibrary({ items: {}, attachments, notes: [], totals });
    let active = 0;
    let peak = 0;
    globalThis.fetch = async (url) => {
      peak = Math.max(peak, ++active);
      await new Promise((res) => setTimeout(res, 3));
      active--;
      return lib.fetchFn(url);
    };
    const lim = createLimiter(4);
    const r = await assessmentAttachments({ library: { type: "group", id: "6606399" }, all: true }, (fn) => lim.run(fn));
    assert.equal(r.attachments.length, 950, `totals ${totals}`);
    assert.equal(lib.calls.filter((c) => c.includes("itemType=attachment")).length, 10);
    if (totals) assert.equal(peak, 4, "the 9 further pages 4 at a time");
  }
});

// --- The trash: one rule for both APIs ------------------------------------------

test("trashOf: all trash keys in one request; asked again with If-Modified-Since-Version, a 304 keeps the cached keys", async () => {
  const { trashOf } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const sent = [];
  let version = "10";
  globalThis.fetch = async () => assert.fail("only the trash is asked");
  // the trash request goes past the tests' trash stub: answer it here
  const prevTrash = fakeTrash;
  try {
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      get: () => async (url, opts) => {
        // the trashed attachments/notes (for the child counts): none here
        if (String(url).includes("/items/trash?itemType=")) return { ok: true, status: 200, statusText: "", headers: { get: () => null }, json: async () => [], text: async () => "[]" };
        sent.push({ url: String(url), since: opts && opts.headers && opts.headers["If-Modified-Since-Version"] });
        if (opts && opts.headers && opts.headers["If-Modified-Since-Version"] === version) return { ok: false, status: 304, statusText: "", headers: { get: () => null }, text: async () => "" };
        return { ok: true, status: 200, statusText: "", headers: { get: (h) => (h === "Last-Modified-Version" ? version : null) }, text: async () => "AAAAAAAA\nBBBBBBBB\n" };
      },
      set: (f) => { assignedFetch = f; },
    });
    const t1 = await trashOf("group", "6606399");
    assert.deepEqual([...t1.keys], ["AAAAAAAA", "BBBBBBBB"]);
    assert.match(sent[0].url, /\/groups\/6606399\/items\/trash\?format=keys$/);
    const t2 = await trashOf("groups", "6606399");
    assert.equal(sent[1].since, "10");
    assert.equal(t2, t1, "304: the cached state");
    version = "11";
    await trashOf("group", "6606399");
    assert.equal(sent.length, 3, "a changed library: read again");
  } finally {
    Object.defineProperty(globalThis, "fetch", { configurable: true, get: () => trashAwareFetch, set: (f) => { assignedFetch = f; } });
    fakeTrash = prevTrash;
  }
});

test("withoutTrash: an item in the trash, a child of one, and an annotation whose attachment's parent is there are left out — the attachment's parent asked once by itemKey", async () => {
  const { withoutTrash } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  fakeTrash = ["TRASHED1", "PARENTT1"];
  const asked = [];
  try {
    globalThis.fetch = async (url) => {
      asked.push(new URL(url).search);
      const body = [{ key: "ATTOFT01", data: { itemType: "attachment", parentItem: "PARENTT1" } }];
      return { ok: true, status: 200, statusText: "", headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
    };
    const items = [
      { key: "KEEP0001", data: { itemType: "journalArticle" } },
      { key: "TRASHED1", data: { itemType: "journalArticle" } },
      { key: "CHILD001", data: { itemType: "note", parentItem: "PARENTT1" } },
      { key: "ANNOT001", data: { itemType: "annotation", parentItem: "ATTOFT01" } },
      { key: "ANNOT002", data: { itemType: "annotation", parentItem: "ATTKEEP1" } },
      { key: "ATTKEEP1", data: { itemType: "attachment", parentItem: "KEEP0001" } },
    ];
    const r = await withoutTrash("groups", "6606399", items);
    assert.deepEqual(r.kept.map((it) => it.key), ["KEEP0001", "ANNOT002", "ATTKEEP1"]);
    assert.equal(asked.length, 1, "ATTKEEP1's parent is known from the list itself; only ATTOFT01 is asked");
    assert.match(decodeURIComponent(asked[0]), /itemKey=ATTOFT01&itemType=-annotation/);
  } finally {
    fakeTrash = [];
  }
});

test("tools and the trash: search and get_children leave out what counts as in the trash; get_children / get_annotations of a trashed item give none, with a note; item_metadata says so", async () => {
  const mod = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  fakeTrash = ["GONE0001"];
  const G = "/groups/6606399";
  const paper = (key) => ({ key, library: { type: "group", id: 6606399 }, data: { key, itemType: "journalArticle", title: key }, meta: {} });
  const pdf = (key, parentItem) => ({ key, data: { key, itemType: "attachment", contentType: "application/pdf", parentItem, title: key } });
  globalThis.fetch = async (url) => {
    const p = new URL(url).pathname;
    const res = (body, total) => ({ ok: true, status: 200, statusText: "", headers: { get: (h) => (h.toLowerCase() === "total-results" && total !== undefined ? String(total) : null) }, text: async () => JSON.stringify(body), json: async () => body });
    if (p === `${G}/items`) return res([paper("KEEP0001"), pdf("PDFGONE1", "GONE0001"), pdf("PDFKEEP1", "KEEP0001")]);
    if (p === `${G}/items/GONE0001`) return res({ ...paper("GONE0001"), data: { ...paper("GONE0001").data, deleted: 1 } });
    if (p === `${G}/items/GONE0001/children`) return res([pdf("PDFGONE1", "GONE0001")]);
    if (p === `${G}/items/PDFGONE1`) return res(pdf("PDFGONE1", "GONE0001"));
    if (p === `${G}/items/PDFGONE1/children`) return res([{ key: "ANN00001", data: { itemType: "annotation", parentItem: "PDFGONE1", annotationType: "highlight", annotationText: "x" } }], 1);
    throw new Error(`unexpected ${url}`);
  };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mod.server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, `${name} failed: ${r.content[0].text}`);
    return JSON.parse(r.content[0].text);
  };
  try {
    const search = await call("search_items", { query: "x", library_id: "6606399", library_type: "group" });
    assert.deepEqual(search.items.map((i) => i.key), ["KEEP0001", "PDFKEEP1"], "the PDF of the trashed paper is left out");
    const children = await call("get_children", { item_key: "GONE0001", library_id: "6606399", library_type: "group" });
    assert.equal(children.count, 0);
    assert.ok(children.notes.some((n) => /GONE0001' counts as in the Zotero trash/.test(n)), JSON.stringify(children.notes));
    const ann = await call("get_annotations", { attachment_key: "PDFGONE1", library_id: "6606399", library_type: "group" });
    assert.equal(ann.annotations.length, 0);
    assert.equal(ann.status.total, undefined);
    assert.ok(ann.notes.some((n) => /PDFGONE1. counts as in the Zotero trash/.test(n)), JSON.stringify(ann.notes));
    const meta = await call("item_metadata", { item_key: "PDFGONE1", library_id: "6606399", library_type: "group" });
    assert.equal(meta.item.key, "PDFGONE1", "a lookup by key still answers");
    assert.ok(meta.notes.some((n) => /PDFGONE1. counts as in the Zotero trash/.test(n)));
  } finally {
    await client.close();
    fakeTrash = [];
  }
});

test("assessmentAttachments: an item key of something in the trash (or whose parent is) is left out, not reported missing; the MCP's notes of trashed items don't count; itemKey asks without annotations", async () => {
  const { assessmentAttachments } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  fakeTrash = ["GONEPAR1", "LOCALHID"];
  try {
    const lib = fakeLibrary({
      items: { KEEP0001: pdfItem("KEEP0001", { parentItem: "PARENT01" }), GONECHLD: pdfItem("GONECHLD", { parentItem: "GONEPAR1" }) },
      children: { PARENT01: [pdfItem("KEEP0001", { parentItem: "PARENT01" }), mcpNote("NOTE0001", "KEEP0001", "e".repeat(32))] },
    });
    globalThis.fetch = lib.fetchFn;
    // LOCALHID: like the local API, the key isn't returned at all — it is in the trash list, so no error
    const r = await assessmentAttachments({ library: { type: "group", id: "6606399" }, itemKeys: ["KEEP0001", "GONECHLD", "LOCALHID"] });
    assert.deepEqual(r.attachments.map((a) => a.key), ["KEEP0001"]);
    assert.equal(r.markers.get("KEEP0001").md5, "e".repeat(32));
    assert.ok(lib.calls.find((c) => c.includes("itemKey=")).includes("itemType=-annotation"));
    assert.ok(!lib.calls.some((c) => c.includes("/items/GONEPAR1/children")), "no children of a trashed parent are asked for");
  } finally {
    fakeTrash = [];
  }
});

test("resolveFullText: the local API's form feeds between pages become a space, as the Web API gives them", async () => {
  const { resolveFullText } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = async () => {
    const body = { content: "end of page one\fstart of page two", indexedPages: 2, totalPages: 2 };
    return { ok: true, status: 200, statusText: "", headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const r = await resolveFullText("AAAAAAAA", "group", "6606399");
  assert.equal(r.content, "end of page one start of page two");
});

test("singleFetch: attachments, notes and annotations carry no meta.numChildren in either mode (the local API gives 0, the Web API none)", async () => {
  const { singleFetch } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = async () => {
    const body = [{ key: "A", data: { itemType: "attachment" }, meta: { numChildren: 0 } }, { key: "P", data: { itemType: "book" }, meta: { numChildren: 2 } }];
    return { ok: true, status: 200, statusText: "", headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const r = await singleFetch("groups", "6606399", "/items?format=json");
  assert.deepEqual(r.map((it) => it.meta), [{}, { numChildren: 2 }]);
});

test("child counts: the Web API's meta.numChildren still counts children trashed on their own — subtracted (from one trash request for attachments and notes), as the local API counts", async () => {
  const { withoutTrash, trashNote } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  fakeTrash = ["TRASHATT"];
  fakeTrashChildren = [{ key: "TRASHATT", data: { itemType: "attachment", parentItem: "BOOK0001", deleted: 1 } }];
  try {
    const book = () => ({ key: "BOOK0001", data: { itemType: "book" }, meta: { numChildren: 2 } });
    const other = { key: "OTHER001", data: { itemType: "book" }, meta: { numChildren: 3 } };
    const r = await withoutTrash("groups", "6606399", [book(), other]);
    assert.deepEqual(r.kept.map((it) => it.meta.numChildren), [1, 3]);
    const single = book();
    assert.equal(await trashNote("groups", "6606399", single), null);
    assert.equal(single.meta.numChildren, 1, "a lookup by key shows the corrected count too");
  } finally {
    fakeTrash = [];
    fakeTrashChildren = [];
  }
});

test("child counts in local mode: not corrected — the local API doesn't count trashed children, and it isn't asked for them", async () => {
  const { withoutTrash } = await freshImport({ ZOTERO_LOCAL: "true" });
  fakeTrash = ["TRASHATT"];
  fakeTrashChildren = [{ key: "TRASHATT", data: { itemType: "attachment", parentItem: "BOOK0001", deleted: 1 } }];
  try {
    const r = await withoutTrash("groups", "6606399", [{ key: "BOOK0001", data: { itemType: "book" }, meta: { numChildren: 1 } }]);
    assert.equal(r.kept[0].meta.numChildren, 1);
  } finally {
    fakeTrash = [];
    fakeTrashChildren = [];
  }
});

// --- Zotero rate limiting on reads (Backoff, Retry-After, 429/503) ----------------

function rateResponse(status, headers = {}, body = "[]") {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return { ok: status >= 200 && status < 300, status, statusText: "", headers: { get: (n) => h.get(String(n).toLowerCase()) ?? null }, text: async () => body, json: async () => JSON.parse(body) };
}

test("zoteroFetch: a 429 with Retry-After waits that long and tries again; without it, exponential backoff; after 4 attempts the 429 reaches the caller", async () => {
  const { zoteroFetch, setRateLimitPause } = await freshImport({ ZOTERO_API_KEY: "k" });
  const waits = [];
  setRateLimitPause(async (ms) => waits.push(ms));
  let calls = 0;
  globalThis.fetch = async () => (++calls === 1 ? rateResponse(429, { "Retry-After": 7 }) : rateResponse(200));
  assert.equal((await zoteroFetch("https://api.zotero.org/groups/1/items")).status, 200);
  assert.deepEqual(waits, [7000]);
  assert.equal(calls, 2);
  waits.length = 0;
  calls = 0;
  globalThis.fetch = async () => (calls++, rateResponse(503));
  assert.equal((await zoteroFetch("https://api.zotero.org/groups/1/items")).status, 503, "after the last attempt the caller reports it");
  assert.equal(calls, 4);
  assert.deepEqual(waits, [1000, 2000, 4000]);
});

test("zoteroFetch: a Backoff header on any response holds back the next requests — of every tool, the job's too", async () => {
  const { zoteroFetch, singleFetch, setRateLimitPause } = await freshImport({ ZOTERO_API_KEY: "k" });
  const waits = [];
  setRateLimitPause(async (ms) => waits.push(ms));
  globalThis.fetch = async () => rateResponse(200, { Backoff: 30 });
  await zoteroFetch("https://api.zotero.org/groups/1/items");
  assert.deepEqual(waits, [], "the response itself is used; only the next request waits");
  globalThis.fetch = async () => rateResponse(200);
  await singleFetch("groups", "1", "/items?format=json");
  assert.equal(waits.length, 1);
  assert.ok(waits[0] > 29000 && waits[0] <= 30000, String(waits[0]));
});

test("zoteroFetch: responses without rate-limit headers (and fakes without headers) pass straight through", async () => {
  const { zoteroFetch, setRateLimitPause } = await freshImport({ ZOTERO_API_KEY: "k" });
  const waits = [];
  setRateLimitPause(async (ms) => waits.push(ms));
  globalThis.fetch = async () => ({ ok: false, status: 404, statusText: "", text: async () => "" });
  assert.equal((await zoteroFetch("https://api.zotero.org/groups/1/items/X")).status, 404);
  assert.deepEqual(waits, []);
});

// ---------------------------------------------------------------------------
// Output schemas (see "Output schemas" in index.js): every JSON tool declares
// one, clients see it in tools/list, and it actually rejects a wrong answer.
// ---------------------------------------------------------------------------

const TOOLS_WITHOUT_OUTPUT_SCHEMA = ["audit_index_coverage", "item_fulltext"];

test("output schemas: every tool but the two text tools has one; tools/list sends none, --list-tools prints them", async () => {
  const mod = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const expected = Object.keys(mod.toolSchemas).filter((n) => !TOOLS_WITHOUT_OUTPUT_SCHEMA.includes(n)).sort();
  assert.deepEqual(Object.keys(mod.outputSchemas).sort(), expected, "a new JSON tool needs an entry in outputSchemas (index.js); a text tool goes into TOOLS_WITHOUT_OUTPUT_SCHEMA");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mod.server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.filter((t) => t.outputSchema).map((t) => t.name), [], "the schemas are documentation, not sent in tools/list");
  } finally {
    await client.close();
  }
  const listed = (await mod.listToolsJson()).tools;
  assert.deepEqual(listed.filter((t) => t.outputSchema).map((t) => t.name).sort(), expected);
  for (const t of listed.filter((t) => t.outputSchema)) assert.equal(t.outputSchema.type, "object", t.name);
});

test("checkOutput: a wrong answer is rejected, extra properties are allowed, a tool without schema is an error", async () => {
  const mod = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  assert.ok(mod.checkOutput("list_libraries", { mode: "web", libraries: [{ type: "group", id: "6606399", name: "DarTwin", extra: 1 }] }).ok);
  assert.ok(!mod.checkOutput("list_libraries", { mode: "web", libraries: [{ type: "group", id: 6606399 }] }).ok, "id must be a string");
  assert.ok(!mod.checkOutput("list_libraries", { libraries: [] }).ok, "mode is required");
  assert.ok(!mod.checkOutput("get_children", { library: { type: "user", id: "1" }, parentKey: "K1", count: "1", children: [] }).ok, "count must be a number");
  assert.match(mod.checkOutput("item_fulltext", {}).error, /no output schema/);
});

test("--list-tools: the tools/list answer with server name and version, without an API key or network", async () => {
  const mod = await freshImport({ ZOTERO_API_KEY: "", ZOTERO_LOCAL: "false" });
  globalThis.fetch = async (url) => assert.fail(`no network for --list-tools: ${url}`);
  const j = await mod.listToolsJson();
  assert.equal(j.server.name, "zotero-annotations");
  assert.equal(j.transport, "stdio");
  assert.deepEqual(j.tools.map((t) => t.name).sort(), Object.keys(mod.toolSchemas).sort());
  const children = j.tools.find((t) => t.name === "get_children");
  assert.equal(children.inputSchema.type, "object");
  assert.ok(children.outputSchema.properties.children, "output schema included");
});

test("--list-tools as a process: the whole JSON arrives through a pipe (no cut-off), exit code 0", async () => {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, ["index.js", "--list-tools"], { encoding: "utf8", env: { ...process.env, ZOTERO_API_KEY: "", ZOTERO_LOCAL: "false" }, maxBuffer: 64 * 2 ** 20 });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(r.stdout.length > 65536, "larger than one pipe buffer, so a cut-off would show");
  assert.ok(j.tools.length >= 13);
});
