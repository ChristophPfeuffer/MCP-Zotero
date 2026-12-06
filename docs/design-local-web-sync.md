# Design draft — Web API as main source, local API when verifiably in sync

Status: first draft, finalised on the Mac mini (2026-12-05). Plugin 0.2.0 with `GET /mcp-zotero/sync-state` and `POST /mcp-zotero/sync` in `zotero-plugin/`, installed and tested on the Mac mini; Windows run prepared (`docs/handoff-windows-sync-plugin.md`); MCP side: `docs/handoff-mcp-local-web-auto.md`, not started. Approach chosen by Uwe
(2026-12-05): a small companion Zotero plugin reports Zotero's sync state.
Measured on the Mac mini (M4 Pro, Zotero 10.0.6 running), group DarTwin
(`groups/6606399`), read-only.

## Goal

The Web API stays the main source. The MCP reads through Zotero desktop's
local API (and local storage) only when the local database is verifiably in
sync with the Web API for what the task needs — the whole library, or only the
items the task names. Mainly for bulk tasks (assessment, audits, large
searches), where the local API is much faster.

No extra files to manage: the check is ad hoc, at the start of a task.
It must work the same on macOS and Windows, whose installations may differ
(Zotero version, data folder, profile path).

## Why it pays off (measurements)

| Task | Web | Local |
|---|---|---|
| `search_items` | 8.3 s | 0.3 s |
| Preparing 100 PDF keys for assessment | 6–9 s | 0.5–0.6 s |
| Index request (median) | ~210–230 ms | 9–25 ms |
| `audit_index_coverage`, whole group (Alienware, 2026-11-30) | 307 s | 35 s |
| Full item listing incl. trash (4124 items, JSON) | ~30 s | ~4.5 s |
| Assessment analysis, 100 PDFs, 1 / 4 / 7 workers | 24.2 / 7.6 / 6.0 s | 23.4 / 7.4 / 5.3 s |

The analysis is CPU-bound; only Zotero access gets faster. A single lookup by
key costs ~0.25 s on the Web API, about what a check costs — there the
check brings nothing, so single lookups keep going to the Web API.

## Findings

1. **The local API's versions are not server versions.** DarTwin: library
   version 5941 locally (`Last-Modified-Version`), 13202 on the Web API; item
   versions differ for 4123 of 4124 items (Y45RE8NX: 2369 local, 13200 Web).
   By design: `server_localAPI.js` reports `libraries.clientVersion` and the
   objects' client versions, and its header says local API versions "have no
   relation to Web API versions". The local API has no `/deleted` (404);
   `since=` works on the client versions.
2. **Zotero does store the server versions.** In `zotero.sqlite`:
   `libraries.version` = 13202 for DarTwin (= Web `Last-Modified-Version`),
   `items.version` = the Web API's item version (Y45RE8NX 13200, 7DUXQN5N
   2156), `items.synced` = 1 for all 4124 items, `syncDeleteLog` and
   `syncQueue` empty. In Zotero's code: `Zotero.Libraries.get(id).libraryVersion`,
   `Zotero.Sync.Data.Local.getUnsynced(type, libraryID)`,
   `Zotero.Sync.Data.Local.getDeleted(type, libraryID)`.
3. **Content is the same.** All 4124 items compared (data without `version`):
   `dateModified` and `md5` identical for every item. Differences only of form
   — the local API leaves out empty fields and the `deleted` flag, gives a
   single `relations` value as an array — plus one trailing space in one
   annotation comment (MRRLDMZM).
4. **Full text differs a little.** `/fulltext?since=0`: 1152 entries locally,
   1150 on the Web API, 3 with different versions, 2 only local. Not explained.
5. **File MD5 covers only the file.** Zotero's `md5` is the hash of a stored
   file's content (no date; `mtime` is a separate field). Annotations made in
   Zotero's reader are items in the database, not part of the PDF: the file's
   MD5 says nothing about them, nor about tags, notes, collections or metadata.
6. **No built-in interface for the sync state.** Every endpoint Zotero
   registers is in `omni.ja` → `chrome/content/zotero/xpcom/server/`
   (local API, connector, integration). None exposes `libraryVersion`,
   unsynced objects or pending deletions; `/api/groups/:groupID` gives only
   the group's metadata version (6). None starts a sync: the only sync
   endpoint, `POST /connector/delaySync`, *postpones* it by 10 s. Online
   documentation names nothing either.
