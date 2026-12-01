# Handoff — MCP-Zotero: text-layer assessment with `text:` tags and notes (status 2026-11-29)

From: claude.ai project "JKU" (Uwe). To: Claude Code, working directly in `C:\Users\chris\GitHub\MCP-Zotero`.
Previous handoff: `claude/handoff-zotero-glyph-id-decoding-2026-11-25.md` (project doc).

## How to work (Uwe's rules)

- Go step by step. Critique an idea before turning it into a plan. Make a plan (accesses, tools, partial results), check it for errors, logical breaks and invented facts, then present it and wait for Uwe's approval. Carry it out step by step; Uwe accepts each step.
- If a fact is unclear, don't guess: say "I don't know".
- Code, comments, tests and technical docs in English. Talk to Uwe in German.
- Don't commit. Christoph reviews and commits. Work on a branch if one helps the review, but leave the commit to him unless Uwe says otherwise.
- Every decision below ends with a **Check:** question. Answer it against the code, the Zotero API documentation or a measurement *before* building on the decision. If the answer contradicts the decision, stop and tell Uwe. Don't work around it.

## 1. Current state

- `main` @ `1a6df17` (clone from 2026-11-18). The working tree holds the uncommitted glyph-id decoding from 2026-11-25: `document.js`, `index.js`, `document_test.js`, `index_test.js`, `README.md`.
- Tests on 2026-11-29 (cloud copy of the working tree, Node 22.23.5, Linux): document 65/65, index 183/183, files 24/24, install 10/10. Not yet run on Windows or macOS.
- `cache/work/check-ACUV7ZMC.mjs` from the earlier session is gone (it was never in the repo).
- Write access: Uwe has set the API key to read and write for the group DarTwin (`groups/6606399`). Read access is confirmed (`list_libraries` → mode `web`, DarTwin listed). Write access has **not** been verified yet.

## 2. Decisions and check questions

### D1 Glyph-id decoding (already in the working tree)
The shift (character = glyph id + 29 for glyphs 3–97) is **not** specific to ACUV7ZMC. It follows from TrueType's standard glyph order: glyph 3 is the space, U+0020 = 32. ACUV7ZMC (Zhu Xiang et al. 2024, IET/ICaMaL) is only the example where it was found. Which fonts get decoded is decided per font by tests: vowel share raw vs. decoded, a language test per font (≥ 30 words), and a joint function-word test (≥ 10 % decoded, < 3 % raw). Type 3 fonts are never decoded. Glyphs above 97 become U+FFFD and are never guessed. "=" (glyph 32) can't be told from a space. Decoded blocks get status `inferred`.
A shift found dynamically per font (trying offsets) was considered but **not** decided. First the regression has to show whether fonts without Unicode mapping that use another offset exist at all.
**Check:** Does `decodeShiftedFonts` (`document.js` ~1133) decode a font only when all tests pass, and does `decodeGlyphIds` map everything outside 3–97 to U+FFFD? Does the regression over the analysis cache find fonts without a Unicode mapping that stay undecoded and have a constant other offset?

### D2 Classification of the text layer
Classes per page: `plausible` (original text layer, no finding), `ocr` (text from an OCR layer), `repaired` (decoded glyph ids), `image-only` (text layer unusable, readable only from the page image).
- No class `suspect`. A per-page judgement on wrong characters gives false alarms on references, code, formulas and short pages. That is why the existing code judges substitution only over the whole text.
- `repaired` is never "good". Each page carries the number of characters not repaired (U+FFFD from decoded fonts). The invisible "=" remains a known residual risk.
- The classes say "plausible", not "correct". Correctness needs a comparison with the page image or OCR.
- The MCP computes everything from text-layer statistics. It can't interpret images. `get_document_element` returns a PNG that only the model reads.
**Check:** Where does `pdfTextQuality` (`document.js` ~1031) judge `substituted`? Is it really only over the whole text? Can every page be mapped to exactly one of the four classes from the existing per-page data (`pageTextQuality`, `fromOcr`, decoded runs)? Which page falls into none?

### D3 Document status: two separate attributes
- `pageSummary`: derived from the pages. Page ranges per class, sum of characters not repaired, worst class.
- `documentAssessment`: its own judgement, not derivable from the pages. It holds the whole-text substitution test and the plausibility of Zotero's index (plausible / implausible / missing).
**Check:** Can a document have only `plausible` pages and still fail the whole-text test? Construct a test case. If that is impossible with the current thresholds, report it to Uwe before implementing `documentAssessment`.

