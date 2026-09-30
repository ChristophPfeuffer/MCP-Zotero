# MCP-Zotero
Zotero MCP Server

## Installation

Double-click the launcher for your system (same folder as `install.js`):

- **Windows:** `installWIN.cmd`
- **macOS:** `installMAC.command` (if macOS blocks it: open Terminal, type
  `bash `, drag the file in, press Enter)

The launcher uses a Node.js 20+ from PATH (macOS also Homebrew/nvm). If there is
none, it re-uses or downloads one into `%LOCALAPPDATA%\node` (macOS:
`~/Library/Application Support/node`) — only the build for this system, newest
LTS, SHA-256 verified, no admin rights. This folder is shared with the Obsidian
MCP installer. `MCP_NODE_CHANNEL=current` picks the newest Current release;
`MCP_NO_NODE_DOWNLOAD=1` disables the download.

`install.js` then:

1. runs `npm ci` (if needed) and the test suite in this repo — nothing is
   installed if a test fails;
2. installs `index.js`, `package.json` and `package-lock.json` to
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

The shared helpers are in `installer/install-lib.cjs` — keep it identical to the
copy in the Obsidian repo.

If Zotero can't be reached, tool errors say why (e.g. "the Zotero desktop app
does not seem to be running", DNS, TLS or timeout problems) instead of
Node's bare "fetch failed".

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
