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
2. installs the program files (`index.js`, `source.js`, `document.js`, `pdf-engine.js`,
   `zotero-write.js`, `analysis-fingerprint.js`, `assess.js`, `assess-worker.js`,
   `jobs.js`, `build-info.js`), `package.json` and `package-lock.json` to
   `%LOCALAPPDATA%\zotero-mcp` (macOS: `~/Library/Application Support/zotero-mcp`)
   and runs `npm ci --omit=dev` there when the dependencies changed. The repo
   is only the source;
3. records the git commit and code hash of the installed files in
   `install.json` (writing assessment runs need code that is in git, see below);
4. writes the Claude Desktop entry `zotero` (Windows: via
   `%LOCALAPPDATA%\node-wrapper\node-wrapper.cmd`; macOS: absolute Node path),
   setting `ZOTERO_CONCURRENCY` (automatic: half the physical CPU cores, at
   least 1, at most a quarter of the memory at 300 MB per worker; when the
   entry already has another value, both are shown and you choose — Enter takes
   the automatic one) and adding `ZOTERO_DATA_DIR` (`~/Zotero`, if it has a
   `storage` folder) when missing — a value you set is kept.

Every file and the Claude Desktop entry are compared first: unchanged ones are
left alone, and you're only asked when something would change. The Claude
Desktop config is backed up before each write.

The installer first prints which Claude Desktop config file it uses. On
Windows it asks Windows whether Claude Desktop is installed as a package
(`Get-AppxPackage`; Store, WinGet and claude-setup.exe all install it that
way). If so, it uses that package's file,
`%LOCALAPPDATA%\Packages\<PackageFamilyName>\LocalCache\Roaming\Claude\claude_desktop_config.json`,
even if it doesn't exist yet. A `%APPDATA%\Claude\claude_desktop_config.json`
beside it isn't read by Claude Desktop (its "Edit Config" button may still
open it); the installer reports it and leaves it alone. Without a package, if
several files exist, it takes the one that already has the "zotero" entry; if
that doesn't decide, it lists them (newest first) and asks.
`tools/check-sync-state.mjs` and `tools/compare-local-web.mjs` read the API
key from the same file.

The first run asks for the install folders (Enter keeps the default), the mode
(Web API or local Zotero app) and the API key; later runs reuse them. A Web API
entry without a key is asked for its key on every run until one is set; a key
the "zotero" entry holds in another config file is offered first.
`--change-locations` / `--change-settings` re-ask; `NEW_API_KEY=<key>` replaces
the key. A previous copy somewhere else (e.g. in the vault) is reported and
left for you to delete.

Without Claude Desktop (no Claude package or app folder and no config file),
the installer installs the files for another MCP client and writes no Claude
Desktop config. The install folders are remembered through the install
folder's `install.json`; mode and key are asked on every run.

At the end of every run, with or without Claude Desktop, the installer prints
the server information to copy into any MCP client: the transport (stdio — the
client starts the server; there is no network address), the client entry in
the `mcpServers` format (the API key shown as `<your Zotero API key>`; secrets
are never printed) and the command that prints every tool's schemas:

```
<node or node-wrapper> <install folder>/index.js --list-tools
```

`--list-tools` prints, as JSON, what an MCP client gets from `tools/list`
(the server's name and version and every tool with its description and
`inputSchema`), plus each JSON tool's `outputSchema` (see "Output (JSON)"). It needs no API key,
no network and no Zotero. Another client or AI can build its own interface
from it.

The files in `installer/` and both launchers are shared: identical copies ship
with every installer that uses the shared Node folder (the launchers differ
only in `MIN_NODE`). Change them in one repository, then copy the change to the
others.

If Zotero can't be reached, tool errors say why (e.g. "the Zotero desktop app
does not seem to be running", DNS, TLS or timeout problems) instead of
Node's bare "fetch failed".

## Text-layer assessment (`assess_attachments`, `assessment_job`)

Checks the text layer of many PDF attachments and records the result in Zotero,
as a background job inside the MCP (one unit per PDF attachment):

