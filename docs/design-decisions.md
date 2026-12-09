# Design decisions — text-layer assessment and local/Web API parity

An overview for review. Each decision is explained in full where the code makes it (`Decision:` / `Why:` / `Alternatives:` comments); this list names the place by file and symbol, so it stays valid when lines move. Measurements: Alienware (i9-11900H, 8 physical / 16 logical cores, 32 GB), DarTwin (`groups/6606399`), 2026-11-30, unless noted.

## Assessment jobs (`jobs.js`)

| Decision | Where | Why (short) | Alternatives considered |
|---|---|---|---|
| At most 4 Zotero requests at once, one pool for all jobs (preparing included); local file reads take no slot | `ZOTERO_MAX_CONCURRENT_REQUESTS`, `createLimiter`, `createJobManager` (`slots`) | Zotero's documented rule ("no more than 4 concurrent requests") | as many requests as workers; one pool per job |
| Worker count at most the physical cores (logical if unknown); higher values refused with a message | `workerLimit`, `checkConcurrency`, `physicalCores`, `DEFAULT_CONCURRENCY` | the analysis is CPU-bound, one PDF per core; hyper-threads share a core (12 workers slower than 8) | fixed maximum; no limit; logical cores |
| Stages load → buffer (≤ n PDFs) → worker → follow-up; a worker never waits for the follow-up | `run` ("Decision: three stages") | files cost memory, results don't (~1 KB / 10 KB); waiting made 1 worker 42 % busy (93.5 s vs 43.2 s) | two phases (download all, then analyse); worker does its own I/O; bounded follow-up queue |
| No local saving of analysis results; resume re-analyses unwritten units | `SAVE_EVERY_MS` | an abort loses at most ~5 PDFs (< 1 s); Zotero's tags decide what is assessed | results file reused on resume (MD5 + fingerprint) |
| Job files of finished jobs removed after 7 days, checked at job start | `JOB_RETENTION_DAYS`, `cleanup` | status/resume need the file, not forever; keep the cache small | keep all; delete at job end |
| Peak memory sampled at start, every 250 ms and at the end | `run` (`sample`) | short jobs reported none | interval only |
| No "in progress" tag; note first, tags last; unchanged result writes nothing | file header, `followUp` | a Zotero attachment always shows its last complete assessment | an "assessing" tag |
| The MCP's existing note is checked from the listing, without a request | `followUp` (`priorNote`), `noteMismatch` | one Zotero request per PDF less (follow-up was the bottleneck) | `inspectNote` per PDF |

## Zotero access (`index.js`)

| Decision | Where | Why (short) | Alternatives considered |
|---|---|---|---|
| Every read keeps `Backoff`, retries 429/503 after `Retry-After` or 1/2/4 s, 4 attempts | `zoteroFetch`, `RATE_LIMIT_ATTEMPTS` | Zotero asks for it; writes do the same | only report the error; per tool |
| Preparing fetches only what the input names (`itemKey`, `/children` per parent) | `assessmentAttachments` | whole library ~45 s even for 20 keys; by key ~3 s (20) / ~6 s (100) | list and filter; one request per key |
| `itemKey` with `itemType=-annotation`, every page | `assessmentAttachments`, `attachmentParents` | the local API adds annotations; keys could drop off the page | — |
| Above 50 parents the MCP's notes come from the note listing | `NOTES_LISTING_FROM_PARENTS` | measured break-even (~0.11 s per parent vs ~6 s listing) | always `/children`; always the listing |
| Listing pages in parallel once the first page gives the total | `assessmentAttachments` (`paged`) | DarTwin's attachments 32.5 s one by one; whole `all` listing ~11 s | page by page |

## Local API vs Web API (`index.js`, README "Local API vs Web API")