### D4 Block fields: two axes instead of one `status`
Today `inferred` means both "layout estimated" (headings, tables) and "characters decoded". Proposal: `status` keeps its meaning (structure and layout), and a new field `text` says where the text comes from: `original` / `repaired` / `ocr` / `unreadable`.
**Check:** List every place that sets `status: "inferred"` or `"unidentified"`, and every consumer (`blockJson`, tool descriptions in `index.js` ~2518, tests). Does the new field break an existing output contract? This one was proposed but not yet explicitly confirmed by Uwe. Ask before building it.

### D5 Tags
- Each attachment has **at most one tag with the prefix `text:`**. Writing one removes the other `text:` tags. **All other tags stay untouched**, because more tags may be added in future.
- Values: `text:assessing` (set when assessment of the unit starts), `text:plausible`, `text:ocr`, `text:repaired`, `text:image-only`, `text:no-file`, `text:error`.
- **No `text:` tag = not assessed.** There is no initial tag and no `mark_not_assessed` tool. A `text:assessing` that stays in place marks an aborted run.
- To save writes, `text:assessing` is set for a whole batch of up to 50 attachments in one request.
- `text:no-file` is needed because, according to an older note, many attachments in the group are URL links without a stored file. Whether that is still so: I don't know. ACUV7ZMC could be analysed.
**Check:** Can tags be written on attachment items via the Web API? Does a write that replaces `text:` tags keep every other tag (test against a mocked API)? How many PDF attachments in DarTwin are link attachments (`linkMode`) and not stored files?

### D6 Notes
- Only when there is a finding (any class other than `plausible`, or a `documentAssessment` finding). The note goes under the **parent item**, since attachments can't have child notes, and names the attachment key.
- Contents: a machine-readable marker (attachment key, file MD5, `ANALYSIS_VERSION`), page ranges per class, characters not repaired, document assessment, what to do.
- A later run recognises its own note by the marker. It replaces the note instead of adding a second one, and removes it once the file has no finding any more. The MCP never touches notes without the marker.
**Check:** Is it true that attachments can't have child notes? What happens with a standalone PDF attachment without a parent item? Propose a solution (tag only? standalone note?) and ask Uwe.

### D7 Write layer (`zotero-write.js`, new)
- Writes always go through the Web API, also in local mode (the local API is read-only). Switch: `ZOTERO_WRITE=true`.
- Purpose-bound only: `text:` tags and the MCP's own marked notes. No general write tool.
- Optimistic locking with `If-Unmodified-Since-Version`. On 412, reload and retry. Respect `Backoff`, `Retry-After` and 429.
- Batch writes of up to 50 items per request.
- Without write permission, fail with a clear message, never silently do nothing.
**Check:** Read `/keys/<key>` (this writes nothing) and confirm write permission for group 6606399 before the first write. Confirm the batch limit of 50 and the headers in the current Zotero Web API v3 documentation, not from memory.

### D8 Scaling: job system inside the MCP
Uwe doesn't want one big run: an abort would be hard to troubleshoot and resume. The input may have 600+ items (the literature research alone has over 600 PDFs), but it is broken down into **one unit per PDF attachment**: download, analyse, write tag (and note), done. A unit is idempotent: same MD5 and same `ANALYSIS_VERSION` → nothing to do. A difference → replace.
- It lives inside the MCP, so the model can trigger and monitor runs, not only Uwe. A separate command-line script was dropped.
- `assess_attachments`: input is item keys, a collection, a tag, or the library; options `dryRun` and `concurrency`. It splits the input into units, persists the job (`CACHE_DIR/jobs/<id>.json`), starts a worker pool in the background and returns the job id at once.
- `assessment_job`: `status` (progress, class distribution, errors), `resume` (re-queue open and failed units, including stale `text:assessing` after a restart), `cancel`.
- Parallelism: downloads are I/O-bound. The pdf.js analysis is CPU-bound and single-threaded, so the pool uses `worker_threads` (built into Node, no new dependency). Limits are the cores and the Zotero rate limit. The speed-up is unknown until measured.
- The MCP process lives only as long as Claude Desktop. The persisted job state and idempotent units must cover a restart.
**Check:** Does the MCP's stdio server keep doing background work after a tool call has returned (Claude Desktop, Windows and macOS)? Do `pdfjs-dist` 6.3.289 and `@napi-rs/canvas` load and run inside a `worker_thread`? Measure time and memory per PDF and per worker on 20 PDFs.

