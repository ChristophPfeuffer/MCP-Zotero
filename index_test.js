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
// formatCreatorLines}. Extraction is separated from lookup (creatorsOfType,
// for "give me just the authors") and from full retrieval (creatorFields for
// a fixed-shape structured record e.g. CSV export; formatCreatorLines for a
// human-readable multi-line rendering) so each caller pulls only what it
// needs and none of them re-implements the grouping logic.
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

// formatCreatorLines — human-readable rendering, one line per role that is
// actually present. This is the direct fix for the ASVA55BZ bug: an
// editor-only item now renders "Editors: ...", and never "Authors: ...".

test("formatCreatorLines: a single-role list (authors only) renders one 'Authors:' line", async () => {
  const { formatCreatorLines } = await freshImport({});
  const lines = formatCreatorLines([
    { creatorType: "author", firstName: "Michael", lastName: "Grieves" },
    { creatorType: "author", firstName: "John", lastName: "Vickers" },
  ]);
  assert.deepEqual(lines, ["Authors: Grieves, Michael; Vickers, John"]);
});

test("formatCreatorLines: an editor-only list renders 'Editors:', never 'Authors:' — the direct ASVA55BZ regression test", async () => {
  const { formatCreatorLines } = await freshImport({});
  const lines = formatCreatorLines([
    { creatorType: "editor", firstName: "Edward", lastName: "Dingel" },
    { creatorType: "editor", firstName: "Susanne", lastName: "Solberg" },
  ]);
  assert.deepEqual(lines, ["Editors: Dingel, Edward; Solberg, Susanne"]);
  assert.ok(!lines.some((l) => l.startsWith("Authors:")));
});

test("formatCreatorLines: mixed roles render one line per role, in canonical order (authors, editors, seriesEditors, translators, ...)", async () => {
  const { formatCreatorLines } = await freshImport({});
  const lines = formatCreatorLines([
    { creatorType: "translator", lastName: "Translated" },
    { creatorType: "author", lastName: "Wrote" },
    { creatorType: "editor", lastName: "Edited" },
  ]);
  assert.deepEqual(lines, ["Authors: Wrote", "Editors: Edited", "Translators: Translated"]);
});

test("formatCreatorLines: a role absent from the input never produces an empty or blank line", async () => {
  const { formatCreatorLines } = await freshImport({});
  const lines = formatCreatorLines([{ creatorType: "author", lastName: "Grieves" }]);
  assert.equal(lines.length, 1);
  assert.ok(lines.every((l) => l.trim() !== "" && !l.endsWith(": ")));
});

test("formatCreatorLines: no creators at all renders an explicit '(none on record)', not silence or an empty array", async () => {
  const { formatCreatorLines } = await freshImport({});
  assert.deepEqual(formatCreatorLines(undefined), ["Authors: (none on record)"]);
  assert.deepEqual(formatCreatorLines([]), ["Authors: (none on record)"]);
});

test("formatCreatorLines: an unrecognized creatorType still gets its own labeled line rather than being silently dropped", async () => {
  const { formatCreatorLines } = await freshImport({});
  const lines = formatCreatorLines([{ creatorType: "castMember", lastName: "Someone" }]);
  assert.deepEqual(lines, ["castMember: Someone"]);
});

test("libraryTag renders nothing without _library, and a label with it", async () => {
  const { libraryTag } = await freshImport({});
  assert.equal(libraryTag({}), "");
  assert.equal(
    libraryTag({ _library: { type: "groups", id: "6606399", name: "DarTwin" } }),
    " | **Library**: DarTwin"
  );
  assert.equal(
    libraryTag({ _library: { type: "groups", id: "6606399", name: null } }),
    " | **Library**: groups/6606399"
  );
});

