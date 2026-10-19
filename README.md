# MCP-Zotero
Zotero MCP Server

## Installation

Double-click the launcher for your system (same folder as `install.js`):

- **Windows:** `installWIN.cmd`
- **macOS:** `installMAC.command` (if macOS blocks it: open Terminal, type
  `bash `, drag the file in, press Enter)

The launcher picks Node.js by three rules (minimum for this installer: 22.13, required by `pdfjs-dist` for the PDF analysis):

1. a new-enough copy in the shared Node folder `%LOCALAPPDATA%\node` (macOS:
   `~/Library/Application Support/node`) is used;
2. a too-old copy there is replaced: the newest LTS is downloaded, Claude
   Desktop is re-pointed to it, then the old copy is deleted (kept if
   re-pointing fails);
3. with no copy there, an installed Node.js (PATH, Program Files/nvm-windows;
   macOS: Homebrew/nvm) is used if it passes a compatibility test (version,
   npm, the installer tests); otherwise the newest LTS is downloaded into the
   shared folder.

Why: each run decides from what is on disk and its own minimum, so installers
with different minimums can share the folder without a remembered choice that
one installer could undo for the others. A too-old shared copy is replaced
rather than swapped for an installed Node.js because the shared folder only
changes when an installer changes it, while an installed Node.js can be
upgraded, moved or removed by its own installer. Other installers may run the
same Node.js; when a copy is replaced, only Claude Desktop entries are
re-pointed.

Downloads: only the build for this system, SHA-256 verified, no admin rights.
`MCP_NODE_CHANNEL=current` picks the newest Current release;
`MCP_NO_NODE_DOWNLOAD=1` disables the download.

`install.js` then:

1. runs `npm ci` (if needed) and the test suite in this repo — nothing is
   installed if a test fails;
2. installs `index.js`, `document.js`, `pdf-engine.js`, `package.json` and `package-lock.json` to
   `%LOCALAPPDATA%\zotero-mcp` (macOS: `~/Library/Application Support/zotero-mcp`)
   and runs `npm ci --omit=dev` there when the dependencies changed. The repo
   is only the source;
3. writes the Claude Desktop entry `zotero` (Windows: via
   `%LOCALAPPDATA%\node-wrapper\node-wrapper.cmd`; macOS: absolute Node path).

Every file and the Claude Desktop entry are compared first: unchanged ones are
left alone, and you're only asked when something would change. The Claude
Desktop config is backed up before each write.

The first run asks for the install folders (Enter keeps the default), the mode
(Web API or local Zotero app) and the API key; later runs reuse them.
`--change-locations` / `--change-settings` re-ask; `NEW_API_KEY=<key>` replaces
the key. A previous copy somewhere else (e.g. in the vault) is reported and
left for you to delete.

The files in `installer/` and both launchers are shared: identical copies ship
with every installer that uses the shared Node folder (the launchers differ
only in `MIN_NODE`). Change them in one repository, then copy the change to the
others.

If Zotero can't be reached, tool errors say why (e.g. "the Zotero desktop app
does not seem to be running", DNS, TLS or timeout problems) instead of
Node's bare "fetch failed".

## Output (JSON)

`search_items`, `list_items_by_added`, `item_metadata`, `get_children`,
`get_annotations`, `list_libraries` and `list_item_fields` answer with one
compact JSON object. Keys are Zotero's technical field names (`publicationTitle`,
`DOI`, …) — no translated labels. Hints and warnings are in `notes`, failures of
single libraries in `errors`. Libraries are given as `{type, id, name?}`; the ID
form (`groups/6606399`) is what `zotero://select/...` links use.
`item_fulltext` (status line + raw text) and `audit_index_coverage` (report)
stay plain text.

Three levels for items (`search_items`, `list_items_by_added`, `item_metadata`):

- `detail: "summary"` (default for search and list): key, library, type, title,
  creators by role, date, source, DOI, abstract excerpt, tags, added (date/user),
  number of child items.
- `detail: "all"` (default for `item_metadata`): no names listed in the code —
  everything non-empty Zotero returns for the item: all data fields (in Zotero's
  order) and all meta properties, plus creators by role, tags (manual and
  automatic separately) and who added it. New Zotero fields appear automatically.
- `fields: ["volume", "pages", "DOI", "numChildren"]`: any names, matched per item
  against what that item actually has — computed names first (`creators` by role,
  `tags`, `addedBy`), then data fields, then meta properties (`numChildren`,
  `parsedDate`, `creatorSummary`, …). Per item the value, `null` if the item has
  the property but it's empty, and the name under `notInType` if it doesn't.
  Names found in none of the returned items are reported in `notes`, with a hint
  for wrong capitalisation (`doi` → `DOI`). No fixed list of allowed names.

`list_item_fields` shows which fields exist (all, or per `item_type` with its
creator roles). With `locale` (e.g. `de-DE`) it also returns Zotero's display
names in that language.

## Full text: search, outline, evidence (`item_fulltext`, `get_document_element`)

`item_fulltext` without extra parameters returns Zotero's text index as before
(plain text with an indexing status line). With `query` or `outline: true` it
downloads the original file and analyses it, answering in JSON:

- **Download:** `GET …/items/<attachment>/file`. Zotero redirects to its file
  storage; that request is made **without** the API key. Files are cached by MD5
  in `cache/` next to `index.js`; the MD5 is checked against Zotero's metadata.
- **PDF (pdf.js):** text with positions and fonts → columns (gutter), reading
  order (left column, then right; full-width rows like titles and wide tables
  in between), footnotes and running heads/page numbers kept out of the text
  flow, paragraphs, headings (by font size/weight/numbering), tables (rows of
  aligned cells — no caption needed), images (embedded image objects) and
  drawings (areas of drawn lines). Text inside a figure belongs to the figure,
  not to the paragraphs.