- **Tags** on the attachment: one `text:` tag per page class found
  (`text:plausible`, `text:ocr`, `text:repaired`, `text:image-only`),
  `text:garbled` when the whole text fails the language test, `text:no-file`,
  `text:error`, and `MCP-build:<commit>` naming the build. No tag means not
  assessed. There is no "in progress" tag: an attachment keeps its last
  complete assessment until the new one is written (the note first, the tags
  last), and an unchanged result writes nothing. Where a run stopped is in the
  job; a note whose marker doesn't match the tags (cut off between the two, or
  a changed file) is reported as `noteMismatch`. Only these tags are ever
  replaced; every other tag stays (also one that merely starts with `text:`).
- **Note** under the parent item, only when there is a finding: page ranges per
  class, characters not repaired, blocks of undecodable characters, the
  whole-text check, Zotero's index, what to do. The last line is a marker
  (`zotero-mcp:text-assessment attachment=… md5=… analysis=… commit=… checked=…
  lines=…`). The MCP's content wins — a person may add comments, not delete:
  if the MCP's original can be rebuilt (checked by the line hashes), the job
  reports the changes line by line, puts deleted MCP lines back, restores a
  changed MCP line with the person's version kept right below it, keeps added
  lines (with their formatting), and adds " [modified]" to the title; the note
  stays the MCP's. Otherwise the note gets " [modified]", is released (the MCP
  never touches it again), and a new note is written. Notes without the marker are never
  touched. PDFs without a parent item are reported and skipped.
- **Jobs:** `assess_attachments` (item keys, a collection, a tag, or the whole
  library; `dryRun` default true) returns at once with a job id;
  `assessment_job` shows progress, class distribution, time per PDF and peak
  memory, and can `resume` (also after a restart: the job is persisted in
  `CACHE_DIR/jobs`), `cancel` and `decide`. Attachments assessed by another
  build wait for the user's decision (`keep` or `rerun`); on `rerun` the note
  is updated first (its marker then names the new build), the tags last, so
  note and tags never name different builds. Attachments this build already
  assessed are skipped (`current`) unless the job is started with `recheck`
  or the file changed since the MCP's note was written (its MD5 is in the
  marker; PDFs without a finding have no note, there only `recheck` helps).
- **Files:** read from Zotero's local storage (`ZOTERO_DATA_DIR/storage`) when
  they are there with Zotero's MD5, else downloaded — never from a cache.
- **Analysis** in `ZOTERO_CONCURRENCY` worker threads (set by the installer, see
  above; 2 when it is missing; per job
  `concurrency`), at most the machine's physical CPU cores (logical cores if
  the physical ones can't be found out): each worker analyses one PDF at a
  time on one core, more workers only share cores. `assessment_job` reports
  `physicalCores` and the limit `maxConcurrency`.
- **Job files** (`CACHE_DIR/jobs`) of finished jobs are removed 7 days after
  they finished, checked whenever a job starts; interrupted jobs and jobs
  waiting for a decision stay.
- **Zotero requests** of a job (download, full-text index, notes, tags) share 4
  slots, however many workers run: Zotero asks clients to make "no more than 4
  concurrent requests" ([Web API v3, Rate Limiting](https://www.zotero.org/support/dev/web_api/v3/basics)).
  Loading, analysis and follow-up run as stages; between loading and analysis
  at most as many PDFs wait as there are workers.
- **Rate limiting on reads:** every Web API read of every tool keeps Zotero's
  `Backoff` header (no requests for that long) and retries a `429`/`503` after
  `Retry-After` or with exponential backoff (4 attempts), as writes do.
- **Writing runs** need `ZOTERO_WRITE=true`, an API key with write access to
  the library (checked via `/keys/current`), and code that is in git (a git
  checkout without changes to the program files, or an installed copy whose
  `install.json` names the commit and whose files are unchanged). Writes always
  go through the Web API (versioned, 50 objects per request, Backoff/429
  respected). Dry runs work always.
