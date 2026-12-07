# Handoff — MCP source selection (Web / local / hybrid), status 2026-12-06

Written on the Mac mini at the end of steps 1–2. It replaces the "MCP
changes" part of `docs/handoff-mcp-local-web-auto.md` (2026-12-05), which
stays for its plugin contract and measurements. Background and measurements:
`docs/design-local-web-sync.md`; plugin: `zotero-plugin/README.md`.

## How to work (Uwe's rules)

- Talk German with Uwe; code, comments and docs in English.
- Step by step: present a plan, wait for Uwe's approval at each step.
- Say "I don't know" rather than guess.
- Never commit — Christoph reviews and commits.
- Every decision in the code gets a `Decision:` / `Why:` / `Alternatives:`
  comment and a row in `docs/design-decisions.md`.
- Zotero group DarTwin = `groups/6606399`.
- Node on the Mac mini: `~/Library/Application Support/node/node-v24.21.0-darwin-arm64/bin`
  (not on `PATH` by default).

## State of the working tree (uncommitted, Mac mini)

Changed: `index.js`, `index_test.js`, `README.md`, `docs/design-decisions.md`,
`install.js`, `zotero-write.js`, `tools/compare-local-web.mjs`, `.gitignore`.
New: `source.js`, `source_test.js`, this file — plus the files of 2026-12-05
(`zotero-plugin/`, `tools/build-zotero-plugin.mjs`, `tools/check-sync-state.mjs`,
`tools/sync-roundtrip.mjs`, `zotero-plugin_test.js`, `docs/design-local-web-sync.md`,
`docs/handoff-windows-sync-plugin.md`, `docs/handoff-mcp-local-web-auto.md`).

Tests: 427 pass with

```
node --test index_test.js files_test.js document_test.js assess_test.js zotero-write_test.js zotero-plugin_test.js install_test.js source_test.js installer/*.test.cjs
```

`tools/sync-roundtrip.mjs` (the plugin round trip) stays in `tools/` but is
not a unit test: its name doesn't match `node --test`'s patterns, so `npm
test` and the installer don't run it. With Zotero running and the plugin
installed it **writes to DarTwin** (a test collection, note and annotation,
deleted at the end) and waits for an "Allow" click in Zotero. Run it only
when Uwe wants it. The installer checks the plugin read-only instead
(`checkPlugin` in `install.js`: committed `.xpi` current, plugin installed
and up to date; reports only, never stops).

## Done

### Step 1 — output fields aligned with Zotero, full-text error fix

Rule (Uwe, 2026-12-06): fields as Zotero names them, unless there was a reason
to differ. Where the MCP adds to Zotero's value, the name stays; where it gives
less, the name says so.

- Items: `creators` and `tags` exactly as Zotero gives them (no grouping by
  role, no `automaticTags`); where published under the item type's own field
  (`publicationTitle`, `bookTitle`, …, incl. `sessionTitle`); `title` and
  `filename` apart; summary abstract as `abstractExcerpt` (+ `abstractTruncated`);
  `meta.createdByUser` (My Library: the key owner, `libraryOwner: true`) and
  `meta.numChildren`; detail `all` as `data` / `meta` (no `version`: local
  versions are not Web versions). Gone: `source {field, value}`, `addedBy`,
  `fields` (detail `all`), `automaticTags`.
- Annotations: `annotationType`, `annotationColor`, `annotationText`,
  `annotationComment`, `tags`, `dateAdded`, `createdByUser`; own fields
  `page`, `link` unchanged (the DarTwin skills use only these two).
- `resolveFullText`: only a 404 means "no index" / "not found"; any other
  failure (403, 5xx, network) is thrown. Before, a server error read as
  "no full-text index", or even "Confirmed: … does not exist".
- Tool descriptions, README, `design-decisions.md` follow.

### Step 2 — one place for the source (no behaviour change)

- `source.js`: base URLs, API key header, data kinds (`items`, `fulltext`,
  `file`, `schema`, `libraries`), `createSources({mode, apiKey})` with an
  `AsyncLocalStorage` context: `current()`, `forKind(kind)`, `run(src, fn)`,
  `headers(src)`. No module state (tests import `index.js` afresh).
- `index.js`: all 21 uses of `USE_LOCAL` / `BASE_URL` replaced. `defineTool`
  runs every handler in `sources.run(sources.configured, …)`; jobs started by
  a tool inherit the context. `singleFetch` asks `fulltext` for `/fulltext`
  paths, else `items`; `fetchAttachmentFile` → `file`; `schemaFetch` →
  `schema`; library list and key → `libraries`. Error hints decide local/Web
  from the URL (`isLocalUrl`).
