# Analysis history

What the PDF analysis does is identified by its **fingerprint**: a short hash
of the results on a fixed set of test inputs (`analysis-fingerprint.js`; one
input per case the analysis tells apart — two columns, a Type 3 font, a scan
with only a running head, an OCR layer, a table, glyph ids, substituted
letters, symbols instead of letters, a stray undecodable block). No number is
kept by hand. A change of the code that leaves every result as it was keeps
the fingerprint; a change of a result changes it, also when it comes from a
dependency (pdf.js reads the real test PDFs).

The fingerprint is part of the analysis cache file names of `item_fulltext`
(`<md5>.a<fingerprint>.json`) and of the marker line of every assessment note
(`analysis=…`), next to the git commit of the build (`commit=…`). An edited
note is compared with its original only when the text the MCP would write
now has exactly the line hashes recorded in the marker — checked, not assumed
(`zotero-write.js`). Otherwise the original can't be rebuilt from the code:
the edited note gets " [modified]" after its title, is released, and a new
note is written.
This history is then the only way to explain an old note.

**Rule:** every new fingerprint gets a section here, with the fingerprint in
backticks in its heading (a test fails otherwise), that says exactly what
changes

- in the analysis result (fields added, removed or renamed; values whose
  meaning changes; thresholds),
- in the page classes and `text:` tags (which file now gets which tag),
- in the note text (lines added, removed or worded differently, their order).

Precise enough that an old note can be explained from a new one, and the other
way round. "Various improvements" is not an entry. When the test inputs
themselves change (a case added), say so too — the fingerprint changes
without the analysis changing.

Limit: a change that only affects PDFs unlike any test input goes unnoticed.
Every new case the code distinguishes needs a test input.

## `8b973aa9` (2026-11-29, text-layer assessment; not yet committed)

First fingerprint. Before it, a hand-kept `ANALYSIS_VERSION` (2–5 in the
commits 7711c4e, ba6c810, 1a6df17, 3de21eb; what each changed is only in
`git log -p document.js`) — removed.

Result, compared with commit 3de21eb (`ANALYSIS_VERSION` 5):
- New `textSource` on every block, and on tables and figures with text:
  `original`, `ocr`, `repaired`, `image-only`, `zotero-index`.
- `status` is about structure only. Decoded text no longer makes a block
  `inferred` (it did); blocks of mostly undecodable characters are no longer
  `unidentified` (they were) but keep their structural status and get
  `textSource: "image-only"`. `unidentified` is left for elements.
- Zotero's index: a paragraph joined across line breaks is `inferred` with
  `joined: "across lines"` (was `original`).
- New `pageClasses` (per page: `plausible`, `ocr`, `repaired` with
  `unrepaired`, `image-only` with `why`, or `null` = not judged),
  `pageSummary` and `documentAssessment` (`text` verdict; `index` filled in
  by the caller).
- Page with almost no text: fewer than 20 non-space characters without
  running heads/feet and page numbers. It is `image-only` if an image covers
  at least 90% of the document's type area (median extent of the body text
  of the other pages), or 85% of the page when the file has no body text;
  else not judged.
- Ranking image-only > ocr > repaired > plausible.

Tags: one `text:` tag per page class present; `text:garbled` when the
whole-text test fails; `text:image-only` alone when no page could be judged;
`MCP-build:<commit>`.

Note text (first version, `assess.js`; format of `zotero-write.js`: title as a
heading, one paragraph per line, marker line last with `attachment`, `md5`,
`analysis`, `commit`, `checked` date and `lines` hashes; the date is not part
of the hashes):
1. `Text layer check: <values>` (heading)
2. `Attachment <key> (PDF, <n> pages), checked by zotero-mcp.`
3. One line per class present, in the order plausible, repaired, ocr,
   image-only (image-only once per reason), then the pages not judged.
4. For repaired: the decoded fonts, then the characters not repaired per page.
5. Blocks of undecodable characters on otherwise readable pages.
6. `Whole-text check: …`, `Zotero's index: …`
7. `What to do: …`