- **Analysis fingerprint:** `analysis=` is a hash of the analysis results on
  fixed test PDFs (`analysis-fingerprint.js`), not a hand-kept version; each
  fingerprint is described in `docs/analysis-versions.md` (a test checks it).

## Output (JSON)

`search_items`, `list_items_by_added`, `item_metadata`, `get_children`,
`get_annotations`, `list_libraries`, `list_collections` and `list_item_fields` answer with one
compact JSON object. Keys are Zotero's technical field names (`publicationTitle`,
`DOI`, …) — no translated labels. Hints and warnings are in `notes`, failures of
single libraries in `errors`. Libraries are given as `{type, id, name?}`; the ID
form (`groups/6606399`) is what `zotero://select/...` links use.
`get_document_element`, `assess_attachments` and `assessment_job` answer in
JSON too. Each JSON tool has an output schema: the shape of its answer, in
`index.js` (`outputSchemas`). The schemas are documentation for other clients
and AIs. `node index.js --list-tools` prints them; they are not sent in MCP's
`tools/list`, and the answers stay plain JSON text (no `structuredContent`).
Why: MCP clients differ in what they pass to the model. Some read only the
text, some only `structuredContent` (and drop the text and images), some
both, so the answer would arrive twice. Text alone works the same in all of
them. The schemas are loose on purpose (extra properties allowed, properties
that aren't always there optional). `item_fulltext` (status line + raw text,
or JSON) and `audit_index_coverage` (report) have no output schema, because
some of their answers are plain text.

Three levels for items (`search_items`, `list_items_by_added`, `item_metadata`):

Item answers use Zotero's own names, values and places: data fields under their
Zotero names, meta properties under `meta`, `creators` and `tags` exactly as
Zotero gives them (each creator with its `creatorType`; automatic tags with
`type: 1`). Where the MCP gives less than Zotero, the name says so
(`abstractExcerpt`); `meta.createdByUser` of a My Library item, which Zotero
leaves empty, is the API key's owner with `libraryOwner: true`.