### D9 Concurrency is set by the installer, not at every start
The MCP is installed on each machine separately, and the hardware doesn't change. `installer/install-lib.cjs` (runs in Node on Windows and macOS) determines the cores with `os.availableParallelism()` and writes `ZOTERO_CONCURRENCY` (cores − 1, at most 4) into the server's `env` in `claude_desktop_config.json`. The existing compare-before-write (`describeChanges`, ~293) shows the value and asks only when it changes. A value set by hand must survive if the user keeps it in the dialog. Without the entry (manual install), the MCP uses 2 and says so in a note. Memory per worker is still open (see D8). If needed, the installer also takes `os.totalmem()` into account. It must run on the Alienware, the Lenovo T450 and the Mac mini.
**Check:** Is `os.availableParallelism()` available in the Node version the installer ships (`engines`: ≥ 22.13)? Is the result the same through `installWIN.cmd` and `installMAC.command`? Does `install_test.js` cover the new env value and keep a manually set one?

### D10 Assess on read
When `item_fulltext` analyses a PDF in original mode (`query`, `outline` or the parent key), it runs the same unit if `ZOTERO_ASSESS_ON_READ=true`. A failed write must not fail the read: it only adds a note to the answer. Then every PDF Uwe works with has been checked at least once.
**Check:** Which code paths in `index.js` produce an analysis? A fresh analysis, a hit in the analysis cache (`CACHE_DIR/<md5>.v<ANALYSIS_VERSION>.json`, ~1132), `get_document_element`? Should a cache hit also write the tag when it is missing? Propose an answer to Uwe.

### Dropped (do not reopen without Uwe)
`suspect` class; `mark_not_assessed` / initial "not assessed" tag; command-line batch script; working out concurrency at every start; a general write tool.

## 3. Tasks (order; Uwe accepts each step)