- **Web snapshots (parse5):** headings, paragraphs, tables, images straight from
  the HTML (also from Zotero's ZIP snapshots). No page numbers.
- **Fallback:** no stored file, a link-only attachment, or a file that can't be
  analysed → Zotero's text index, with the reason in `notes`. Zotero's own
  messages (partial index, …) are always passed on.

Parameters: `query` (exact, case-insensitive phrase or list of phrases — also
matches words split by a line-break hyphen; 0 hits means the phrase doesn't
occur), `context` (paragraphs before/after each hit, at least 1, default 1),
`scope: "section"` (the whole chapter of each hit instead), `max_hits` (default
10; `totalHits`/`hitPositions` always cover all), `outline` (headings with their
first sentence, plus all tables/figures), `source` (`auto`/`file`/`index`).

Every block and element has a `status`: `original` (content and structure as in
the source), `inferred` (content from the source, structure derived from the
layout — check with the evidence image), `unidentified` (no interpretation,
image only). `position` is the physical PDF page counted from 0. Text is
normalized silently: accents stored next to their letter are put back on it
(`J ́erˆome` → `Jérôme`), ligatures are split (`ﬁ` → `fi`).

**Headings and numbering.** A numbered heading is judged by its sequence, not
its label alone: `C.` after `A.`/`B.` is the third section (not Roman 100),
levels follow the nesting of the open sequences (`I.` → `A.` → `1)`), dotted
numbers (`1.2`, `A.1`) their depth. A label that neither continues nor starts a
sequence, on a line without other heading cues (size, bold), is treated as text.

**Items instead of attachments.** `item_key` can also be a parent item: its PDF
(else web snapshot) is used. A **book section without its own file** is read
from its book — found via Zotero's "Related" link, else a book with the same
ISBN or title in the accessible libraries — and narrowed to the chapter by its
page range (the PDF's page labels, else printed page numbers in the running
heads), else by its title as a heading. How it was resolved and located is
in `resolvedFrom`, `part` and `notes`; if the chapter can't be located, the
whole book is used and `notes` says so.

`get_document_element` returns one element (`element_id` from the outline) as
JSON plus an image of exactly that area rendered from the PDF, or a whole page
(`position`) — the evidence for anything `inferred`.

Libraries: `pdfjs-dist` (Mozilla), `@napi-rs/canvas` (rendering; prebuilt
binaries for Windows/macOS), `parse5`. They're loaded lazily — without them the
server still runs and `item_fulltext` falls back to the index. Needs Node.js
22.13+ (pdf.js).

## Filtering by date added / added by

Zotero's API cannot filter on `dateAdded` or on who added an item server-side
(it only offers `sort=dateAdded` / `sort=addedBy`; `since` is a library version,
not a date). This server therefore filters client-side.

- **`list_items_by_added`** — lists items newest-added first, no text query needed.
  Parameters: `added_after`, `added_before`, `added_by`, `item_type`,
  `top_level_only` (default `true`), `limit` (default 25 per library), plus
  `library_id` / `library_type`. It stops paging as soon as it passes
  `added_after`, so "added since last week" costs one or two requests.
- **`search_items`** accepts the same `added_after` / `added_before` / `added_by`
  and applies them to the text matches (requested newest-added first).
- Search results and `item_metadata` show `Added: <dateAdded> by <user>`.

Semantics:

- Dates are ISO 8601. `YYYY-MM-DD` is interpreted in UTC and is inclusive:
  start of day for `added_after`, end of day for `added_before`.
- `added_by` is an exact, case-insensitive match on username, display name or
  numeric user ID, taken from `meta.createdByUser`. Items in My Library carry no
  such field and count as added by the API key's owner (Web API mode only).

Guards (each turns a silent wrong answer into a visible warning):

- invalid dates or `added_after` > `added_before` → error naming the parameter
- items without a parseable `dateAdded` → counted and reported
- no "added by" information returned for a library (e.g. the local API not
  exposing it) → the report states the user filter could not be applied,
  instead of showing an empty result
- response not in `dateAdded` order → early stop disabled, full scan, noted
- a library that fails to load → listed under errors; `limit` reached → noted

## Annotations (`get_annotations`)

The Web API returns at most 100 objects per request. One number decides how
many annotations a call fetches:

- **Zotero's total** — a count request (`itemType=annotation&limit=1`) reads
  the `Total-Results` header; exactly that many are fetched.
- **`max_annotations`** (default 500) — used only when there is no usable
  header, as a safety cap. If the cap is reached with more likely remaining,
  the status asks whether to continue, with one call:
  `get_annotations(start=<offset>, max_annotations=<n>)` — omit `max_annotations`
  for 500 more.

Each annotation shows, when Zotero has the value:

- `Page` — the printed page label (journal pagination, e.g. `345` or `iv`)
- `Position` — the physical page in the PDF file, counted from 0
  (`annotationPosition.pageIndex`); left out if missing or unparseable

Checks on every page and on the count:

- empty page → stop (with a count: reported as a mismatch)
- page with items but no annotation → stop: the `itemType=annotation` filter
  was not applied, so paging on would only fetch other child items
- non-annotation children mixed into a page → skipped and counted
- count request's sample item is not an annotation → the header is not
  trusted as an annotation count
- missing or non-numeric `Total-Results` → always named in the status block

`get_children` keeps its single request of up to 100 children.

## Tests

```
node --test
```

Launcher scenarios (the Node.js rules above, in a throw-away folder): double-click
`testMAC.command` / `testWIN.cmd`, or `npm run test:launcher` (macOS/Linux).