- `detail: "summary"` (default for search and list): `key`, `library`,
  `itemType`, `title`, `filename`, `creators`, `date`, where it was published
  (`publicationTitle`, or the item type's field based on it, e.g. `bookTitle`),
  `DOI`, `abstractExcerpt` (first 300 characters, `abstractTruncated` when
  cut), `tags`, `dateAdded`, `meta.createdByUser`, `meta.numChildren`.
- `detail: "all"` (default for `item_metadata`): no names listed in the code —
  everything non-empty Zotero returns for the item: all data fields (in Zotero's
  order) as `data`, all meta properties as `meta`. New Zotero fields appear
  automatically. `version` is left out: local API versions are not Web API
  versions.
- `fields: ["volume", "pages", "DOI", "numChildren"]`: any names, matched per item
  against what that item actually has — `createdByUser` first (filled in for My
  Library), then data fields, then meta properties (`numChildren`,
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
- **PDF (pdf.js):** text with positions and fonts → columns (gutter: a free
  vertical band in the middle third, found on line segments — pieces of a line
  closer than 1 em are joined first, because some PDFs deliver every word
  separately; at most 10 % of the segments may cross it, and both sides must
  hold running text, i.e. at least five lines of ≥ 20 % page width carrying
  most of the side's text, so tables and figure labels don't make columns), reading
  order (left column, then right; full-width rows like titles and wide tables
  in between), footnotes and running heads/page numbers kept out of the text
  flow, paragraphs, headings (by font size/weight/numbering), tables (rows of
  aligned cells — no caption needed), images (embedded image objects) and
  drawings (areas of drawn lines). Text inside a figure belongs to the figure,
  not to the paragraphs. A drawing that covers (nearly) the whole page is a page
  frame or background, never a figure; a page-sized image behind text is kept
  as an image while its text layer stays in the flow.
- **Self-check:** the analysis compares its own steps. If most of a page's text
  lines end up in a figure/table that holds running text, or the file has text
  but yields no paragraph, `notes` names the page and the element responsible
  (at most three pages in full, the rest as a page list). With no paragraph from
  the file, Zotero's index is compared: if it has text, it is used instead.
- **Text check:** the text itself is checked, because a PDF can render perfectly
  and be "fully indexed" by Zotero while its text layer is garbage — a defect of
  the PDF, not of the analysis (every extractor reads the same character codes):
  - *Undecodable:* fonts without Unicode mapping (typically Type 3 bitmap fonts
    from old TeX/dvips workflows) give control characters. A page where at least
    30% of the letters, digits and control codes are control codes is reported
    with its page numbers ("No usable text layer on N of M pages"), and is left
    out of column, table and layout checks; every block whose own text is mostly
    control codes gets `textSource: "image-only"` (read it from the page image).
    Zotero's index is then compared as a second extractor ("agrees" → the PDF).
  - *Substituted:* a wrong font encoding gives printable but wrong letters
    ("0RGHO $FFHVV" for "Model Access"). Judged for the whole text only: fewer
    than 3% common function words (en/de/fr/es/it/nl, ≥ 300 words) or fewer than
    50% letters (≥ 2000 characters) → a note; a phrase search can fail although
    the phrase is in the document.
  - *Glyph ids passed through (repaired):* one kind of substitution is decoded,
    because it is unambiguous. A composite font (Identity-H) without ToUnicode
    gives only glyph ids, and pdf.js passes them through as characters. Fonts
    converted from TrueType keep its standard glyph order for printable ASCII
    (glyph 3 = space … 97 = `~`), so character = glyph id + 29 ("'LJLWDO 7ZLQ" →
    "Digital Twin", control code U+0015 → "2"). Decoded per font only when the
    raw letters have almost no vowels (≤ 20%), the decoded ones the vowel share
    of running text (25–60%, at least 15 points more), a font with ≥ 30 words
    reads as language on its own, and all such fonts together reach ≥ 10%
    function words (raw < 3%). Glyphs above 97 differ between fonts and become
    U+FFFD (never guessed); "=" (glyph 32) can't be told from a space. Blocks
    with decoded text get `textSource: "repaired"`, and a note names the fonts. Type 3
    fonts are never decoded this way, and neither is Zotero's index. The PDF is
    not changed; the lasting fix is a ToUnicode CMap. First case: ACUV7ZMC (IET
    proceedings, WPS + Acrobat Distiller 15; 4 Times New Roman fonts, function
    words 0% → 28.7%, page 1 checked against OCR: 620 of 621 words agree).
  - *OCR:* pages whose text is in Tesseract's invisible `GlyphLessFont` are named,
    since OCR text can contain recognition errors.
  The same plausibility check runs on Zotero's index when it is used (also for
  the plain text without `query`/`outline`, where a ⚠️ warning then comes before
  the "Fully indexed" line), and in `audit_index_coverage` /
  `search_items(check_library_coverage)` as a fourth case, `check_implausible`
  (default on; costs no extra requests).
- **Web snapshots (parse5):** headings, paragraphs, tables, images straight from
  the HTML (also from Zotero's ZIP snapshots). No page numbers.
- **Fallback:** no stored file, a link-only attachment, or a file that can't be
  analysed → Zotero's text index, with the reason in `notes`. Zotero's own
  messages (partial index, …) are always passed on.

Parameters: `query` (exact, case-insensitive phrase or list of phrases — also
matches words split by a line-break hyphen; 0 hits means the phrase doesn't
occur), `context` (paragraphs before/after each hit, at least 1, default 1),
`scope: "section"` (the whole chapter of each hit instead), `max_hits` (default
10; `totalHits`/`hitPages` always cover all), `outline` (headings with their
first sentence, plus all tables/figures), `page` (only these pages — see below;
alone it returns the text blocks of those pages), `source` (`auto`/`file`/`index`).

Every block and element has a `status` about its structure: `original`
(structure as in the source), `inferred` (structure derived: a paragraph joined
across a column or page break, or across line breaks of Zotero's index; a
heading found by its font; a table grid from aligned text; a figure area from
drawn lines — check with the evidence image), `unidentified` (an element with
no interpretation, e.g. a page without a text layer).

Blocks, and elements with text, also have a `textSource` — where the
characters come from: `original` (the source's own text), `ocr` (an OCR text
layer), `repaired` (decoded from glyph ids), `image-only` (mostly undecodable
characters, read it from the page image), `zotero-index` (Zotero's text index;
how Zotero got it is unknown). The page classes below use the same words.

**Page classes and document assessment** (analysis only, not in the tool
output yet). Each PDF page gets one class: `plausible` (text layer without a
finding — plausible, not proven correct), `ocr`, `repaired` (with the number
of glyphs that stayed U+FFFD), or `image-only` (text layer unusable, or almost
no text but an image that fills the page). "Almost no text" means fewer than 20
characters without running heads/feet and page numbers; "fills the page" means
covering at least 90% of the document's type area (the median extent of the
body text on its other pages), or 85% of the page in a file without any body
text. A page with almost no text and no such image is not judged. A page that qualifies for
several classes gets the worst (image-only > ocr > repaired > plausible).
`pageSummary` gives the page ranges per class, the pages not judged, the
characters not repaired, blocks of unreadable text on otherwise readable pages,
and the worst class. `documentAssessment` holds what the pages can't show: the
whole-text test for substituted characters (a document can have only
`plausible` pages and still fail it) and, filled in by the caller, the
plausibility of Zotero's index (`plausible` / `implausible` / `missing`). Text is normalized silently: accents stored next to their letter are put back on it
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
(`page`) — the evidence for anything `inferred`.

## Pages: `page` and `link`

Every block, element, hit and annotation carries one page value and a link —
copy both unchanged into a citation. The space after `p.`, `pp.` and `pos.` is a
no-break space (U+00A0), so a page number never wraps away from its prefix; the
`page` argument accepts either space. E.g.
`([RMD9DVWI] [p. 1](zotero://open-pdf/groups/6606399/items/LCRN49GQ?page=2&annotation=F57R3RMX))`.

- `page` — how the page is cited: `p. 12`, `p. iv`, `p. IV` or `p. A-3` (the
  printed page number; case matters, `ii` and `II` are different pages),
  `pp. 12–13` for a paragraph that runs over a page break (APA/IEEE style: `p.`
  for one page, `pp.` with an en dash for a range, which keeps `pp. A-1–A-3`
  unambiguous; the link opens the first page), or `pos. 3` where
  no printed number exists (a cover, a file without page numbers): the 3rd page
  of the file, the same number as `page=` in the link. `notes` says when
  `pos.` occurs.
- `parts` — only for a paragraph over a page break: the text of each page with
  its own `page` (`p. 12`) and `link`. A quote that stands on one page is cited
  with that part's page, not the paragraph's range; `hitPages` likewise names
  only the page(s) the searched words are on.
- `link` — `zotero://open-pdf/groups/<id>/items/<attachment>?page=<N>`
  (`…/library/items/…` in My Library), N = page of the file counted from 1;
  annotations add `&annotation=<key>`. Web snapshots have neither.

Printed numbers come from the PDF's page labels, else from the running
heads/feet. Kinds: arabic, lower-case roman, upper-case roman, and arabic with
a prefix as appendices are numbered after ISO 7144 / in English documents
(Hering 2019, pp. 41, 50–52): `A-1`, `B-12`, `Glossary-1`, `Index-3` — each
prefix is a numbering of its own. A prefix without hyphen (`A1`) is taken only
from the PDF's own labels and only where a neighbouring page continues it, so a
lone cover label such as Springer's `C1` stays `pos. 1`, and `DIN A1` in a foot
is never a page number. The series are found
separately, in sections of neighbouring pages with the same offset (a section
needs 2 agreeing pages; a removed blank page starts a new section), in whatever
order the document has them (e.g. `i–xii`, `1–300`, `I–XX`). A section fills
at most 2 pages without a number of their own next to it (the first page of an
article, chapter openings), but never a page whose own number disagrees, and
never a value below 1 — a cover gets `pos. 1`, not `p. 0`. PDF
labels that are only 1…N lose against running feet that say otherwise (e.g.
journal pagination 167653…). Words and other labels get `pos. N`.
Annotations use Zotero's own page label the same way.

`page` as input (`item_fulltext`, `get_document_element`): `p. 12`, `12`,
`p. iv`, `p. A-3`, `pos. 3`, a range (`p. 12–14`, `pp. A-1–A-5`, `pos. 2-4`) or a `link` from an earlier
result. A printed number that occurs on several pages (e.g. a numbering that
restarts) names all of them — each result with its own link; `pos. N` or the
link picks exactly one. An unknown number gives an error listing the
document's numbering, e.g. `pos. 1, p. i–xii (pos. 2–13), p. 1–300 (pos. 14–313)`.

Libraries: `pdfjs-dist` (Mozilla), `@napi-rs/canvas` (rendering; prebuilt
binaries for Windows/macOS), `parse5`. They're loaded lazily — without them the
server still runs and `item_fulltext` falls back to the index. Needs Node.js
22.13+ (pdf.js).

## Libraries and collections by name

- **`library_id`** takes the library's ID or its name as `list_libraries` gives
  it (`DarTwin`, `My Library`), case-insensitive. A numeric value is an ID and
  is resolved as before (with `library_type`: no extra request). An unknown
  name is refused with the accessible libraries; a name two libraries carry is
  refused with both.
- **`list_collections`** lists every collection with `key`, `name`,
  `parentCollection`, `path` from the top (`Parent/Child`) and Zotero's counts
  of direct items and subcollections; `query` filters by path. Collections in
  the trash are left out.
- **`collection`** in `search_items`, `list_items_by_added`,
  `audit_index_coverage` and `assess_attachments` takes a key, a name or a
  path, case-insensitive, looked for in the libraries in scope. A spec that
  fits several collections is refused with every candidate (path, key,
  library). **`include_subcollections`** (default `true`) adds the items of
  the whole subtree, each item once.
- `search_items` with `collection` needs no `query` (then: every item of the
  collection); `limit` then counts all results together (default 100) and
  `total` says how many there are. Answers name the collection used
  (`collection: {library, key, name, path, includeSubcollections,
  collectionsIncluded}`).
- `item_metadata` adds `collectionPaths` (key, name, path) wherever it shows
  the collection keys.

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

- `page` — `p. <Zotero's page label>` (e.g. `p. 345`, `p. iv`), or `pos. N`
  (N-th page of the file, from `annotationPosition.pageIndex`) when the label
  is no page number; left out if neither is known
- `link` — opens the annotation in Zotero (see "Pages" above)
- Zotero's own fields under Zotero's names: `annotationType`,
  `annotationColor`, `annotationText`, `annotationComment`, `tags`,
  `dateAdded`, `createdByUser`

Checks on every page and on the count:

- empty page → stop (with a count: reported as a mismatch)
- page with items but no annotation → stop: the `itemType=annotation` filter
  was not applied, so paging on would only fetch other child items
- non-annotation children mixed into a page → skipped and counted
- count request's sample item is not an annotation → the header is not
  trusted as an annotation count
- missing or non-numeric `Total-Results` → always named in the status block

`get_children` keeps its single request of up to 100 children.

## Local API vs Web API

The MCP reads either through the Web API (`api.zotero.org`, `ZOTERO_LOCAL=false`)
or through Zotero desktop's local API (`http://127.0.0.1:23119/api`,
`ZOTERO_LOCAL=true`, Zotero must be running). Results and procedure are meant to
be the same; where the two APIs answer differently, the MCP evens it out. Checked
against both on 2026-11-30 (group DarTwin):