1. Classification in `document.js` (D2, D3, D4 after Uwe's OK), with tests. No writes.
2. Write layer (D5–D7) with a mocked API, and the `/keys` check.
3. Job system (D8) and the installer's concurrency (D9).
4. Assess on read (D10).
5. Test runs. Calibration over the analysis cache `C:\Users\chris\AppData\Local\zotero-mcp\cache` (Uwe has agreed). Dry run on 20 PDFs (class distribution, thresholds, time and memory per PDF). Real writes on 5 items Uwe picks; he checks them in Zotero. Then the literature-research collection in parts.
6. **After the test runs:** update the Obsidian note "Zotero and Obsidian Integration" (sections "Two classes of breakage", "Detection"; add tags, notes, jobs, assess on read, write access). This can be done from the claude.ai project if Claude Code has no Obsidian access.
7. Review and commit by Christoph (including the glyph-id decoding), install, restart Claude Desktop.

## 4. Open items from earlier handoffs (not part of this work unless Uwe says so)

- OCR (tesseract.js 7.0.0 as an optional component, on demand per page, cached): not decided.
- `audit_index_coverage` on DarTwin timed out after 140 s. The job system may be the answer. Check whether the audit can use it.
- Lasting fix for ACUV7ZMC: ToUnicode CMaps for the 4 fonts. Glyphs > 97 need the page image.

## 5. Status 2026-11-29 (Lenovo T450) and TODO for the Alienware (2026-11-30)

Done on the Lenovo (uncommitted, in the working tree; details in the thread and in `docs/analysis-versions.md`):
- Task 1: page classes, `pageSummary`, `documentAssessment`, `textSource` (accepted with reservation until real-PDF tests).
- Task 2: `zotero-write.js` (tags as a set of the MCP's own values, marked notes with line hashes, edit detection, line diff; an edited note gets " [modified]" after its title — kept and compared when rebuildable, released plus a new note when not). Two real test writes on ACUV7ZMC / HA42BSMT, cleaned up afterwards.
- Task 3 (prototype, evening of 2026-11-29): `analysis-fingerprint.js` (`analysis=8b973aa9`, replaces `ANALYSIS_VERSION`), `assess.js` (tags and note text), `jobs.js` + `assess-worker.js` (tools `assess_attachments`, `assessment_job`: status, list, resume, cancel, decide), `build-info.js` (writing runs only from code in git), installer (`ZOTERO_CONCURRENCY` 2, `ZOTERO_DATA_DIR`, commit and code hash in `install.json`). 367/367 tests. Dry run over the MCP server on 21 DarTwin PDFs: 25.4 s with 2 workers, 894 MB peak; 19 plausible, 1 repaired (HA42BSMT), 1 plausible + one image-only page (SPVX9PPN, p. 161); 2 plausible PDFs with blocks of undecodable characters (A62XEXYZ, LM26EC3L — LM26EC3L checked against the page image: the page reads fine, but words in some font subsets have no Unicode mapping in the text layer). No writing run yet: needs a commit.
- Decisions since the handoff: one `text:` tag per class present, `text:garbled` for the whole-text finding, standalone PDFs are reported and skipped, tag `MCP-build:<commit>`, real runs only from code that is in git, `analysis=` becomes a hash of the result on fixed test PDFs (no hand-maintained version), a job stops and asks when assessments come from an older build.
- Checks for D8/D9 on the T450 (4 logical cores, 16 GB, Node 24.18): background work after a tool call returns works (SDK client, Windows); pdf.js and canvas run in a worker_thread; 20 local DarTwin PDFs (504 pages): 1 worker 30.8 s / 451 MB peak, 2 → 26.2 s / 664 MB, 3 → 26.6 s / 772 MB, 4 → 24.9 s / 967 MB. All 1071 DarTwin PDFs are stored locally with Zotero's MD5.
- Concurrency default changed (Uwe, 2026-11-29): 2, at most 4 — not cores − 1.

TODO on the Alienware:
1. Pull/copy the working tree (or Christoph's commit, if made) and run all tests (`node --test`).
2. Measure the same 20 PDFs with 1, 2, 3 and 4 workers (time, peak memory): `assess_attachments` with `dryRun: true` and `concurrency` 1–4 on the same item keys, then `assessment_job` status shows time and memory. Note cores (`os.availableParallelism()`) and RAM.
3. Decide whether the installer's default (2) fits the Alienware or should take cores and memory into account.
4. Check that the local Zotero storage path there is `~\Zotero\storage` and that the PDFs are present (else they are downloaded).
5. Mac mini: the same measurement and the `installMAC.command` path are still unchecked.

Done on the Alienware (2026-11-30, uncommitted; i9-11900H, 8 physical / 16 logical cores, 32 GB):
1. Tests: 375/376 at first (peak memory not sampled in short jobs — fixed); now 400/400 with today's changes.
2. Measured (20 PDFs, 1–4 workers via the MCP: 25.9 / 14.5 / 11.3 / 9.0 s; 100 PDFs, 1531 pages, from the working tree: 1 worker 43.2 s, 4 → 13.6 s, 8 → 11.1 s, workers ~91 % busy). The time went into the Zotero requests of the follow-up until the worker no longer waited for them and `inspectNote` was dropped.
3. Installer default (Uwe): half the physical cores (at least 1, no fixed upper value), at most a quarter of the memory at 300 MB per worker → Alienware 4, T450 1. When the entry already has another value (the Alienware's says 2), the installer shows both and asks; Enter = automatic.
4. Storage: `ZOTERO_DATA_DIR` = `C:UserschrisZotero`; all 1067 DarTwin PDFs not in the trash are in `storage` with Zotero's MD5 (10 more belong to trashed items).
5. T450 and Mac mini: `docs/handoff-t450.md`, `docs/handoff-mac-mini.md`; tools for both: `tools/measure-assessment.mjs`, `tools/compare-local-web.mjs`, keys in `tools/dartwin-keys-20.json` / `-100.json`.

TODO after the test runs (Uwe, 2026-11-29): make the library type consistent. `index.js` uses `groups`/`users` internally (as in the URLs), the tools and `zotero-write.js` take `group`/`user`; the job code converts at the boundary (`assessmentAttachments`, `assess_attachments`). Target: one representation `{type: "group"|"user", id}` everywhere, turned into `/groups/…` only where a URL is built. Touches every tool in `index.js`, so its own step with its own tests.

Local API checked (Uwe's TODO, 2026-11-30, Alienware, Zotero desktop running, `X-Zotero-Version: 10.0.8`; group DarTwin, read-only checks against the Web API):
- Works the same: `Total-Results` is sent (pages in parallel work); `/items/<key>/children` (10 parents, same keys); `/collections/<key>/items/top` (623 items, same keys); file download answers 302 with a `file:` URL into local storage; no `Backoff`/`Retry-After` headers; `itemType=-annotation` (negation) is understood.
- Dry run 100 PDFs, 8 workers, same classes on both: local preparing 0.6 s (Web 6.2 s), index request median 25 ms (Web 232 ms), analysis 11.5 s (Web 12.1 s) — the analysis is CPU-bound either way.
- Differs — cause found and evened out (Uwe, 2026-11-30): the trash. The local API treats children of trashed items as trashed, the Web API doesn't (DarTwin: 627 notes and 10 attachments, among them GTHPXP59 of the 20-PDF set, belong to trashed items; the local note listing's 11 = 639 − 627 − 1). One rule for every tool now (item, its parent or an annotation's attachment's parent in `/items/trash?format=keys`); `itemKey` asks with `itemType=-annotation` and reads every page; local `list_libraries` lists the groups (`/users/0/groups`); form feeds, creator-type order and `numChildren` of child items evened out. Details: README "Local API vs Web API".
- Compared tool by tool (2026-11-30, every tool, DarTwin): same answers except `mode`, the user library's id (`0` vs `20982918`), and `addedBy` (the local API has no `createdByUser`). `numChildren` of parent items: the Web API counts children trashed on their own; corrected from `/items/trash?itemType=attachment || note` (Uwe, 2026-11-30), now the same. `audit_index_coverage` over the whole group: 1139 attachments, same status for each, 35 s local vs 307 s Web. Assessment dry run of the 20-PDF set: 19 PDFs (GTHPXP59 left out) on both.
- Zotero's 4-request rule is a Web API rule; locally the 4 slots are not needed for Zotero, but the jobs are CPU-bound anyway — no change.

Measurement keys (2026-11-30, Alienware): 20 PDFs = CICCY3FM, PF35HW67 (books) + 22HM4YKF 3SK7J3FK 64J44PK3 7DUXQN5N 9DLE2SE8 BDR5ZDN9 CRDENSHU EM75VZL8 GTHPXP59 IFYCNGW7 K5CN2UL6 LTJZR3N7 NZSVNAI6 QN4RQM7G S45PSX4C TNUWE977 VTHIY3LJ XJN4KUE7 (every n-th conference/journal PDF of DarTwin, sorted by attachment key). The 100-PDF set is the same rule with 98 papers plus the two books (1531 pages): CICCY3FM PF35HW67 22HM4YKF 2EM8YTGM 2LLYCU28 2X2DG86R 39J47492 3GXTY8V5 3WRL3KVE 4CUXHXMN 4PB8Z43D 4XG4MGRS 5AQK3ZPP 5YNHSRYS 6APP3M7K 6GRFTXGQ 6PZ5JLZI 6TWMPDJH 75KXB7KC 7DUXQN5N 7LJRLCQW 7X9QAYLH 8DRRY3YM 8IYM8NRM 8W6YV4C8 9I6AQBMG 9YQ5XSFK A7B6D52I AI8AFJ7A AX2QZSPI BCFBU9MU BJZU4H95 C2NCU5ZW C753RKMD CE62FLZT CKQYUZ3H CRDENSHU D5PBV55B DFLESZIH DZTTNSLZ E9JIRKMN EJS545XM ERH2JFL7 F7AFABRJ FJWMPVB7 FUCWRM9F GAIPLKQF GINHKHQB GYEHIXPK HE3DVUL4 HKBLXNBW HUF2R6W5 I3NNFMJW IFYCNGW7 IMIXPHRQ J26CLMA4 JCGTWAGN JQ8ERJ8A JY6Q3BRL KABPJSLV KM8HM7YZ KSA4WSYG LAYI2KKW LKQW8HK4 LR8UAR54 LZVIG9KQ MFW7DM8D MQWRQDJZ NAH8GY2H NK8I6EKV NZSVNAI6 PI4SVJFT PSB7FS5L Q2MLUAU3 QA9AAFU8 QGJCVPLJ QRM3E3EA QY24U3Y3 R7H4L8AW RKYRTIBP RS49BSSD S2CB8A3P S8WNZLLA SLFB6H4A SVCYSY68 T6AQMPGG TGDAA8ZE TNEITW9U U2R37X62 UF9QJ3QM URYGNJN7 V5Y9DCJP VL3IABST VUIMMEGT W6X5VQSJ WI37UMBK WMMFR6FA WXLBT4E4 XD23ZCKR XQITPBEX

Decision 2026-11-29 evening (changes D5): no `text:assessing`. An attachment keeps its last complete assessment (or no `text:` tag = not assessed) until the new one is written; a unit writes the note first and the tags last; an unchanged result writes nothing. Aborts: the job file (`interrupted`, open units, `resume`); a note whose marker (commit, MD5) doesn't match the tags is reported as `noteMismatch`. Old `text:assessing` tags from the prototype are removed as the MCP's own.

Decision 2026-11-29 (Uwe): in the MCP's notes the MCP's content wins — a person may comment, not delete. Rebuildable edited note: deleted MCP lines are restored in place, a changed MCP line gets its original back with the person's version right below, added lines stay (with formatting), title gets " [modified]"; written once, later runs write nothing. Not rebuildable: " [modified]", released, new note.

Decision 2026-11-29 (Uwe): note and tags never name different builds. On a build change with `rerun` the note is updated first (marker gets the new commit; the commit is not part of the line hashes), then the tags. Attachments already assessed by the running build are skipped (`current`); `recheck: true` assesses them anyway.