7. **Reading `zotero.sqlite` directly is not reliable while Zotero runs.**
   Zotero holds an exclusive lock (a normal read-only open: "database is
   locked") and uses WAL. `immutable=1` opens it but ignores the WAL. Zotero
   checkpoints the WAL into the main file only after 300 s of user idle time
   (`IDLE_OBSERVER_SECONDS`) and when it closes (`db.js`) — a sync writes to
   the WAL like everything else. A copy of database + WAL taken while Zotero
   writes can be torn.

## Chosen approach: companion Zotero plugin

A small plugin (working name `mcp-zotero-sync`) registers its own endpoints
on Zotero's local server (127.0.0.1:23119), as other plugins do
(`Zotero.Server.Endpoints["/<name>/..."]`). It answers from Zotero's live
state through Zotero's own objects — no lock, WAL included, always
consistent — and can start Zotero's own sync and wait for it.

### Endpoints

`GET /mcp-zotero/sync-state?library=groups/6606399` →

```json
{
  "plugin": "0.2.0",
  "zotero": "10.0.6",
  "serverID": "…",
  "library": { "type": "group", "id": 6606399, "libraryID": 2 },
  "syncEnabled": true,
  "syncInProgress": false,
  "lastSync": "2026-12-05T09:41:06Z",
  "libraryVersion": 13202,
  "unsynced": { "item": [], "collection": [], "search": [], "setting": 0 },
  "deleted":  { "item": [], "collection": [], "search": [], "setting": 0 },
  "filesToUpload": [],
  "fulltextUnsynced": []
}
```

- `libraryVersion`: `Zotero.Libraries.get(libraryID).libraryVersion`, the
  Web API version of the last completed sync.
- `unsynced` / `deleted`: keys from `Zotero.Sync.Data.Local.getUnsynced` /
  `getDeleted` for each type of `Zotero.DataObjectUtilities.getTypesForLibrary`
  (items include notes and annotations); settings as a count
  (`Zotero.SyncedSettings.getUnsynced`, `getDeleted('setting')`).
- `filesToUpload`: `Zotero.Sync.Storage.Local.getFilesToUpload` (attachment
  keys whose file changed locally).
- `fulltextUnsynced`: keys from `Zotero.FullText.getUnsyncedContent`.
- `library`: `groups/<id>` → `Zotero.Groups.getLibraryIDFromGroupID`;
  `users/<id>` or `users/0` → `Zotero.Libraries.userLibraryID`.
  Unknown library → 404.

`POST /mcp-zotero/sync` with body `{"library": "groups/6606399",
"timeoutSeconds": 60}` → runs `Zotero.Sync.Runner.sync({ libraries:
[libraryID], background: true })`, waits until it ends (if a sync is already
running, waits for that one and runs one more), then answers like
`sync-state` plus `{"sync": {"ok": true, "ms": 2140}}` or
`{"sync": {"ok": false, "error": "…"}}`. Sync disabled in Zotero
(`Zotero.Sync.Runner.enabled` false) → `409` with a reason.

Both endpoints:
- Need no protection of their own against web pages: Zotero's server
  (`server.js`, `_processEndpoint`) already refuses requests with a browser
  user agent or an `Origin` header unless they carry Zotero's own headers,
  which a web page can't send without a CORS preflight Zotero only answers
  for its bookmarklet.
- Return keys and versions only, no item content.

### MCP side

Setting `ZOTERO_SOURCE` = `web` | `auto` (proposal; `ZOTERO_LOCAL=true`
stays for pure local mode). In `auto`, a bulk task:

1. `GET /mcp-zotero/sync-state` (a few ms). No answer (Zotero not running),
   404 "No endpoint found" (plugin not installed) or an answer the MCP
   doesn't understand → Web API, with the reason in the result.
2. Unsynced or deleted keys that touch the task, or `syncInProgress` →
   `POST /mcp-zotero/sync` (waits, up to the timeout) and read the state
   again; still unsynced → Web API for those keys.
3. Web: one request for the library's `Last-Modified-Version` `W`
   (~0.2–0.5 s).
4. `libraryVersion == W` and nothing unsynced for the task → read locally.
   Otherwise, for a task that names its items: `items?since=libraryVersion&
   format=versions` and `deleted?since=libraryVersion` (two Web requests in
   parallel) give the keys changed on the server since Zotero's last sync;
   none of them in the task → local, else those keys from the Web API (or
   the whole task, if simpler). Option: run step 2's sync first instead,
   then compare again.
5. Files: read from local storage when the file's MD5 equals the Web API's
   `md5` (as the assessment jobs do now).
6. Every result says its source (`source: local|web`) and why, and the
   version `W` it was checked against. A long task uses the state at its
   start.

Full text: not part of the check at first (finding 4); full-text tasks
keep their current behaviour until `fulltextUnsynced` and the full-text
versions are understood.

Cost: ~0.2–0.5 s per bulk task (one Web request plus a local one); a sync,
when needed, takes as long as Zotero's sync (to measure).

### macOS and Windows

- The plugin is plain JavaScript in a `.xpi` (a zip with `manifest.json` and
  `bootstrap.js`). It uses no file paths and no OS APIs, only Zotero's
  objects — the same file runs on macOS and Windows, independent of the
  data folder, profile path or storage location.
- Install the same way on both: Zotero → Tools → Plugins → gear menu →
  "Install Plugin From File…". The MCP installer does not copy it into the
  profile folder (profile paths differ by OS; not verified that Zotero 10
  picks up a dropped file without asking). The installer only checks
  whether the endpoint answers and says so.
- The machines may run different Zotero versions (Mac mini 10.0.6,
  Alienware 10.0.8 on 2026-11-30). The plugin reports `Zotero.version`; it
  feature-checks the Zotero functions it calls and answers `501` with the
  missing name instead of failing; the MCP then falls back to the Web API.
- The `.xpi` is built by a Node script in the repo (no `zip` command needed
  on Windows).

### Maintenance

- Stable Zotero builds enforce `strict_max_version` from the plugin's
  manifest: after each major Zotero update the plugin is disabled until
  the value is raised (e.g. `10.0.*` → `11.0.*`). Without a hosted update
  manifest that means building and reinstalling the `.xpi` on each machine;
  with one (`update_url`, e.g. a JSON file in this repo on GitHub) the value
  can be raised there without a new release. Until then the MCP falls back
  to the Web API, so nothing breaks — it only gets slower.
- The plugin uses Zotero-internal functions (`Zotero.Sync.Data.Local`,
  `Zotero.Sync.Runner`), not a documented plugin API; they may change with
  Zotero updates (Zotero 11 already changes the bootstrap sandbox).

### Alternatives considered

- **Read `zotero.sqlite` directly** (`immutable=1`, or a temp copy of
  database + WAL): no extra component, but misses recent changes or can
  read a torn copy (finding 7); depends on Zotero's internal schema.
- **In-memory baseline via the local API's `since=`**: one full comparison
  (~30 s Web) per MCP start, then incremental; the client versions are not
  tied to sync state (finding 1). Not recommended.
- **No check, pure Web API**: what the MCP does now in Web mode.

## Plugin on the Mac mini (2026-12-05)

Installed in Zotero 10.0.6 (first attempt refused: Zotero requires
`applications.zotero.update_url`, see `zotero-plugin/README.md`).
`tools/check-sync-state.mjs`: plugin answers in 20–25 ms; DarTwin 13202 =
Web 13202, user library 4409 = Web 4409, nothing pending → IN SYNC. The Web
request took 0.4–1.5 s. A request with a browser user agent is refused by
Zotero's server.

Write test, user library, local API (the Web API key is read-only: user
library and all groups `write: false` on 2026-12-05), one test note,
deleted at the end:

| Step (local) | Pending in the plugin | Uploaded by Zotero's auto-sync | Plugin `libraryVersion` = Web |
|---|---|---|---|
| Create note with tag | at once (`unsynced.item`) | after 3.8 s | 4410 = 4410 |
| Change its tag | at once | after 3.6 s | 4411 = 4411, Web shows the new tag |
| Delete it | at once (`deleted.item`) | after 3.7 s | 4412 = 4412, Web 404 |

So a local change shows up in the plugin immediately and `libraryVersion`
follows the Web API after each upload.

Other direction, DarTwin, Web API writes (key now `write: true` for
6606399), one test note, deleted at the end:

| Step (Web API) | Web version | Local `libraryVersion` reached it after | Content locally at that moment |
|---|---|---|---|
| Create note with tag | 13203 | 6.0 s | note with tag present |
| Change its tag | 13204 | 5.7 s | new tag present |
| Delete it | 13205 | 4.4 s | note gone (404) |

Zotero pulls remote changes by itself within ~4–6 s (no manual sync).
`libraryVersion` moved only once the data was there; the plugin still
reported `syncInProgress: true` at that moment. Rule for the MCP: treat
`syncInProgress: true` as "wait or use the Web API", so a check never
lands in the middle of a sync.

Collections and annotations, DarTwin, both directions (test collection,
note and highlight annotation on 7DUXQN5N, all deleted at the end):

| Change | Direction | Result |
|---|---|---|
| New collection, note in it | Web → local | local after 5.1 s, `/collections/<key>/items` lists the note |
| New annotation | Web → local | local after 4.8 s |
| Membership removed, annotation comment changed | Web → local | local after 5.1 s |
| Note back into the collection, annotation comment changed (one local write) | local → Web | both in `unsynced.item` at once; uploaded after 3.9 s; Web shows both |
| Deletions | Web → local | local after 5.3 s |

So membership changes and annotations are item changes like any other:
the plugin's `unsynced.item` covers them, no separate check needed.
`tools/test-sync-plugin.mjs` repeats all of this in one run (one "Allow"
click in Zotero for the local write); on the Mac mini all 7 steps PASS
(Web → local 5.0–6.1 s, local → Web 3.7 s).
Windows: `docs/handoff-windows-sync-plugin.md`.

### Sync trigger (plugin 0.2.0, Mac mini, 2026-12-05)

Uwe (2026-12-05): the trigger stays — after a bulk import auto-sync is not
done at once, and the MCP must be sure to work on the right version.

| Case | `POST /mcp-zotero/sync` |
|---|---|
| Nothing to sync, DarTwin / user library | 200 in 0.9 s / 0.5 s, `ok: true` |
| Right after a Web change (new note) | 200 in 1.7 s, `libraryVersion` = Web, note there locally (auto-sync alone: 4.4–6.1 s) |
| Right after a Web deletion | 200 in 2.0 s, note gone locally |
| Two triggers at once | both 200 (0.5 s and 0.9 s), the second after the first — Zotero's sync is serial |

Not measured: a sync with many files to upload (timeout path, 202). The
202 path is covered by the plugin's tests only.

## Side finding

Zotero 10's local API also accepts writes (local API key from
`/api/local/authorize`, `Zotero-Server-ID` header required). The README's
"the local API is read-only" is out of date for Zotero 10; the MCP still
writes through the Web API, which fits "Web API as main source".

## Open questions

- `POST /mcp-zotero/sync` with many files (202 path): not measured on a
  real bulk import.
- Full text: why local and Web differ (finding 4); not in the plugin yet.
- User library: plugin check and the local→Web write test done; the
  Web→local direction only tested on DarTwin.
- Name of the setting (`ZOTERO_SOURCE`) and whether `auto` becomes the
  default.
- Windows: `docs/handoff-windows-sync-plugin.md`.

## Next steps (each after approval)

1. ~~Plugin skeleton with `GET /mcp-zotero/sync-state`~~ — done, Mac mini.
2. ~~Write tests (tag, note, collection, annotation, both directions)~~ —
   done, Mac mini; `tools/test-sync-plugin.mjs` all PASS.
3. Windows run (handoff).
4. ~~`POST /mcp-zotero/sync`~~ — done, plugin 0.2.0, measured.
5. MCP side (`auto`) for the bulk tools first (assessment preparing,
   `audit_index_coverage`, `search_items`), with fallback to the Web API;
   `syncInProgress: true` → wait briefly or Web API.
6. README: plugin installation, `ZOTERO_SOURCE`, the side finding.