- **Trash.** The local API treats the children of a trashed item (its
  attachments, notes, annotations) as trashed: listings leave them out, and its
  `/items/trash` lists them (1301 keys for DarTwin). The Web API only treats
  items trashed themselves that way (664 keys) and still lists their children
  (627 notes and 10 attachments of trashed items). The MCP applies one rule to
  both: an item counts as in the trash when it is there itself, its parent is,
  or — for an annotation — the parent of its attachment is. Every listing of
  every tool leaves such items out (without a count: the local API never
  returns them, a count would differ); the children or annotations of a trashed
  item come back empty with a note; a lookup by key (`item_metadata`,
  `item_fulltext`, `get_document_element`) still answers and says that the item
  counts as in the trash. The trash keys come from `/items/trash?format=keys`
  (one request; with `If-Modified-Since-Version` both APIs answer `304` while
  nothing changed).
- **`itemKey=`.** The local API also returns the annotations of the
  attachments named (20 keys → 51 items); the Web API only the keys named. The
  MCP asks with `itemType=-annotation` (both understand the negation) and reads
  every page.
- **Libraries.** The local API knows the user library as `/users/0` (the Web
  API by the key owner's ID) and lists the groups under `/users/0/groups`;
  `list_libraries` lists the same libraries in both modes.
- **Files.** The local API answers a file download with a redirect to a
  `file:` URL in local storage; the MCP reads it from there. Assessment jobs
  read local storage first anyway.
- **Rate limiting.** Only the Web API rate-limits (`Backoff`, `Retry-After`,
  429); the local API sends none of these headers. Zotero's rule of at most 4
  concurrent requests is a Web API rule; the MCP keeps it in both modes (the
  assessment jobs are CPU-bound either way).
- **Full text.** The local API keeps a form feed between pages, the Web API
  gives a space there; the MCP gives a space in both modes.
- **Item fields.** The Web API lists an item type's creator types with the
  primary one first and the others by name, the local API in another order;
  `list_item_fields` gives the Web API's order in both modes.
- **Tag order.** The Web API sorts an item's tags by code point, the local API
  gives them in the order they were added; the MCP sorts them by code point in
  both modes.
- **Child count of child items.** For attachments, notes and annotations the
  local API gives `meta.numChildren: 0`, the Web API none; left out in both.
- **Child count of parent items.** The Web API's `meta.numChildren` still
  counts children trashed on their own (DarTwin 4LR5FVGG: 2, one of them a
  trashed attachment; locally 1). Its trash lists exactly these with their
  parent (`/items/trash?itemType=attachment || note`, one request, 8 items
  for DarTwin; the local trash also lists the children of trashed items);
  in Web mode the MCP subtracts them, cached like the trash keys.
- **Writes** always go through the Web API: the local API is read-only.
- **Not evened out:**
  - *Added by.* The local API returns no `meta.createdByUser`: it is
    missing in local mode, and an `added_by` filter says so instead of matching.
    The data isn't there to even this out.
  - *Annotations.* DarTwin had 570 annotations locally and 569 on the Web API
    (2026-11-30); not explained.

## Maintenance: output schemas

**When you change what a tool returns, update its output schema in the same
change.** The schemas are in `index.js`, section "Output schemas"
(`outputSchemas`). They are not checked at runtime, only in the tests: every
test that calls a tool through an MCP client checks the JSON answer against
its schema (`checkOutput`), and `index_test.js` checks that every JSON tool
has a schema. A new tool that answers in JSON needs a schema too; one with
plain-text answers goes into `TOOLS_WITHOUT_OUTPUT_SCHEMA` in
`index_test.js`. Check the result with `node index.js --list-tools`.
`CLAUDE.md` says the same for AI assistants working in this repository.

## Tests

```
node --test
```

Some tests run only where `pdfjs-dist` and `@napi-rs/canvas` load (they're
skipped otherwise), among them `get_document_element` end to end against its
output schema.

Launcher scenarios (the Node.js rules above, in a throw-away folder): double-click
`testMAC.command` / `testWIN.cmd`, or `npm run test:launcher` (macOS/Linux).
