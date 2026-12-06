# Handoff — MCP changes: Web API as main source, local API when verified (prepared 2026-12-05 on the Mac mini)

> **Superseded for the MCP work (2026-12-06):** status, decisions and next steps are in
> `docs/handoff-mcp-hybrid.md`. Kept for the plugin contract, §3 (chooseSource) and §5 (tests).

Context: `docs/design-local-web-sync.md` (design, findings, all measurements
and tests) and `zotero-plugin/README.md`. This file is what the MCP itself
has to change. Nothing of it is implemented yet.

## How to work (Uwe's rules)

- Talk German with Uwe; code, comments and docs in English.
- Step by step: present a plan and wait for Uwe's approval at each step.
- Say "I don't know" rather than guess.
- Never commit — Christoph reviews and commits.
- Zotero group DarTwin = `groups/6606399`.
- Every decision in the code gets a `Decision:` / `Why:` / `Alternatives:`
  comment (as in `index.js` and `jobs.js`) and a row in
  `docs/design-decisions.md`.

## Before you start

The files of 2026-12-05 are **uncommitted** on the Mac mini (Christoph
commits): `zotero-plugin/`, `tools/build-zotero-plugin.mjs`,
`tools/check-sync-state.mjs`, `tools/test-sync-plugin.mjs`,
`zotero-plugin_test.js`, `docs/design-local-web-sync.md`,
`docs/handoff-windows-sync-plugin.md`, this file. If they are missing in
your checkout: stop and ask Uwe.

## What is decided (Uwe, 2026-12-05)

1. The **Web API is the main source**. The local API (and local storage)
   is used only when the local library is verifiably at the Web API's
   version for what the task needs.
2. The sync state comes from the **companion plugin** (`zotero-plugin/`,
   0.2.0) on Zotero's local server — not from reading `zotero.sqlite`
   (WAL, lock; design doc finding 7).
3. The MCP must always be able to **start Zotero's sync and wait for it**
   (`POST /mcp-zotero/sync`): after a bulk import (many files) auto-sync
   is not done at once, and the MCP must be sure to work on the right
   version.
4. Mainly for **bulk tasks**; single lookups gain nothing (one Web request
   ~0.25 s ≈ one check).
5. Must work the same on **macOS and Windows** (the plugin uses no paths;
   Windows run: `docs/handoff-windows-sync-plugin.md`).

## Facts the design rests on (measured, Mac mini, 2026-12-05)

