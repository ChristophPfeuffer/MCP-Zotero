# Handoff — MCP-Zotero: printed page numbers not detected (status 2026-10-26)

Goal: `item_fulltext` should cite printed pages ("p. N") instead of falling back to "pos. N" when the PDF carries page numbers in its running heads/feet, also when numbers have symbols attached (":2", "[12]", "12.", "–12–") and when heads sit outside a narrow margin band. Trigger case: D38PXVM4 (Gomes et al., "Co-simulation: a Survey", ACM preprint, 35 pages); its attachment currently returns "pos. N" for every page.

## Status
- Diagnosis done; **nothing implemented yet**. Plan below was agreed in principle by Uwe ("your fixes are a good proposal") and then extended with his design input; final go for implementation still pending.
- Baseline: `node --test document_test.js` → 41/41 pass (2026-10-22, Windows repo).

## Code locations
- Windows (alienware): repo `C:\Users\chris\GitHub\MCP-Zotero` (HEAD 4b1c94c "Update Page Identification"); installed copy `C:\Users\chris\AppData\Local\zotero-mcp` — `index.js`, `document.js`, `pdf-engine.js` byte-identical to the repo (checked 2026-10-22).
- Mac mini: repo `~/Dokumente/GitHub/MCP-Zotero` (also HEAD 4b1c94c, 2026-10-26); install folder per `install.js`: `~/Library/Application Support/zotero-mcp` (not checked).
- PDF cache (Windows): `…\zotero-mcp\cache\<md5>.pdf`; D38PXVM4's PDF = `2c3a4ff65832ae7e575ca0e5c47b1839.pdf`. The cache (many PDFs) is a ready regression corpus.
- Relevant functions in `document.js`: `markFurniture()` (~l. 251), `pageNumberKind()` (~l. 773), `printedPageLabels()` (~l. 810), `choosePageLabels()` (~l. 885). Debug helper (Windows repo, untracked): `cache/work/dbg.mjs <pdf> <pos…>`.

## Root causes (verified on the cached PDF)
1. **Symbols block the number.** `printedPageLabels()` splits heads into tokens and tests each with `pageNumberKind()`, which only accepts bare tokens (`^\d{1,7}$`, canonical roman, `A-3`-style prefixes). ":2" / ":3" are rejected. Same limitation in the lone-number check in `markFurniture()`.
2. **Fixed margin band too narrow.** Heads/feet are only considered at `y > 0.92·H` or `y < 0.08·H`. In D38PXVM4 the heads ":2 C. Gomes et al." / "Co-simulation: a Survey :3" sit at y = 653 of H = 720 (0.907) → never marked as furniture, never scanned. The foot (y = 40, "ACM Computing Surveys, Vol. 1, …") is found but carries no page number. The PDF has no own `/PageLabels` (`getPageLabels()` → null).

## Measured cost (D38PXVM4, Linux VM on the Windows machine)
readPdf (text of all pages) 1,460 ms · layout 29 ms · page-label detection 1 ms. `readPdf` always parses every page; parsed documents are cached only in memory (last 3), PDFs on disk by md5. → Scanning all pages for labels is essentially free; the expensive part is re-parsing after every restart.

## Plan (pending go)
| # | Step | Where | Result |
|---|---|---|---|
| 1 | Strip leading/trailing non-letter/non-digit chars from each token before `pageNumberKind()` (incl. the "constant text" neighbour check and the lone-number check in `markFurniture()`); inner symbols stay (`A-3`, `1.05.06`) | `document.js` | ":2", "[12]", "12.", "–12–" recognised |
| 2 | Replace fixed % bands with a relative "outermost line" rule: up to 2 topmost and 2 bottommost lines per page, separated from the body by a gap > normal line spacing or a different font size; shared by `markFurniture()` and `printedPageLabels()`. Repetition rule for furniture stays | `document.js` | No fixed box |
| 3 | A series needs ≥ 3 pages (≤ 4-page documents: 2) | `document.js` | Fewer false labels |
| 4 | Persist the analysis result (labels + blocks) on disk as `<md5>.v<ANALYSIS_VERSION>.json`; bump the version when analysis code changes | `index.js`, cache | Each document analysed once |
| 5 | New tests (ACM heads at 0.907·H, symbol variants, cover page, short doc); run `document_test.js`, `index_test.js`, `files_test.js` | `node --test` | All green |
| 6 | Old vs new labels over every cached PDF; report every changed document (incl. D38PXVM4) to Uwe before installing | `device_bash` | Regression evidence |
| 7 | Install via the installer (or copy files to the install folder); restart Claude Desktop | install folder | Live |

Expected for D38PXVM4: pages 2–35 → "p. 2"…"p. 35"; unnumbered first page filled as "p. 1" (existing fill rule for an article's blind first page).

## Decisions / design rationale
- No sampling of "3 consecutive body pages" and no main-body detection: series voting over all pages already handles covers, front matter and unnumbered parts (a cover joins no series; series stop at a page whose own number disagrees), and costs ~1 ms. Uwe's "3 consecutive pages" idea becomes the series minimum (step 3).
- Left/right alternation needs no extra handling: first and last token of every head are candidates.
- Years/volume numbers in heads ("2018") are not mistaken for page numbers: their offset to the page position doesn't stay constant.

## Notes for later
- `node_modules/` is listed in `.gitignore` but 3,389 files under it are tracked anyway (last touched in commit 8ac6fd3). Every `npm ci` (the installer runs it in the repo) rewrites them for the current OS, so git shows changes after installing on the other machine — on the Mac (2026-10-24): `@napi-rs/canvas` win32-x64 → darwin-arm64 in `.package-lock.json`, `.bin/node-which` shim → symlink, `.cmd`/`.ps1` shims deleted, CRLF → LF in `json-schema-typed`. No source change. Fix: `git rm -r --cached node_modules` and commit; the installer never takes `node_modules` from the repo (it runs `npm ci --omit=dev` in the install folder).
- `device_bash` runs on a Linux VM; heredocs (`<<'EOF'`) triggered a 403 from the bridge — use `node --input-type=module -e '…'` or write files via python instead.
- `@napi-rs/canvas` native binding missing in the VM (warnings only; text extraction works).
- Git commits are left to Christoph: git in the VM can't delete its own lock files without session delete permission.