- Caches per source: `trashCache` key `<base> <library>`,
  `librariesPromises` per base (a local version must never go to the Web API
  as `If-Modified-Since-Version`; the user library id is `0` locally).
- `zotero-write.js` uses `WEB_BASE`; `source.js` is in the installer's
  `APP_FILES` and in the build hash (`CODE_FILES`).
- `source_test.js`: context, parallel calls, kinds, key header, "no other
  file names a base URL", cache separation, `defineTool` context, tag order.
- Tags sorted by code point in both modes (`sameMeta`), as the Web API does
  (Uwe, 2026-12-06).

Checked against real Zotero (`tools/compare-local-web.mjs`): every tool gives
the same in both modes except the expected `list_libraries` mode / user
library id. The script's "trashed" keys (`GTHPXP59`, `W8CZJKRY`) no longer
exist — Uwe emptied the DarTwin trash on 2026-12-06 — so those three cases
now compare two 404s; the script needs new keys for trashed items.

## Decisions (Uwe, 2026-12-05/06)

| Topic | Decision |
|---|---|
| Main source | Web API; local only when the plugin confirms the library is in sync |
| Mode name | `hybrid` (replaces the proposal `auto`); default; per data kind local or Web, whichever is faster, when verified |
| Setting | `ZOTERO_SOURCE` = `web` / `hybrid` / `local` (name still a proposal); `ZOTERO_LOCAL=true` keeps meaning `local` |
| Passing the source | `AsyncLocalStorage` context set in `defineTool` (option B) |
| Result field | Uwe wants provenance in the existing name `source`, not a new field: `source: {zotero: "local"|"web"}`, plus `reason` only when `hybrid` fell back to the Web API; no `webVersion` (a job keeps its checked version in its job file). `source` on items is now free (step 1). Not built yet; confirm the exact shape with Uwe in step 3, including documents, whose head has `source: "file-pdf"|"file-html"|"zotero-index"` today (proposal: `source.text`) |
| Timeouts | measured maximum × 2.5: sync trigger 5 s, `sync-state` ≈ 65 ms, Web version request ≈ 3.8 s; then Web API |
| Check cache | a positive check (plugin: nothing pending; Web: 304 for `libraryVersion`) is kept 30 s in memory, per library |
| Installer | checks read-only whether the plugin answers and is up to date, prints an install hint otherwise; never stops (done) |
| Full text | may be read locally in `hybrid`: a Web full-text upload raises the library version (full-text versions are in the library's sequence, e.g. TJW75D5N: full text 13195, item 13194), so the 304 check sees it; local is never behind ("if it is online, it is local too") |
| Files | local storage when its MD5 equals the metadata's `md5` (already so in `assessmentFile`) |
| Writes | always Web API |

## Next: step 3 — `hybrid` (not started)

1. Plugin client in `source.js` (or a sibling module): `GET
   /mcp-zotero/sync-state`, `POST /mcp-zotero/sync`, contract as in
   `docs/handoff-mcp-local-web-auto.md` ("Plugin contract"), Node's fetch (no
   browser user agent, no `Origin`).
2. `chooseSource(library)` as in the old handoff §3, with the timeouts above
   and the 30 s cache; result `{verified, reason}`.
3. Policy per data kind in `forKind`: `libraries` always Web (key owner,
   ids); `schema` Web; `items`, `fulltext`, `file` local when verified.
4. Choose in `defineTool` once per call for the tools that gain (bulk:
   `search_items`, `audit_index_coverage`, `list_items_by_added`, the
   assessment jobs); single lookups stay Web. A table tool → check, with a
   test that every tool has an entry. Jobs: choose at job start, store it in
   the job, re-establish on `resume`.
5. User library id: map `users/<userID>` ↔ `users/0` for local reads; results
   always show the Web id.
6. Items in the trash: whether the local API answers a lookup by key for a
   trashed item could not be re-checked (trash now empty). If not, such
   lookups go to the Web API.
7. Result field `source` (see Decisions), README section, `design-decisions.md`
   rows.
8. Tests with the fake fetch (cases in the old handoff §5), then measure
   `hybrid` vs `web` on the Mac mini; Windows.

## Open points

- Exact shape of `source` in results (above).
- `tools/compare-local-web.mjs`: new keys for trashed items.
- `dartwin-cited-references` skill: says `item_fulltext` needs the
  attachment's key; it also takes the parent's now. Uwe updates the skill
  (its source is not on the Mac mini).
- Zotero on the Mac mini is 10.0.10 since 2026-12-06; the plugin had to be
  reinstalled after the update (cause unknown). Watch for this on Windows
  (Uwe's run, Monday 2026-12-07: `docs/handoff-windows-sync-plugin.md`).
- A sync with many files (202 path) is still not measured.