test("formatItemMetadata includes key fields and library tag", async () => {
  const { formatItemMetadata } = await freshImport({});
  const item = {
    key: "QRVTK22D",
    _library: { type: "groups", id: "6606399", name: "DarTwin" },
    data: {
      title: "Digital Twin Manufacturing Excellence",
      itemType: "journalArticle",
      date: "2014",
      creators: [{ firstName: "Michael", lastName: "Grieves" }],
      url: "https://example.com/paper",
      tags: [{ tag: "digital twin" }],
    },
  };
  const text = formatItemMetadata(item);
  assert.ok(text.includes("QRVTK22D"));
  assert.ok(text.includes("DarTwin"));
  assert.ok(text.includes("Grieves, Michael"));
  assert.ok(text.includes("https://example.com/paper"));
  assert.ok(text.includes("digital twin"));
});

test("formatItemMetadata: an editor-only item shows 'Editors:', never 'Authors:' — regression test for the live ASVA55BZ bug", async () => {
  const { formatItemMetadata } = await freshImport({});
  const item = {
    key: "ASVA55BZ",
    data: {
      title: "Some Edited Volume",
      itemType: "book",
      date: "2022",
      creators: [
        { creatorType: "editor", firstName: "Edward", lastName: "Dingel" },
        { creatorType: "editor", firstName: "Susanne", lastName: "Solberg" },
      ],
    },
  };
  const text = formatItemMetadata(item);
  assert.ok(text.includes("Editors: Dingel, Edward; Solberg, Susanne"));
  assert.ok(!/Authors:.*Dingel/.test(text), "editors must never appear on an Authors: line");
});

test("formatItemMetadata: mixed authors and editors both render, each under its own label", async () => {
  const { formatItemMetadata } = await freshImport({});
  const item = {
    key: "MIXED01",
    data: {
      title: "A Book With Both Authors And An Editor",
      itemType: "book",
      date: "2020",
      creators: [
        { creatorType: "author", firstName: "Michael", lastName: "Grieves" },
        { creatorType: "editor", firstName: "Edward", lastName: "Dingel" },
      ],
    },
  };
  const text = formatItemMetadata(item);
  assert.ok(text.includes("Authors: Grieves, Michael"));
  assert.ok(text.includes("Editors: Dingel, Edward"));
});

test("formatItemMetadata: an item with no creators at all still renders an explicit '(none on record)' line, not silence", async () => {
  const { formatItemMetadata } = await freshImport({});
  const item = {
    key: "NOCREATORS",
    data: { title: "Anonymous Report", itemType: "report", date: "2019", creators: [] },
  };
  const text = formatItemMetadata(item);
  assert.ok(text.includes("Authors: (none on record)"));
});

// formatItemSummary — the second (compact, one-line-per-item) call site that
// used to go through the same buggy formatCreators. Unlike formatItemMetadata,
// this view is deliberately author-only (its own label is "**Authors**:"; it
// has no "**Editors**:" line and isn't meant to grow one) — used to render
// search-result listings via items.map(formatItemSummary).join(...). So the
// fix here isn't "surface every role" like formatCreatorLines; it's
// creatorsOfType(d.creators, "author") with the same explicit
// "(none on record)" fallback, never a silent/empty Authors line.

test("formatItemSummary: an author-only item lists them under '**Authors**:'", async () => {
  const { formatItemSummary } = await freshImport({});
  const item = {
    key: "QRVTK22D",
    data: {
      title: "Digital Twin Manufacturing Excellence",
      itemType: "journalArticle",
      date: "2014",
      creators: [
        { creatorType: "author", firstName: "Michael", lastName: "Grieves" },
        { creatorType: "author", firstName: "John", lastName: "Vickers" },
      ],
    },
  };
  const text = formatItemSummary(item);
  assert.ok(text.includes("**Authors**: Grieves, Michael; Vickers, John"));
});

test("formatItemSummary: an editor-only item shows '**Authors**: (none on record)' — this compact view deliberately never surfaces editors", async () => {
  const { formatItemSummary } = await freshImport({});
  const item = {
    key: "ASVA55BZ",
    data: {
      title: "Some Edited Volume",
      itemType: "book",
      date: "2022",
      creators: [
        { creatorType: "editor", firstName: "Edward", lastName: "Dingel" },
        { creatorType: "editor", firstName: "Susanne", lastName: "Solberg" },
      ],
    },
  };
  const text = formatItemSummary(item);
  assert.ok(text.includes("**Authors**: (none on record)"));
  assert.ok(!text.includes("Dingel"), "editors must not leak onto the Authors line in the compact view");
});