| Decision | Where | Why (short) | Alternatives considered |
|---|---|---|---|
| The source is chosen per tool call (and job) and held in an `AsyncLocalStorage` context that `defineTool` sets; the low-level reads ask `forKind(kind)`; base URLs and the key header only in `source.js` | `source.js` (`createSources`), `defineTool`, `singleFetch`, `trashOf`, `fetchAttachmentFile`, `schemaFetch`, `getAccessibleLibraries` | one place for the decision, signatures unchanged; prepares the hybrid mode (Uwe, 2026-12-06: option B) | a parameter through ~35 helpers; module constants (one source per process) |
| Reads ask for a data kind (`items`, `fulltext`, `file`, `schema`, `libraries`); for now every kind uses the configured mode | `source.js` (`KINDS`, `forKind`) | the hybrid mode decides per kind (libraries always Web, items local once verified) | one source per call for every read |
| Trash cache and library list kept per source | `trashCache` (key `<base> <library>`), `librariesPromises` | local versions are no Web versions (a wrong 304 would keep a wrong trash); the user library id differs (`0` locally) | one shared cache |
| One trash rule for every tool: item, its parent or an annotation's attachment's parent in the trash → left out of listings; children of a trashed item empty with a note; lookups by key answer with a note; no counts | "The trash" block, `trashOf`, `trashReason`, `withoutTrash`, `trashNote` | the local API hides children of trashed items, the Web API doesn't (627 notes, 10 attachments) | document the difference; only for the jobs |
| Trash keys from `/items/trash?format=keys`, cached, `304` while unchanged | `trashOf` | one small request per tool call | full trash listing every call |
| Child counts corrected in Web mode from the trash's attachments and notes | `trashOf` ("Decision (child counts)"), `correctChildCount` | the Web API counts children trashed on their own; one request (8 items) | per-item `/children` with `includeTrashed`; parents of all trash keys (~14 requests); document only |
| Tags sorted by code point | `sameMeta` (`byCodePoint`) | the Web API's order; the local API keeps the order they were added (Uwe, 2026-12-06) | sort only locally; locale sort |
| `numChildren` removed from child items | `sameMeta` | local gives 0, Web none | — |
| Local mode lists the groups (`/users/0/groups`) | `getAccessibleLibraries` | same libraries in both modes | a single fixed local library |
| Form feeds in full text become spaces | `resolveFullText` | Web gives spaces | — |
| Creator types: primary first, others by name | `list_item_fields` | the Web API's order | — |
| Hybrid check: a library is verified when the plugin reports nothing pending (else Zotero syncs once and must then report nothing pending) and the Web API answers `304` to `If-Modified-Since-Version: <libraryVersion>` (else one sync and one more request); anything else → Web API with a reason | `sync-check.js` (`createSyncCheck`, `verify`) | the plugin's `libraryVersion` is the Web version of Zotero's last sync; full-text uploads raise it too; Web API stays the main source (Uwe, 2026-12-05) | comparing local object versions (not Web versions); reading `zotero.sqlite`; `items?since=` per task (later) |
| Check timeouts fixed at measured maximum × 2.5 (state 65 ms, sync 5 s, Web 3.8 s); a 202 (sync still running) fails the check, no polling | `sync-check.js` (`TIMEOUTS`, `SYNC_GRACE_MS`) | a missing plugin or closed Zotero must cost little, a hanging check must not hold a tool call (Uwe, 2026-12-06) | `ZOTERO_SYNC_TIMEOUT` (120 s); polling `sync-state` |
| A positive check is kept 30 s per library, a negative one not; parallel checks of one library share one run | `sync-check.js` (`CACHE_MS`, `check`) | several bulk calls in a row need one check; a negative result may turn positive once auto-sync is done (Uwe, 2026-12-06) | no cache; caching negative results |
| Not evened out: `createdByUser` (none locally), the user library's id (`0` vs the key owner's id), `mode` | README | the data isn't there / by design | — |

## Answers (`index.js`)

| Decision | Where | Why (short) | Alternatives considered |
|---|---|---|---|
| Item and annotation answers use Zotero's names, values and places (`creators`, `tags` as Zotero gives them; `publicationTitle`/`bookTitle`…; `meta.createdByUser`; `annotationType`…; `data`/`meta` with detail `all`); a shortened value gets a name that says so (`abstractExcerpt`); `version` left out | `DATA_KEYS_NOT_SHOWN`, `itemSummaryJson`, `itemAllJson`, `annotationJson` | one vocabulary with Zotero and `list_item_fields`; the own names meant different things (`tags` with or without automatic ones); grouping creators by role came from an MCP bug and dropped first/last name and order (Uwe, 2026-12-06) | own names, documented; Zotero names with reshaped values |
| Full text: only a 404 means "no index" / "not found"; any other failure is thrown | `resolveFullText`, `fetchAcrossLibraries` (404 status on "not in any library") | a server or network error was reported as "no index", or as "does not exist" | an "error" status in the result |

## Installer (`install.js`)

| Decision | Where | Why (short) | Alternatives considered |
|---|---|---|---|
| Automatic `ZOTERO_CONCURRENCY`: half the physical cores (≥ 1, no fixed upper value), at most a quarter of the memory at 300 MB per worker | `automaticConcurrency`, `WORKER_MB` | background job on a machine in use; 4 → 8 workers only 1.2× for twice the memory | fixed 2; all physical cores; fixed upper value; logical cores − 1 |
| Existing different value: both shown, user chooses (Enter = automatic) | `chooseConcurrency`, `buildEntry` | can't tell a hand-set value from an older default | always keep; always overwrite |

## Tools for other machines (`tools/`)

`measure-assessment.mjs` (dry-run measurement, one worker count per process) and `compare-local-web.mjs` (every read tool in both modes, with the differences). Keys: `dartwin-keys-20.json` (contains GTHPXP59, whose paper is in the trash — left out by the trash rule), `dartwin-keys-100.json`.