- Local API object versions are *not* Web API versions (by design of
  Zotero 10's local API). Never compare them. The plugin's
  `libraryVersion` *is* the Web API version of Zotero's last completed
  sync.
- Content local vs Web: identical for all 4124 DarTwin items (only form
  differences, already evened out by the MCP).
- Plugin answers in 20–25 ms. Web `Last-Modified-Version` request 0.4–1.5 s.
- Auto-sync: local change uploaded after 3.6–3.9 s; Web change arrives
  locally after 4.4–6.1 s. A local change is listed in `unsynced` at once.
  `libraryVersion` moves only after the data is applied, while
  `syncInProgress` may still be true.
- `POST /mcp-zotero/sync`: 0.5–0.9 s with nothing to sync; right after a
  Web change 1.7–2.0 s until the change is local (auto-sync alone 4–6 s);
  two triggers at once are run one after the other. A sync with many files
  (202 path) is not measured yet.
- Tags, notes, collection membership, annotations, deletions: all show up
  as item changes in `unsynced.item` / `deleted.item`.
- Gain: `search_items` 8.3 s → 0.3 s; preparing 100 PDFs 6–9 s → 0.5 s;
  `audit_index_coverage` (DarTwin) 307 s → 35 s. Analysis itself is
  CPU-bound (no gain).

## Plugin contract (what the MCP may rely on)

`GET http://127.0.0.1:23119/mcp-zotero/sync-state?library=<groups/<id>|users/0|users/<id>>`

| Status | Meaning | MCP does |
|---|---|---|
| 200 | JSON state (below) | decide |
| 400 / 404 `{"error"}` | bad or unknown library | Web API |
| 404 text `No endpoint found` | plugin not installed | Web API, reason "plugin not installed" |
| 500 / 501 `{"error", "missing"?}` | Zotero error / Zotero function missing | Web API, reason from the body |
| connection refused | Zotero not running | Web API |

State: `plugin`, `zotero`, `library {type, id, libraryID}`, `syncEnabled`,
`syncInProgress`, `lastSync`, `libraryVersion`, `unsynced {collection,
search, item: [keys], setting: n}`, `deleted {…same…}`, `filesToUpload:
[keys]`, `notIncluded: ["fulltext"]`.

`POST http://127.0.0.1:23119/mcp-zotero/sync`, `Content-Type:
application/json`, body `{"library": "groups/6606399", "timeoutSeconds":
120}` (max 900) → runs Zotero's sync (data, files, full text) for this
library only, without dialogs. If a sync is already running, Zotero runs
this one after it.

| Status | Meaning |
|---|---|
| 200 | sync finished; state after it plus `sync {done: true, ok, ms, errors: []}` |
| 202 | timeout reached, sync goes on; state so far plus `sync {done: false}` → poll `sync-state` until `syncInProgress` is false |
| 409 | sync not set up in Zotero → Web API |
| others | as for `sync-state` |

Requests must not look like a browser (Node's fetch is fine): Zotero's
server refuses a `Mozilla/` user agent or an `Origin` header.

## MCP changes

### 1. Setting

`ZOTERO_SOURCE` = `web` | `auto` | `local` (name: proposal). **Default:
`auto`** (Uwe, 2026-12-05) — without the plugin or with Zotero closed,
`auto` falls back to the Web API, so the default is safe everywhere. `ZOTERO_LOCAL=true` keeps meaning
`local` (pure local mode as today). `auto` needs `ZOTERO_API_KEY` (Web is
the main source).

### 2. Source per call instead of per process

Today `USE_LOCAL` and `BASE_URL` are fixed at start (`index.js`, top) and
used in 21 places: `zoteroFetchRaw`, `singleFetch`, `trashOf` (and its
cache), `getAccessibleLibraries`, the file download (`/items/<key>/file`),
the annotation page size, the request helper near `pathAndQuery`,
`buildNetworkError`, `list_libraries` (`mode`), the start message. Make the
source a value passed down: `{ local: boolean, base, headers() }`, chosen
per tool call (and per job), defaulting to the configured mode. Keep the
evening-out rules (trash, `itemKey` + `itemType=-annotation`, form feeds,
creator order, `numChildren`) — they apply whenever the local API is used.
Caches that depend on the API (`trashCache`, the libraries list) must be
keyed by source.

### 3. `chooseSource(library, task)` — the check

```
mode web   → Web
mode local → local
mode auto:
  1. GET sync-state (timeout ~2 s). Not 200 → Web (reason).
  2. Pending for the task? (syncInProgress, or unsynced/deleted keys,
     or filesToUpload, or — for a task that names keys — any of them
     among the task's keys; when in doubt: any pending item in the
     library) → POST sync (timeout ZOTERO_SYNC_TIMEOUT, default 120 s);
     202 → poll sync-state every 1 s until syncInProgress is false or
     the timeout; still pending → Web (reason).
  3. One Web request with If-Modified-Since-Version: <libraryVersion>
     (e.g. items?limit=1&format=keys): 304 → same version.
     200 → the Web API is ahead: POST sync once more, then repeat step 3
     once; still ahead → Web (reason, both versions).
  4. Same version, nothing pending → local.
```

Every tool result in `auto` says which source it used and why:
`source: {used: "local"|"web", reason, webVersion, syncTriggered, checkMs}`.

Possible later optimisation (not first step): for a task that names its
keys, step 3 with `items?since=<libraryVersion>&format=versions` and
`deleted?since=<libraryVersion>` instead of insisting on the whole library
being equal.

### 4. Which tools use `auto` first

- `assess_attachments` / `assessment_job`: the check once at job start;
  preparing and file reads from the chosen source; **writes always go to
  the Web API** (as now). The job's own writes raise the Web version —
  don't re-check during the job; record the version checked at the start.
- `audit_index_coverage` (whole library).
- `search_items` (large results).
- Stay on the Web API in `auto` (gain too small or data differs):
  `item_metadata`, `get_children`, `get_annotations`, `list_item_fields`,
  `list_libraries`; `item_fulltext`, `get_document_element` and
  `qmode: everything` (full text not covered by the plugin yet — design
  doc finding 4); `list_items_by_added` with `added_by` (the local API has
  no `createdByUser`).

### 5. Tests (no Zotero needed)

Extend the fake fetch used in `index_test.js` / `files_test.js` with the
two plugin endpoints. Cases: plugin missing (404 text) → Web; Zotero not
running → Web; in sync (304) → local; pending → POST sync → 200 → local;
POST sync 202 → polling → local; sync errors → Web; Web ahead after sync →
Web with both versions; `syncInProgress` true → waits; `ZOTERO_SOURCE=web`
never calls the plugin; writes go to the Web API in every mode.

### 6. Docs

README: "Local API vs Web API" → new subsection for `auto` (plugin
install, `ZOTERO_SOURCE`, what `source` in a result means). Also fix the
README sentence "the local API is read-only" — Zotero 10's local API
accepts writes; the MCP still writes through the Web API.
`docs/design-decisions.md`: rows for the decisions above. Installer:
optionally check whether `/mcp-zotero/sync-state` answers and print the
install hint — Uwe's decision.

## Suggested order (each step after Uwe's approval)

1. Source as a value (refactor, no behaviour change; all 408+ tests green).
2. `chooseSource` + plugin client + tests.
3. `auto` for `audit_index_coverage`, then the assessment jobs, then
   `search_items`.
4. Measure on the Mac mini (DarTwin): the same runs as in the design doc,
   `auto` vs `web`; then Windows.
5. Docs.

## Open questions (for Uwe)

1. ~~Default~~ — decided (Uwe, 2026-12-05): `auto` is the default. Uwe
   checks it on Windows on Monday 2026-12-07 (`docs/handoff-windows-sync-plugin.md`).
   The name `ZOTERO_SOURCE` is still a proposal.
2. `ZOTERO_SYNC_TIMEOUT` default (120 s proposed) and what to do on
   timeout: Web API (proposed) or fail the task.
3. Should a positive check be cached for a short time (e.g. 30 s per
   library) for several bulk calls in a row?
4. Installer: check the plugin, or only document it?