test("formatItemSummary: a mixed authors+editors item lists only the authors on the '**Authors**:' line, silently dropping neither but showing neither editors", async () => {
  const { formatItemSummary } = await freshImport({});
  const item = {
    key: "MIXED01",
    data: {
      title: "A Book With Both",
      itemType: "book",
      date: "2020",
      creators: [
        { creatorType: "author", firstName: "Michael", lastName: "Grieves" },
        { creatorType: "editor", firstName: "Edward", lastName: "Dingel" },
      ],
    },
  };
  const text = formatItemSummary(item);
  assert.ok(text.includes("**Authors**: Grieves, Michael"));
  assert.ok(!text.includes("Dingel"));
});

test("formatItemSummary: no creators at all also renders '(none on record)', never silence or a blank Authors line", async () => {
  const { formatItemSummary } = await freshImport({});
  const item = {
    key: "NOCREATORS",
    data: { title: "Anonymous Report", itemType: "report", date: "2019", creators: [] },
  };
  const text = formatItemSummary(item);
  assert.ok(text.includes("**Authors**: (none on record)"));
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

test("getAccessibleLibraries in local mode returns a single fixed library without any network call", async () => {
  const { getAccessibleLibraries } = await freshImport({ ZOTERO_LOCAL: "true" });
  globalThis.fetch = async () => {
    throw new Error("should not be called in local mode");
  };
  const libs = await getAccessibleLibraries();
  assert.deepEqual(libs, [{ type: "users", id: "0", name: "Local Zotero library" }]);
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
// Schema-level validation — exercises the ACTUAL registered Zod inputSchema
// objects (via the exported `server`), not just the JS-level helper
// functions above. This is what the real MCP SDK runs before a tool handler
// is ever invoked, so it's the layer that should catch wrong JS *types*
// (e.g. a number where a string was expected) — the JS-level helpers above
// exist for *semantic* checks (blank, cross-field pairing) that a flat,
// single-field Zod schema can't express on its own.
//
// Caveat: this sandbox has no network access, so these run against a local
// stub of Zod's chainable API (trim/min/int/positive/optional/parse) rather
// than the real npm package. The stub mirrors documented Zod semantics for
// exactly the methods used here; it is not a substitute for running
// `npm test` against the real dependency after deploying.
// ---------------------------------------------------------------------------

test("search_items schema: query rejects empty and whitespace-only strings", async () => {
  const { server } = await freshImport({});
  const querySchema = server.tools["search_items"].config.inputSchema.query;
  assert.throws(() => querySchema.parse(""));
  assert.throws(() => querySchema.parse("   "));
});

test("search_items schema: query trims valid input", async () => {
  const { server } = await freshImport({});
  const querySchema = server.tools["search_items"].config.inputSchema.query;
  assert.equal(querySchema.parse("  Digital Twin  "), "Digital Twin");
});

test("search_items schema: query rejects a non-string type (e.g. a number)", async () => {
  const { server } = await freshImport({});
  const querySchema = server.tools["search_items"].config.inputSchema.query;
  assert.throws(() => querySchema.parse(123), /Expected string/);
});

test("search_items schema: limit rejects 0, negative, and non-integer values", async () => {
  const { server } = await freshImport({});
  const limitSchema = server.tools["search_items"].config.inputSchema.limit;
  assert.throws(() => limitSchema.parse(0));
  assert.throws(() => limitSchema.parse(-5));
  assert.throws(() => limitSchema.parse(2.5));
});

test("search_items schema: limit accepts a valid positive integer, and is optional", async () => {
  const { server } = await freshImport({});
  const limitSchema = server.tools["search_items"].config.inputSchema.limit;
  assert.equal(limitSchema.parse(5), 5);
  assert.equal(limitSchema.parse(undefined), undefined);
});

test("search_items schema: limit rejects a non-number type (e.g. a numeric string)", async () => {
  const { server } = await freshImport({});
  const limitSchema = server.tools["search_items"].config.inputSchema.limit;
  assert.throws(() => limitSchema.parse("5"), /Expected number/);
});

test("search_items schema: tag trims but stays optional (blank tag is a schema-valid, app-level 'no filter' case)", async () => {
  const { server } = await freshImport({});
  const tagSchema = server.tools["search_items"].config.inputSchema.tag;
  assert.equal(tagSchema.parse(undefined), undefined);
  assert.equal(tagSchema.parse("  digital twin  "), "digital twin");
  assert.equal(tagSchema.parse("   "), ""); // schema-valid; resolveSearchTag() turns this into "no filter"
});

test("item_metadata / item_fulltext / get_children schema: item_key rejects blank, trims valid input", async () => {
  const { server } = await freshImport({});
  for (const tool of ["item_metadata", "item_fulltext", "get_children"]) {
    const schema = server.tools[tool].config.inputSchema.item_key;
    assert.throws(() => schema.parse(""), `${tool}.item_key should reject ""`);
    assert.throws(() => schema.parse("   "), `${tool}.item_key should reject whitespace-only`);
    assert.equal(schema.parse("  QRVTK22D  "), "QRVTK22D", `${tool}.item_key should trim valid input`);
  }
});

test("get_annotations schema: attachment_key rejects blank, trims valid input", async () => {
  const { server } = await freshImport({});
  const schema = server.tools["get_annotations"].config.inputSchema.attachment_key;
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
  const { server } = await freshImport({});
  const schema = server.tools["search_items"].config.inputSchema.stop_at_first_partial;
  assert.equal(schema.parse(true), true);
  assert.equal(schema.parse(false), false);
  assert.equal(schema.parse(undefined), undefined);
});

test("audit_index_coverage tool schema includes stop_at_first_partial", async () => {
  const { server } = await freshImport({});
  const schema = server.tools["audit_index_coverage"].config.inputSchema.stop_at_first_partial;
  assert.ok(schema);
  assert.equal(schema.parse(false), false);
});

test("search_items schema: check_library_coverage is an optional boolean", async () => {
  const { server } = await freshImport({});
  const schema = server.tools["search_items"].config.inputSchema.check_library_coverage;
  assert.equal(schema.parse(true), true);
  assert.equal(schema.parse(false), false);
  assert.equal(schema.parse(undefined), undefined);
  assert.throws(() => schema.parse("true"), /Expected boolean/);
});

test("audit_index_coverage tool is registered with library scoping params", async () => {
  const { server } = await freshImport({});
  const tool = server.tools["audit_index_coverage"];
  assert.ok(tool, "audit_index_coverage should be registered");
  assert.ok(tool.config.inputSchema.library_type);
  assert.ok(tool.config.inputSchema.library_id);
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

test("auditLibraryCompleteness: checkNoIndex and checkPartial both false skips the index-audit fetch entirely", async () => {
  const { auditLibraryCompleteness } = await freshImport({ ZOTERO_API_KEY: "k", ZOTERO_LOCAL: "false" });
  globalThis.fetch = fakeFetchQueue([
    // only the no-attachment call should happen
    { status: 200, body: JSON.stringify([]) },
  ]);
  const result = await auditLibraryCompleteness("group", "6606399", { checkNoIndex: false, checkPartial: false });
  assert.ok(result.noAttachment);
  assert.equal(result.indexAudit, null);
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
  assert.ok(text.includes("Case 2 & 3"));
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
  const { server } = await freshImport({});
  const schema = server.tools["search_items"].config.inputSchema;
  for (const field of ["check_no_attachment", "check_no_index", "check_partial"]) {
    assert.equal(schema[field].parse(true), true);
    assert.equal(schema[field].parse(false), false);
    assert.equal(schema[field].parse(undefined), undefined);
  }
});

test("audit_index_coverage tool schema includes check_no_attachment / check_no_index / check_partial", async () => {
  const { server } = await freshImport({});
  const schema = server.tools["audit_index_coverage"].config.inputSchema;
  for (const field of ["check_no_attachment", "check_no_index", "check_partial"]) {
    assert.ok(schema[field], `${field} should be present`);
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
