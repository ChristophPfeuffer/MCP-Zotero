// Document model for item_fulltext: turns a source (PDF layout, HTML snapshot,
// or Zotero's plain-text index) into ordered blocks (headings, paragraphs,
// footnotes) and elements (images, drawings, tables), and answers queries on
// it with whole paragraphs plus context, whole sections, or an outline.
//
// Pure logic only — no I/O, no pdf.js. The PDF and HTML readers in
// pdf-engine.js produce the inputs; this file is what the tests exercise.
//
// Two independent axes on every delivered block/element:
//
// status — structure and boundaries:
//   original      structure/boundaries come 1:1 from the source (HTML headings
//                 and tables, embedded raster images, a PDF paragraph on one
//                 page and column)
//   inferred      structure derived (paragraph joined across a column/page
//                 break or, in Zotero's index, across line breaks; headings
//                 found by font; table grid from aligned text; drawing area
//                 from lines) — check against the evidence image
//   unidentified  an element with no interpretation (e.g. a page without a
//                 text layer); never used for text blocks
//
// textSource — where the characters come from (blocks, and elements with text):
//   original      the source's own text (PDF text layer, HTML)
//   ocr           a PDF's OCR text layer (invisible GlyphLessFont)
//   repaired      decoded from glyph ids (decodeShiftedFonts)
//   image-only    mostly undecodable characters: read it from the page image
//   zotero-index  Zotero's plain-text index (how Zotero got it is unknown)
// The PDF page classes (pageClasses) and the 'text:' tags use the same words,
// except that a page whose text layer shows no finding is 'plausible'.
//
// Text normalization (applied silently, documented in the tool description):
// spacing accents placed next to a letter by older TeX fonts are combined with
// that letter ("J ́erˆome" -> "Jérôme"), typographic ligatures are split
// ("ﬁ" -> "fi"), and the result is Unicode NFC.

// ---------------------------------------------------------------------------
// Text normalization
// ---------------------------------------------------------------------------

// Spacing accent -> combining accent.
const SPACING_TO_COMBINING = {
  "´": "́", // ´ acute
  "`": "̀", // ` grave
  "ˆ": "̂", // ˆ circumflex
  "˜": "̃", // ˜ tilde
  "¨": "̈", // ¨ diaeresis
  "˚": "̊", // ˚ ring
  "¸": "̧", // ¸ cedilla
  "ˇ": "̌", // ˇ caron
  "˘": "̆", // ˘ breve
  "˝": "̋", // ˝ double acute
  "¯": "̄", // ¯ macron
  "˙": "̇", // ˙ dot above
};
const LIGATURES = { "ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "ﬅ": "st", "ﬆ": "st" };
const ACCENT_CLASS = Object.keys(SPACING_TO_COMBINING).map((c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
// accent (optionally with stray spaces around it) directly before a letter;
// the accent must follow a letter or a space so "ˆ" in "x^2"-like math stays.
const ACCENT_BEFORE_LETTER = new RegExp(`(^|[\\p{L}\\s])\\s?([${ACCENT_CLASS}])\\s?(\\p{L})`, "gu");

// A combining accent that the extraction separated from its letter by a space
// and put in front of it (as in Zotero's index: "J ́er").
const COMBINING_BEFORE_LETTER = /(^|[\p{L}\s])\s([̀-ͯ])(\p{L})/gu;

// Text as it should read: ligatures resolved, accents that the PDF placed
// before their letter joined to it (see the tables above).
function normalizeText(s) {
  if (!s) return s;
  let t = s.replace(/[ﬀ-ﬆ]/g, (c) => LIGATURES[c]);
  t = t.replace(COMBINING_BEFORE_LETTER, (m, pre, acc, letter) => {
    const composed = (letter + acc).normalize("NFC");
    return composed.length === 1 ? pre + composed : m;
  });
  t = t.replace(ACCENT_BEFORE_LETTER, (m, pre, acc, letter) => {
    const composed = (letter + SPACING_TO_COMBINING[acc]).normalize("NFC");
    // only if Unicode has a precomposed letter — otherwise leave the source as is
    return composed.length === 1 ? pre + composed : m;
  });
  return t.normalize("NFC");
}

// Lower-case form used only for matching; also matches a word split by a
// line-break hyphen ("imple-mentation" ~ "implementation").
function matchForms(text) {
  const lower = normalizeText(text).toLowerCase().replace(/\s+/g, " ");
  return [lower, lower.replace(/(\p{Ll})-\s?(\p{Ll})/gu, "$1$2")];
}

const TERMINAL = /[.!?:;]["'”’)\]]?$/;
const CAPTION = /^(table|tab\.|tabelle|fig\.?|figure|abb\.?|abbildung|listing)\s*[\dIVXLC]+/i;

// ---------------------------------------------------------------------------
// PDF page layout: lines, columns, footnotes, reading order
// ---------------------------------------------------------------------------

function mode(values) {
  const m = new Map();
  for (const v of values) m.set(v, (m.get(v) || 0) + 1);
  let best = null;
  let n = -1;
  for (const [v, c] of m) {
    if (c > n) {
      best = v;
      n = c;
    }
  }
  return best;
}

// runs: [{str, x, y, w, size, font}] in PDF user space (y = baseline, origin
// bottom-left). Returns lines in reading order plus page facts.
function layoutPage(runs, pageW, pageH, { position = 0, singleColumn = false } = {}) {
  const rs = runs.filter((r) => typeof r.str === "string" && r.str.trim() !== "");
  if (rs.length === 0) return { position, pageW, pageH, lines: [], footnotes: [], edges: {}, twoColumns: false, gutter: null, bodySize: null, textless: true };

  const sizeChars = new Map();
  for (const r of rs) sizeChars.set(r.size, (sizeChars.get(r.size) || 0) + r.str.length);
  const bodySize = [...sizeChars.entries()].sort((a, b) => b[1] - a[1])[0][0];

  // gutter: middle of the widest band in the middle third crossed by the
  // fewest line segments. Measured on segments, not on pdf.js runs: some PDFs
  // (dvips → Distiller) place every word or kerning piece separately, so one
  // line arrives as ~11 runs with gaps between them. Counted in runs, those
  // word gaps looked like a gutter (the threshold grew with the run count
  // while the crossing count can grow by at most one per line) and whole
  // single-column books were read as two columns.
  const segs = lineSegments(rs);
  const scan = [];
  for (let x = pageW * 0.35; x <= pageW * 0.65; x += 1) {
    scan.push({ x, crossing: segs.filter((s) => s.x0 < x - 1 && s.x1 > x + 1).length });
  }
  const best = Math.min(...scan.map((s) => s.crossing));
  let gutter = null;
  let bestLen = 0;
  for (let i = 0; i < scan.length; ) {
    if (scan[i].crossing !== best) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < scan.length && scan[j + 1].crossing === best) j++;
    if (j - i + 1 > bestLen) {
      bestLen = j - i + 1;
      gutter = (scan[i].x + scan[j].x) / 2;
    }
    i = j + 1;
  }
  const leftN = segs.filter((s) => s.x1 <= gutter).length;
  const rightN = segs.filter((s) => s.x0 >= gutter).length;
  // singleColumn: a page whose text can't be decoded (see pageTextQuality) —
  // its runs are no reliable evidence for columns.
  // Both sides must hold running text: most of their text width is in long
  // lines, not in table cells, diagram labels or a figure next to the text
  // (those leave a free band in the middle too). Weighted by width, so a few
  // dozen short figure labels in one column don't outvote its text lines.
  const textual = (side) => {
    const total = side.reduce((n, s) => n + (s.x1 - s.x0), 0);
    const long = side.filter((s) => s.x1 - s.x0 >= pageW * COLUMN_LINE_MIN).reduce((n, s) => n + (s.x1 - s.x0), 0);
    const longLines = side.filter((s) => s.x1 - s.x0 >= pageW * COLUMN_LINE_MIN).length;
    // and a column has a few lines at least: a short table of three rows or
    // two captions side by side under figures are no columns
    return total > 0 && long >= total * 0.5 && longLines >= COLUMN_MIN_LINES;
  };
  const twoColumns =
    !singleColumn &&
    best <= segs.length * GUTTER_CROSSING_MAX &&
    leftN > segs.length * 0.2 &&
    rightN > segs.length * 0.2 &&
    textual(segs.filter((s) => s.x1 <= gutter)) &&
    textual(segs.filter((s) => s.x0 >= gutter));

  for (const r of rs) {
    r.column = !twoColumns ? 1 : r.x < gutter && r.x + r.w > gutter ? 0 : r.x + r.w <= gutter ? 1 : 2;
  }
  if (twoColumns) markFullWidthRows(rs, pageW);

  // lines: same column, baseline within 30% of the font size
  const lines = [];
  for (const r of [...rs].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const tol = Math.max(1.5, r.size * 0.3);
    const line = lines.find((l) => l.column === r.column && Math.abs(l.y - r.y) <= tol);
    if (line) line.runs.push(r);
    else lines.push({ column: r.column, y: r.y, runs: [r] });
  }
  // A column piece on the same baseline as a spanning line belongs to that
  // row (e.g. a running head "240 • R. Conradi …" whose name part crosses the
  // gutter). Kept apart it would sit exactly on the band cut below and be lost.
  for (const s of lines.filter((l) => l.column === 0)) {
    const tol = Math.max(1.5, mode(s.runs.map((r) => r.size)) * 0.3);
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (l !== s && l.column !== 0 && Math.abs(l.y - s.y) <= tol) {
        for (const r of l.runs) r.column = 0;
        s.runs.push(...l.runs);
        lines.splice(i, 1);
      }
    }
  }
  for (const l of lines) {
    l.runs.sort((a, b) => a.x - b.x);
    let text = "";
    let prevEnd = null;
    for (const r of l.runs) {
      const gap = prevEnd === null ? 0 : r.x - prevEnd;
      if (text && gap > r.size * 0.15 && !text.endsWith(" ") && !r.str.startsWith(" ")) text += " ";
      text += r.str;
      prevEnd = r.x + r.w;
    }
    l.text = text.replace(/\s+/g, " ").trim();
    l.decoded = l.runs.some((r) => r.decoded); // text decoded from glyph ids (decodeShiftedFonts)
    l.ocr = l.runs.some((r) => OCR_FONT.test(r.font || "")); // text from an OCR layer
    l.x0 = Math.min(...l.runs.map((r) => r.x));
    l.x1 = Math.max(...l.runs.map((r) => r.x + r.w));
    l.size = mode(l.runs.map((r) => r.size));
    l.top = l.y + l.size;
    l.bottom = l.y - l.size * 0.25;
    l.bold = l.runs.every((r) => /bold|black|heavy|semibold|cmbx/i.test(r.font || ""));
    l.position = position;
    // cells: gaps clearly wider than a word space split a line into cells
    const cells = [];
    for (const r of l.runs) {
      const last = cells[cells.length - 1];
      if (last && r.x - last.x1 <= l.size * 1.2) {
        last.text += (r.x - last.x1 > l.size * 0.15 ? " " : "") + r.str;
        last.x1 = r.x + r.w;
      } else {
        cells.push({ x0: r.x, x1: r.x + r.w, text: r.str });
      }
    }
    l.cells = cells.map((c) => ({ ...c, text: c.text.replace(/\s+/g, " ").trim() }));
    l.footnote = l.size < bodySize * 0.9 && l.y < pageH * 0.15;
  }

  // reading order: bands separated by spanning lines; in each band the left
  // column top to bottom, then the right one. Footnotes are kept apart.
  const spanning = lines.filter((l) => l.column === 0).sort((a, b) => b.y - a.y);
  const ordered = [];
  let top = Infinity;
  for (const cut of [...spanning.map((s) => s.y), -Infinity]) {
    const inBand = (l) => l.y < top && l.y > cut && l.column !== 0 && !l.footnote;
    for (const col of [1, 2]) ordered.push(...lines.filter((l) => inBand(l) && l.column === col).sort((a, b) => b.y - a.y));
    const s = spanning.filter((x) => x.y === cut && !x.footnote);
    ordered.push(...s);
    top = cut;
  }
  const footnotes = lines.filter((l) => l.footnote).sort((a, b) => b.y - a.y);

  // column edges (left/right margin) for paragraph and wrap-around detection
  const edges = {};
  for (const col of twoColumns ? [0, 1, 2] : [1]) {
    const ls = lines.filter((l) => l.column === col && !l.footnote);
    if (ls.length) edges[col] = { left: mode(ls.map((l) => Math.round(l.x0))), right: mode(ls.map((l) => Math.round(l.x1))) };
  }
  return { position, pageW, pageH, runs: rs, lines: ordered, footnotes, twoColumns, gutter: twoColumns ? gutter : null, bodySize, edges };
}

// Line segments for the gutter scan: runs on one baseline joined while the
// gap between them stays below SEGMENT_GAP × font size — a word space (even a
// stretched one in justified text) joins, a column gutter (usually 1.5–2.5 em)
// doesn't. Returns [{x0, x1, y}].
const SEGMENT_GAP = 1.0;
// A line of a text column is at least this share of the page width (a column
// of a two-column page is ~40 % wide; its lines are mostly full).
const COLUMN_LINE_MIN = 0.2;
// At most this share of a page's segments may cross the gutter (full-width
// captions, figure labels). Measured on 99 cached PDFs: real two-column pages
// ≤ 0.07, single-column pages ≥ 0.12.
const GUTTER_CROSSING_MAX = 0.1;
const COLUMN_MIN_LINES = 5;
// The text runs of a page grouped into lines (top to bottom, left to right),
// each split where a gap suggests a column gutter (see the constants above).
function lineSegments(rs) {
  const lines = [];
  for (const r of [...rs].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const tol = Math.max(1.5, r.size * 0.3);
    const line = lines.find((l) => Math.abs(l.y - r.y) <= tol);
    if (line) line.runs.push(r);
    else lines.push({ y: r.y, runs: [r] });
  }
  const segs = [];
  for (const l of lines) {
    let cur = null;
    for (const r of l.runs.sort((a, b) => a.x - b.x)) {
      const x1 = r.x + Math.max(r.w, 0);
      if (cur && r.x - cur.x1 <= SEGMENT_GAP * Math.max(r.size, cur.size)) {
        cur.x1 = Math.max(cur.x1, x1);
        cur.size = Math.max(cur.size, r.size);
      } else {
        cur = { x0: r.x, x1, y: l.y, size: r.size };
        segs.push(cur);
      }
    }
  }
  return segs;
}

// In two-column pages a full-width table whose cells don't cross the gutter
// would otherwise be split into the two columns. Rows of short, widely spaced
// cells across both columns, three or more in a row, are taken as one
// full-width block (column 0). Ordinary text lines fill their column, so two
// text lines that share a baseline don't qualify.
function markFullWidthRows(rs, pageW) {
  const rows = [];
  for (const r of [...rs].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const row = rows.find((w) => Math.abs(w.y - r.y) <= Math.max(1.5, r.size * 0.3));
    if (row) row.runs.push(r);
    else rows.push({ y: r.y, size: r.size, runs: [r] });
  }
  for (const w of rows) {
    w.runs.sort((a, b) => a.x - b.x);
    const cells = [];
    for (const r of w.runs) {
      const last = cells[cells.length - 1];
      if (last && r.x - last.x1 <= r.size * 1.2) last.x1 = r.x + r.w;
      else cells.push({ x0: r.x, x1: r.x + r.w });
    }
    const sides = new Set(w.runs.map((r) => r.column));
    w.tableLike = cells.length >= 3 && sides.size >= 2 && cells.every((c) => c.x1 - c.x0 < pageW * 0.25);
  }
  for (let i = 0; i < rows.length; ) {
    if (!rows[i].tableLike) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < rows.length && rows[j + 1].tableLike && rows[j].y - rows[j + 1].y < rows[j].size * 2.5) j++;
    if (j - i + 1 >= 3) for (const w of rows.slice(i, j + 1)) for (const r of w.runs) r.column = 0;
    i = j + 1;
  }
}

// What the analysis does is identified by its result, not by a number kept
// by hand: see analysis-fingerprint.js and docs/analysis-versions.md.

// Edge lines: the running heads/feet of a page, found by their position
// relative to the text — not only by a narrow margin band (an ACM preprint's
// running head sits at 0.907 of the page height). From the top (and from
// the bottom) at most EDGE_MAX_LINES outermost lines qualify, and only if the
// first break after them — a gap clearly wider than the page's normal line
// spacing, or a change of font size — comes within those lines. They must lie
// in the outer EDGE_ZONE of the page height (a loose guard: the last line of
// a half-empty page is no running foot). Sets l.edge = "top" | "bottom" and
// l.edgeRank (1 = outermost).
const EDGE_MAX_LINES = 2;
const EDGE_GAP = 1.5; // × normal line spacing
const EDGE_ZONE = 0.25; // share of the page height at the top and at the bottom
// Lines in the outermost EDGE_BAND of the page are edge lines in any case
// (independent of the relative rule): watermarks and multi-line feet such as
// "Licensed to … / Order … / Single user licence …" sit there.
const EDGE_BAND = 0.08;
// A line that is only a page number may sit a little further in (chapter
// openings): LONE_NUMBER_BAND.
const LONE_NUMBER_BAND = 0.1;
// Marks a page's running heads and feet (see the comment above EDGE_MAX_LINES).
function markEdgeLines(p) {
  const all = [...(p.lines || []), ...(p.footnotes || [])].filter((l) => typeof l.y === "number");
  for (const l of all) {
    delete l.edge;
    delete l.edgeRank;
    delete l.edgeBand;
  }
  const sorted = [...all].sort((a, b) => b.y - a.y);
  // normal line spacing: most frequent baseline step between neighbouring
  // lines of the same column (steps over 3 font sizes are paragraph or
  // figure gaps, not line spacing)
  const steps = [];
  for (const col of new Set(sorted.map((l) => l.column))) {
    const ls = sorted.filter((l) => l.column === col);
    for (let i = 1; i < ls.length; i++) {
      const d = ls[i - 1].y - ls[i].y;
      const size = ls[i].size || p.bodySize || 10;
      if (d > size * 0.5 && d <= size * 3) steps.push(Math.round(d * 2) / 2);
    }
  }
  const spacing = steps.length ? mode(steps) : (p.bodySize || 10) * 1.2;
  const brk = (a, b) => !b || Math.abs(a.y - b.y) > spacing * EDGE_GAP || Boolean(a.size && b.size && Math.abs(a.size - b.size) >= 0.5);
  const inZone = (l, side) => !p.pageH || (side === "top" ? l.y >= p.pageH * (1 - EDGE_ZONE) : l.y <= p.pageH * EDGE_ZONE);
  const mark = (seq, side) => {
    for (let k = 0; k < EDGE_MAX_LINES && k < seq.length; k++) {
      if (!inZone(seq[k], side)) return;
      if (brk(seq[k], seq[k + 1])) {
        for (let i = 0; i <= k; i++) {
          if (seq[i].edge) continue; // already a top edge line
          seq[i].edge = side;
          seq[i].edgeRank = i + 1;
        }
        return;
      }
    }
  };
  mark(sorted, "top");
  mark([...sorted].reverse(), "bottom");
  // Edge lines are set apart from a body. If they took every line (a page
  // with one body line and a page number), only the side whose outermost line
  // is nearer its page edge keeps them. A page with a single line: that line
  // is an edge line (of the nearer side) only if it is short — a page number
  // on an otherwise empty page, not a line of running text.
  if (sorted.length && sorted.every((l) => l.edge)) {
    const top = sorted[0];
    const bottom = sorted[sorted.length - 1];
    const keep = !p.pageH || p.pageH - top.y <= bottom.y ? "top" : "bottom";
    for (const l of sorted) {
      delete l.edge;
      delete l.edgeRank;
    }
    if (sorted.length === 1) {
      if (top.text.trim().split(/\s+/).length <= 3) {
        top.edge = keep;
        top.edgeRank = 1;
      }
    } else {
      mark(keep === "top" ? sorted : [...sorted].reverse(), keep);
    }
  }
  if (p.pageH) {
    for (const [i, l] of sorted.entries()) {
      const top = l.y > p.pageH * (1 - EDGE_BAND);
      if (!top && !(l.y < p.pageH * EDGE_BAND)) continue;
      l.edgeBand = true;
      if (l.edge) continue;
      l.edge = top ? "top" : "bottom";
      l.edgeRank = top ? i + 1 : sorted.length - i;
    }
  }
}

// A token without the punctuation around it: ":2", "[12]", "12." and "–12–"
// become the bare number; inner characters stay ("A-3", "1.05.06"). Only
// punctuation, symbols and spaces are dropped: control characters from a font
// without a Unicode map ("\u00151") stay, so such garbage is no number.
const bareToken = (t) => String(t).replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "");

// Lines that repeat at the top/bottom of most pages (running heads, page
// numbers) — "furniture", not content. Repetition counts among edge lines
// (markEdgeLines) only. A line that is only a page number (within the edge
// lines or LONE_NUMBER_BAND) is furniture if it is the page's printed number,
// or — where no number series covers that page — if it lies in that band or
// is the outermost line; a lone number that disagrees with the series (a code
// line number, a footnote mark, a figure label) stays text.
function markFurniture(pages) {
  for (const p of pages) markEdgeLines(p);
  const key = (l) => l.text.replace(/\d+/g, "#").toLowerCase();
  const counts = new Map();
  for (const p of pages) {
    const seen = new Set();
    for (const l of [...p.lines, ...p.footnotes]) if (l.edge) seen.add(key(l));
    for (const k of seen) counts.set(k, (counts.get(k) || 0) + 1);
  }
  // Running heads alternate between left and right pages, so one of them is
  // on (just under) half of the pages — 40% is enough at the page edge.
  const min = Math.max(2, Math.ceil(pages.length * 0.4));
  for (const p of pages) {
    for (const l of [...p.lines, ...p.footnotes]) if (l.edge && pages.length >= 3 && counts.get(key(l)) >= min) l.furniture = true;
  }
  // lone page numbers, checked against the printed numbering
  const labels = printedPageLabels(pages);
  for (const p of pages) {
    const label = labels ? labels[p.position] : null;
    for (const l of [...p.lines, ...p.footnotes]) {
      if (l.furniture) continue;
      const nearEdge = p.pageH && (l.y > p.pageH * (1 - LONE_NUMBER_BAND) || l.y < p.pageH * LONE_NUMBER_BAND);
      if (!l.edge && !nearEdge) continue;
      const lone = bareToken(l.text);
      const loneNumber = !/\s/.test(lone) && pageNumberKind(lone) !== null;
      if (loneNumber && (label ? lone === label : nearEdge || l.edgeRank === 1)) l.furniture = true;
    }
  }
}

// ---------------------------------------------------------------------------
// Elements: images, drawings, tables
// ---------------------------------------------------------------------------

const inside = (box, l, pad = 2) => {
  const cx = (l.x0 + l.x1) / 2;
  const cy = (l.top + l.bottom) / 2;
  return cx >= box[0] - pad && cx <= box[2] + pad && cy >= box[1] - pad && cy <= box[3] + pad;
};

// A run of >= 3 lines with >= 2 cells each whose cell starts line up.
function detectTables(page) {
  const tables = [];
  const ls = page.lines;
  let i = 0;
  while (i < ls.length) {
    if (ls[i].cells.length < 2 || ls[i].furniture || ls[i].inElement) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < ls.length && ls[j + 1].cells.length >= 2 && ls[j + 1].column === ls[i].column && !ls[j + 1].inElement) j++;
    const group = ls.slice(i, j + 1);
    if (group.length >= 3) {
      // column starts: cluster cell x0 values
      const starts = [];
      for (const l of group) {
        for (const c of l.cells) {
          if (!starts.some((s) => Math.abs(s - c.x0) <= 4)) starts.push(c.x0);
        }
      }
      starts.sort((a, b) => a - b);
      const aligned = group.filter((l) => l.cells.filter((c) => starts.some((s) => Math.abs(s - c.x0) <= 4)).length >= 2).length;
      if (starts.length >= 2 && starts.length <= 12 && aligned >= Math.ceil(group.length * 0.7)) {
        const rows = group.map((l) => {
          const row = new Array(starts.length).fill("");
          for (const c of l.cells) {
            let k = starts.length - 1;
            while (k > 0 && starts[k] > c.x0 + 4) k--;
            row[k] = row[k] ? `${row[k]} ${c.text}` : c.text;
          }
          return row;
        });
        const box = [Math.min(...group.map((l) => l.x0)), Math.min(...group.map((l) => l.bottom)), Math.max(...group.map((l) => l.x1)), Math.max(...group.map((l) => l.top))];
        for (const l of group) l.inElement = true;
        const textSource = textSourceOf(rows.flat().join(" "), { decoded: group.some((l) => l.decoded), ocr: group.some((l) => l.ocr) });
        tables.push({ kind: "table", position: page.position, box, rows, status: "inferred", how: "aligned text cells", textSource });
      }
    }
    i = j + 1;
  }
  return tables;
}

// Rows/columns from the text runs inside a drawn grid. Cells are runs
// separated by clearly more than a word space; columns are the recurring cell
// starts; a row that leaves the first column empty continues the cells of the
// row above (a wrapped cell). null if it doesn't look like a grid.
function gridFromRuns(runs) {
  if (runs.length < 4) return null;
  const rows = [];
  for (const r of [...runs].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const row = rows.find((w) => Math.abs(w.y - r.y) <= Math.max(1.5, r.size * 0.3));
    if (row) row.runs.push(r);
    else rows.push({ y: r.y, runs: [r] });
  }
  for (const w of rows) {
    w.runs.sort((a, b) => a.x - b.x);
    w.cells = [];
    for (const r of w.runs) {
      const last = w.cells[w.cells.length - 1];
      if (last && r.x - last.x1 <= r.size * 1.2) {
        last.text += (r.x - last.x1 > r.size * 0.15 ? " " : "") + r.str;
        last.x1 = r.x + r.w;
      } else {
        w.cells.push({ x0: r.x, x1: r.x + r.w, text: r.str });
      }
    }
  }
  const multi = rows.filter((w) => w.cells.length >= 2);
  if (multi.length < 3 || multi.length < rows.length * 0.5) return null;
  const starts = [];
  for (const w of multi) for (const c of w.cells) if (!starts.some((x) => Math.abs(x - c.x0) <= 4)) starts.push(c.x0);
  starts.sort((a, b) => a - b);
  if (starts.length < 2 || starts.length > 15) return null;
  const col = (x) => {
    let k = starts.length - 1;
    while (k > 0 && starts[k] > x + 4) k--;
    return k;
  };
  const out = [];
  for (const w of rows) {
    const cells = new Array(starts.length).fill("");
    for (const c of w.cells) {
      const k = col(c.x0);
      cells[k] = cells[k] ? `${cells[k]} ${c.text.trim()}` : c.text.trim();
    }
    if (out.length && cells[0] === "") {
      // wrapped cell(s): continue the row above
      out[out.length - 1] = out[out.length - 1].map((v, k) => (cells[k] ? `${v} ${cells[k]}`.trim() : v));
    } else {
      out.push(cells);
    }
  }
  return out.map((r) => r.map((v) => normalizeText(v.replace(/\s+/g, " ").trim())));
}

// A drawn frame around ordinary running text (e.g. a highlighted
// "Conclusion" box): body-size lines that fill the frame. Its text stays in
// the paragraph flow — it is not a figure.
function isFramedText(lines, box, bodySize) {
  if (!lines.length) return false;
  const width = box[2] - box[0];
  const letters = lines.map((l) => l.text).join("").replace(/[^\p{L}]/gu, "").length;
  const bodyish = lines.filter((l) => l.size >= bodySize * 0.85).length >= lines.length * 0.7;
  const filling = lines.filter((l) => l.x1 - l.x0 >= width * 0.55).length >= Math.ceil(lines.length * 0.5);
  return bodyish && filling && letters >= 30;
}

// images/drawings: [{kind: "image"|"drawing", box}] from the PDF reader.
// Drawings are classified by what's inside: a framed text box (text stays in
// the flow, no element), a ruled table (rows from the text inside), or a
// figure (text inside belongs to it).
// Share of the page a box covers (0..1), clipped to the page.
function pageCoverage(box, pageW, pageH) {
  const w = Math.max(0, Math.min(box[2], pageW) - Math.max(box[0], 0));
  const h = Math.max(0, Math.min(box[3], pageH) - Math.max(box[1], 0));
  return pageW > 0 && pageH > 0 ? (w * h) / (pageW * pageH) : 0;
}
const PAGE_SIZED = 0.85;

// The page's elements (figures, tables, text boxes) from its images and
// drawings, as described above pageCoverage; text inside a figure or table
// belongs to it and leaves the flow.
function attachElements(page, graphics) {
  const elements = [];
  for (const g of graphics) {
    const textLines = [...page.lines, ...page.footnotes].filter((l) => !l.furniture && !l.inElement && inside(g.box, l));
    // A page-sized drawing is a page frame or background, never a figure: the
    // text on it stays in the flow. A page-sized image behind text is a scan
    // with a text layer: the image is kept as an element, the text stays too.
    if (pageCoverage(g.box, page.pageW, page.pageH) >= PAGE_SIZED) {
      if (g.kind === "drawing") continue;
      if (textLines.length) {
        elements.push({ kind: "image", position: page.position, box: g.box, status: "original", how: "page-sized image behind the text layer" });
        continue;
      }
    }
    if (g.kind === "drawing" && isFramedText(textLines, g.box, page.bodySize)) continue;
    const el = { kind: g.kind, position: page.position, box: g.box };
    if (g.kind === "image") {
      el.status = "original";
      el.how = "embedded image object";
    } else {
      const runs = (page.runs || []).filter((r) => inside(g.box, { x0: r.x, x1: r.x + r.w, top: r.y + r.size, bottom: r.y - r.size * 0.25 }));
      const rows = gridFromRuns(runs);
      if (rows) {
        el.kind = "table";
        el.rows = rows;
        el.status = "inferred";
        el.how = "drawn grid with aligned text";
        el.textSource = textSourceOf(rows.flat().join(" "), { decoded: runs.some((r) => r.decoded), ocr: runs.some((r) => OCR_FONT.test(r.font || "")) });
      } else {
        el.kind = "figure";
        el.status = "inferred";
        el.how = "area of drawn lines";
      }
    }
    for (const l of textLines) l.inElement = true;
    if (textLines.length && el.kind !== "table") {
      el.textInside = textLines.map((l) => normalizeText(l.text));
      el.textSource = textSourceOf(el.textInside.join(" "), { decoded: textLines.some((l) => l.decoded), ocr: textLines.some((l) => l.ocr) });
    }
    elements.push(el);
  }
  return elements;
}

// A caption is only attached if one sits right above/below — never required.
function attachCaptions(page, elements) {
  const free = page.lines.filter((l) => !l.inElement && !l.furniture);
  for (const el of elements) {
    const cand = free
      .filter((l) => CAPTION.test(l.text))
      .map((l) => ({ l, d: Math.min(Math.abs(l.top - el.box[1]), Math.abs(el.box[3] - l.bottom)) }))
      .filter((c) => c.d < 30 && c.l.x1 > el.box[0] - 10 && c.l.x0 < el.box[2] + 10)
      .sort((a, b) => a.d - b.d)[0];
    if (cand) el.caption = cand.l.text;
  }
}

// ---------------------------------------------------------------------------
// Blocks from PDF pages
// ---------------------------------------------------------------------------

const NUMBERED_HEADING = /^((\d+(\.\d+){0,4}\.?)|([IVXLC]+\.)|([A-Z]\.))\s+\S/;

// A heading's level: from its numbering ("2.3" → 2; a Roman numeral → 1, a
// single letter → 2), else from its size (well above the body size → 1).
function headingLevel(line, bodySize) {
  const m = line.text.match(/^(\d+(?:\.\d+)*)\.?\s/);
  if (m) return m[1].split(".").length;
  // "II. REFERENCE MODELS" (Roman numeral, caps title) is a chapter;
  // "C. Reference Models from Industry" (one letter, mixed case) a section —
  // a single I/V/X/L/C/D/M is only taken as Roman when the title is in caps.
  const r = line.text.match(/^([IVXLCDM]+)\.\s+(.*)$/);
  if (r && (r[1].length > 1 || r[2] === r[2].toUpperCase())) return 1;
  if (/^[A-Z]\.\s/.test(line.text)) return 2;
  return line.size > bodySize * 1.3 ? 1 : 2;
}

// Is this line a heading? (The rules follow in the code: length, ending,
// caption, numbering, size and style against the body text.)
function isHeading(line, prev, page) {
  const t = line.text;
  if (t.length > 120 || TERMINAL.test(t) && !/^\d/.test(t)) return false;
  if (CAPTION.test(t)) return false;
  const edge = page.edges[line.column] || page.edges[1];
  const short = !edge || line.x1 < edge.right - (edge.right - edge.left) * 0.25 || t.length < 60;
  const gapAbove = !prev || prev.position !== line.position || prev.column !== line.column || prev.bottom - line.top > line.size * 0.6;
  const bigger = line.size > page.bodySize * 1.12;
  const bold = line.bold && short;
  const numbered = NUMBERED_HEADING.test(t) && short && /[A-Za-z]/.test(t);
  if (!((bigger || bold || numbered) && gapAbove && /[A-Za-z]/.test(t))) return false;
  return { strong: bigger || bold };
}

// Builds headings/paragraphs/footnotes from laid-out pages (in order).
function blocksFromPages(pages) {
  const blocks = [];
  let cur = null;
  let prev = null;
  const clean = (lines) => normalizeText(lines.join(" ").replace(/(\p{Ll})- (\p{Ll})/gu, "$1-$2").replace(/\s+/g, " ").trim());
  const flush = () => {
    if (cur) {
      cur.text = clean(cur.lines);
      // a paragraph over a page break: the text of each page as its own part,
      // so a quote from one page is cited with that page alone
      if (cur.breaks) {
        const cuts = [{ at: 0, position: cur.position }, ...cur.breaks];
        cur.parts = cuts.map((c, k) => ({ text: clean(cur.lines.slice(c.at, k + 1 < cuts.length ? cuts[k + 1].at : undefined)), position: c.position }));
        delete cur.breaks;
      }
      delete cur.lines;
      if (cur.text) blocks.push(cur);
    }
    cur = null;
  };
  for (const page of pages) {
    for (const line of page.lines) {
      if (line.furniture || line.inElement) continue;
      const headingCue = isHeading(line, prev, page);
      if (headingCue) {
        flush();
        const last = blocks[blocks.length - 1];
        // a heading wrapped over two lines
        if (last && last.kind === "heading" && prev && prev.position === line.position && prev.bottom - line.top < line.size * 0.6 && !prev.inElement) {
          last.text = normalizeText(`${last.text} ${line.text}`);
          if (line.decoded) last._decoded = true;
          if (line.ocr) last._ocr = true;
        } else {
          blocks.push({ kind: "heading", level: headingLevel(line, page.bodySize), text: normalizeText(line.text), position: page.position, status: "inferred", _strong: headingCue.strong, _decoded: line.decoded, _ocr: line.ocr });
        }
        prev = line;
        continue;
      }
      const edge = page.edges[line.column] || page.edges[1] || { left: line.x0, right: line.x1 };
      const sameFlow = prev && cur && prev.position === line.position && prev.column === line.column;
      const gap = sameFlow ? prev.bottom - line.top : Infinity;
      const indent = line.x0 > edge.left + line.size * 0.8 && line.x0 < edge.left + line.size * 4;
      const prevEndedShort = prev && prev.x1 < (page.edges[prev.column] || edge).right - line.size * 2 && TERMINAL.test(prev.text);
      const newPara = !cur || !sameFlow || gap > line.size * 0.9 || Math.abs(line.size - prev.size) > 0.6 || indent || prevEndedShort;
      if (newPara) {
        // continuation across a column or page break: previous paragraph
        // ended mid-sentence and this line starts lower-case
        if (cur && !sameFlow && !TERMINAL.test(cur.lines[cur.lines.length - 1]) && /^\p{Ll}/u.test(line.text) && Math.abs(line.size - prev.size) <= 0.6) {
          if (line.position !== (cur.endPosition ?? cur.position)) (cur.breaks ||= []).push({ at: cur.lines.length, position: line.position });
          cur.lines.push(line.text);
          if (line.decoded) cur._decoded = true;
          if (line.ocr) cur._ocr = true;
          cur.status = "inferred";
          if (line.position !== cur.position) cur.endPosition = line.position;
          cur.joined = cur.endPosition !== undefined ? "across pages" : "across columns";
          prev = line;
          continue;
        }
        flush();
        cur = { kind: "paragraph", lines: [line.text], position: page.position, column: page.twoColumns ? line.column : undefined, status: "original", _decoded: line.decoded, _ocr: line.ocr };
      } else {
        cur.lines.push(line.text);
        if (line.decoded) cur._decoded = true;
        if (line.ocr) cur._ocr = true;
      }
      prev = line;
    }
    // footnotes of this page as their own blocks (paragraph flow continues)
    for (const f of page.footnotes) {
      if (f.furniture || f.inElement) continue;
      blocks.push({ kind: "footnote", text: normalizeText(f.text), position: page.position, status: "original", _pending: true, _decoded: f.decoded, _ocr: f.ocr });
    }
  }
  flush();
  // footnotes were pushed while a paragraph could still be open: move each
  // behind the paragraph that was open at that point (keeps document order
  // without splitting a paragraph that continues on the next page)
  return reorderFootnotes(blocks);
}

// Moves each footnote behind the paragraph that was open where it was found
// (see the call above).
function reorderFootnotes(blocks) {
  const out = [];
  const pending = [];
  for (const b of blocks) {
    if (b.kind === "footnote") pending.push(b);
    else {
      out.push(b);
      if (pending.length && (b.kind !== "paragraph" || !b.joined)) out.push(...pending.splice(0));
    }
  }
  out.push(...pending);
  for (const b of out) delete b._pending;
  return out;
}

// ---------------------------------------------------------------------------
// Heading numbering: decide from the sequence, not from the single label.
//
// "C." can be the third section (A, B, C) or Roman 100; "1)" can be a list
// item. Each numbered heading is read as all schemes it could belong to
// (Arabic, Roman, letter; with its separator; dotted like 1.2 or A.1), and the
// reading that continues an open sequence (previous value + 1) or starts one
// (value 1) wins. Levels follow the nesting of the open sequences (I. → A. →
// 1)), dotted numbers by their depth. A label that neither continues nor
// starts a sequence, on a line with no other heading cue (size, bold), is not
// a heading but ordinary text.
// ---------------------------------------------------------------------------

const ROMAN = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
// The value of a Roman numeral (any case), or null if it isn't one.
function romanValue(s) {
  const u = s.toUpperCase();
  if (!/^[IVXLCDM]+$/.test(u)) return null;
  let v = 0;
  for (let i = 0; i < u.length; i++) {
    const a = ROMAN[u[i]];
    const b = ROMAN[u[i + 1]] || 0;
    v += a < b ? -a : a;
  }
  return v;
}

// All readings of a heading's leading label. [] if it has none.
function numberingReadings(text) {
  const m = text.match(/^((?:\d+|[A-Za-z]+)(?:\.(?:\d+|[A-Za-z]))*)([.)]?)\s+\S/);
  if (!m) return [];
  const label = m[1];
  const sep = m[2] || "";
  const parts = label.split(".");
  if (parts.length > 1) {
    const values = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : p.length === 1 ? p.toUpperCase().charCodeAt(0) - 64 : NaN));
    if (values.some((v) => !Number.isFinite(v))) return [];
    const scheme = `dotted:${parts.map((p) => (/^\d+$/.test(p) ? "n" : "a")).join(".")}`;
    return [{ scheme, value: values[values.length - 1], depth: parts.length }];
  }
  const out = [];
  // a bare word like "A Wide Title" isn't a label: letters and Roman numerals
  // need their "." or ")"; Arabic numbers may stand alone ("1 Introduction")
  if (!sep && !/^\d+$/.test(label)) return [];
  if (/^\d+$/.test(label)) out.push({ scheme: `num${sep}`, value: Number(label) });
  if (/^[A-Za-z]$/.test(label)) {
    const upper = label === label.toUpperCase();
    out.push({ scheme: `${upper ? "LETTER" : "letter"}${sep}`, value: label.toUpperCase().charCodeAt(0) - 64 });
  }
  const rv = romanValue(label);
  if (rv !== null && (label === label.toUpperCase() || label === label.toLowerCase())) {
    out.push({ scheme: `${label === label.toUpperCase() ? "ROMAN" : "roman"}${sep}`, value: rv });
  }
  return out;
}

// Levels of numbered headings from their numbering sequences (1, 2 … / A, B
// … / I, II …): a heading continuing an open sequence keeps its level, a new
// scheme opens one level deeper.
function assignHeadingLevels(blocks) {
  const stack = []; // open sequences: {scheme, last}
  for (const b of blocks) {
    if (b.kind !== "heading") continue;
    const strong = b._strong;
    delete b._strong;
    const readings = numberingReadings(b.text);
    if (!readings.length) continue; // unnumbered: keep the size-based level
    if (readings[0].scheme.startsWith("dotted:")) {
      b.level = readings[0].depth;
      b.numbering = readings[0].scheme.slice(7);
      continue;
    }
    let best = null;
    for (const r of readings) {
      const i = stack.findIndex((s) => s.scheme === r.scheme);
      let score = 0;
      if (i >= 0 && r.value === stack[i].last + 1) score = 3;
      else if (r.value === 1) score = 2;
      else if (i >= 0) score = 1;
      if (!best || score > best.score) best = { r, i, score };
    }
    // the first numbered heading can't be judged by a sequence yet (a book
    // chapter may start at "II."); later ones must fit one
    if (best.score <= 1 && !strong && stack.length > 0) {
      // label out of sequence and nothing else says "heading": ordinary text
      b.kind = "paragraph";
      b.status = "original";
      delete b.level;
      continue;
    }
    const { r, i } = best;
    if (i >= 0 && best.score !== 2) {
      stack.length = i + 1;
      stack[i].last = r.value;
      b.level = i + 1;
    } else if (i >= 0 && best.score === 2) {
      // restart of an open sequence (e.g. A. again after the next chapter)
      stack.length = i + 1;
      stack[i].last = r.value;
      b.level = i + 1;
    } else {
      stack.push({ scheme: r.scheme, last: r.value });
      b.level = stack.length;
    }
    b.numbering = r.scheme.replace(/[.)]$/, "");
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Text quality: is the text layer the document's real text?
// ---------------------------------------------------------------------------
//
// A PDF can render perfectly, be "fully indexed" by Zotero and still have an
// unusable text layer. Two kinds are known:
// - undecodable: fonts without a Unicode mapping (typically Type 3 bitmap
//   fonts from old TeX workflows, dvips → Distiller) give control characters
//   instead of letters;
// - substituted: a wrong font encoding gives printable but wrong letters
//   ("0RGHO $FFHVV" for "Model Access").
// Both are defects of the file, not of the analysis — every extractor reads
// the same character codes. They are detected and reported here. One kind of
// substitution is repaired, because it is unambiguous: glyph ids passed
// through as characters (decodeShiftedFonts, below). Everything else is never
// guessed. Undecodable text is judged per page (columns, tables) and per
// block (status 'unidentified'); substitution only for the whole text, since
// a single page of code, formulas or references can look implausible too.
// The undecodable share is taken among letters, digits and undecodable
// characters only: punctuation is left out, because garbled tables of
// contents keep their dot leaders ("' ' ' '") and would dilute the share.

const UNDECODABLE_CHAR = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\ufffd]/u; // control codes (not tab/line breaks), U+FFFD
const UNDECODABLE_SHARE = 0.3; // of the letters, digits and undecodable characters of a page or block
const QUALITY_MIN_CHARS = 20; // pages with less text are not judged
const OCR_FONT = /glyphless/i; // Tesseract's invisible font (OCRmyPDF and others)

const CORE_CHAR = /[\p{L}\p{N}]/u;

// Share of undecodable characters among the letters, digits and undecodable
// characters of a text.
function undecodableShare(text) {
  let core = 0;
  let bad = 0;
  for (const ch of String(text || "")) {
    if (UNDECODABLE_CHAR.test(ch)) {
      bad++;
      core++;
    } else if (CORE_CHAR.test(ch)) core++;
  }
  return core ? bad / core : 0;
}

// Where a text's characters come from (see the header): mostly undecodable →
// 'image-only'; else OCR before repaired before original. The same order
// ranks the page classes.
function textSourceOf(text, { decoded = false, ocr = false } = {}) {
  if (undecodableShare(text) >= UNDECODABLE_SHARE) return "image-only";
  if (ocr) return "ocr";
  if (decoded) return "repaired";
  return "original";
}

// Per raw page (pdf.js runs): how many non-space characters, how many of them
// undecodable (and how many of those from Type 3 fonts), how many in an OCR
// font, how many decoded from glyph ids and how many of those could not be
// decoded (U+FFFD from decodeGlyphIds).
function pageTextQuality(runs) {
  let chars = 0;
  let core = 0;
  let undecodable = 0;
  let type3 = 0;
  let ocr = 0;
  let decoded = 0;
  let unrepaired = 0;
  for (const r of runs || []) {
    if (typeof r.str !== "string") continue;
    const ocrFont = OCR_FONT.test(r.font || "");
    for (const ch of r.str) {
      if (UNDECODABLE_CHAR.test(ch)) {
        chars++;
        core++;
        undecodable++;
        if (r.type3) type3++;
        if (ocrFont) ocr++;
        if (r.decoded) {
          decoded++;
          if (ch === "\ufffd") unrepaired++;
        }
        continue;
      }
      if (/\s/u.test(ch)) continue;
      chars++;
      if (ocrFont) ocr++;
      if (r.decoded) decoded++;
      if (CORE_CHAR.test(ch)) core++;
    }
  }
  return {
    chars,
    core,
    undecodable,
    type3,
    ocr,
    decoded,
    unrepaired,
    unusable: chars >= QUALITY_MIN_CHARS && undecodable >= core * UNDECODABLE_SHARE,
    fromOcr: chars >= QUALITY_MIN_CHARS && ocr >= chars * 0.5,
  };
}

// Function words of the languages in the library (2+ letters: one-letter
// words match too easily by chance). Running text has well above 15% of them;
// text with substituted characters almost none.
const STOPWORDS = new Set(
  (
    "the of and to in is that for it as with be on are by this an which or from at not can we these its has have was were " +
    "der die das und ist den von zu mit des nicht ein eine auf für sich im dem auch als es werden wird sind oder bei " +
    "le la les et des est une du en que dans pour qui sur par " +
    "el los las de del por con una se al lo " +
    "il di che per della sono un non " +
    "het een van op voor"
  ).split(" ")
);
const PLAUSIBLE_MIN_WORDS = 300;
const PLAUSIBLE_STOPWORD_SHARE = 0.03;
const PLAUSIBLE_MIN_CHARS = 2000;
const PLAUSIBLE_LETTER_SHARE = 0.5;

// Whole-text plausibility: share of letters among non-space characters, and
// share of function words among Latin-script words.
function textPlausibility(text) {
  let chars = 0;
  let letters = 0;
  for (const ch of String(text || "")) {
    if (/\s/u.test(ch)) continue;
    chars++;
    if (/\p{L}/u.test(ch)) letters++;
  }
  const words = String(text || "").toLowerCase().match(/[a-zß-öø-ÿ]{2,}/g) || [];
  const stop = words.filter((w) => STOPWORDS.has(w)).length;
  const letterShare = chars ? letters / chars : 1;
  const stopwordShare = words.length ? stop / words.length : 1;
  return {
    chars,
    letterShare,
    words: words.length,
    stopwordShare,
    fewLetters: chars >= PLAUSIBLE_MIN_CHARS && letterShare < PLAUSIBLE_LETTER_SHARE,
    substituted: words.length >= PLAUSIBLE_MIN_WORDS && stopwordShare < PLAUSIBLE_STOPWORD_SHARE,
  };
}

// Verdict on a whole text from textPlausibility: 'plausible', 'implausible'
// (with why) or 'not judged' (too little text for either test).
function plausibilityVerdict(pl) {
  const shares = { letterShare: pl.letterShare, stopwordShare: pl.stopwordShare, words: pl.words };
  if (pl.fewLetters) return { verdict: "implausible", why: "few letters", ...shares };
  if (pl.substituted) return { verdict: "implausible", why: "no function words", ...shares };
  if (pl.words < PLAUSIBLE_MIN_WORDS && pl.chars < PLAUSIBLE_MIN_CHARS) return { verdict: "not judged", why: "too little text", ...shares };
  return { verdict: "plausible", ...shares };
}

// Zotero's index of an attachment, judged by the same whole-text test:
// 'missing' when there is no index text at all. Pure — the caller fetches it.
function indexAssessment(content) {
  if (!String(content || "").trim()) return { verdict: "missing" };
  return plausibilityVerdict(textPlausibility(content));
}

// A share as a percentage with one decimal.
const pct = (x) => `${Math.round(x * 1000) / 10}%`;

// 0-based positions → "5–39, 41, 43–48" (pages of the file, counted from 1).
function positionRanges(positions, max = 12) {
  const sorted = [...new Set(positions)].sort((a, b) => a - b);
  const ranges = [];
  for (const p of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && p === last[1] + 1) last[1] = p;
    else ranges.push([p, p]);
  }
  const text = ranges.slice(0, max).map(([a, b]) => (a === b ? `${a + 1}` : `${a + 1}–${b + 1}`)).join(", ");
  return ranges.length > max ? `${text} and ${ranges.length - max} more ranges` : text;
}

// Notes from textPlausibility. `where` names the text in the message; `index`:
// the text is Zotero's index (which drops control characters, so undecodable
// fonts show up there as text with few letters).
function plausibilityNotes(pl, { where = "Zotero's index", index = true } = {}) {
  const out = [];
  if (pl.fewLetters) {
    out.push(
      index
        ? `⚠️ ${where} holds little readable text: only ${pct(pl.letterShare)} of its non-space characters are letters. ` +
            `'Fully indexed' counts processed pages, not readable text — the PDF probably has no usable text layer ` +
            `(fonts without Unicode mapping). Check a page image (get_document_element) before relying on a search result.`
        : `⚠️ ${where} holds little readable text: only ${pct(pl.letterShare)} of its non-space characters are letters — ` +
            `the PDF's fonts probably map glyphs to symbols instead of letters. Compare with a page image (get_document_element) before quoting.`
    );
  } else if (pl.substituted) {
    out.push(
      `⚠️ ${where} doesn't read as natural language: only ${pct(pl.stopwordShare)} of its words are common function words ` +
        `(the, and, der, und …; running text has well above 15%). The PDF's font encoding probably maps glyphs to the wrong ` +
        `characters (e.g. "0RGHO $FFHVV" for "Model Access"): a search for a phrase can fail although the phrase is in the document. ` +
        `Compare with a page image (get_document_element) before quoting.`
    );
  }
  return out;
}

// Quality report of an analysed PDF: which pages are unusable, which come
// from OCR, and the notes for the user.
function pdfTextQuality(quality, blocks) {
  const unusable = quality.map((q, i) => (q.unusable ? i : -1)).filter((i) => i >= 0);
  const ocrPages = quality.map((q, i) => (q.fromOcr ? i : -1)).filter((i) => i >= 0);
  const bad = unusable.reduce((n, i) => n + quality[i].undecodable, 0);
  const all = unusable.reduce((n, i) => n + quality[i].core, 0);
  const type3 = unusable.reduce((n, i) => n + quality[i].type3, 0);
  const fromType3 = bad > 0 && type3 >= bad * 0.5;
  const usableText = blocks.filter((b) => b.textSource !== "image-only").map((b) => b.text).join("\n");
  const pl = textPlausibility(usableText);
  const notes = [];
  if (unusable.length) {
    notes.push(
      `⚠️ No usable text layer on ${unusable.length} of ${quality.length} pages of the file (${positionRanges(unusable)}): ` +
        `${pct(bad / all)} of their letters and digits are control codes — the PDF's ${fromType3 ? "Type 3 fonts carry" : "fonts carry"} ` +
        `no Unicode mapping. This is a defect of the PDF itself, not of the analysis (every extractor reads the same codes). ` +
        `Blocks whose text is mostly control codes have textSource 'image-only'; read those pages with get_document_element (page image). ` +
        `Fix: repair the fonts' ToUnicode mapping or OCR the file.`
    );
  }
  const unusableSet = new Set(unusable);
  const strays = blocks.filter((b) => b.textSource === "image-only" && !unusableSet.has(b.position));
  if (strays.length) {
    notes.push(
      `ℹ️ ${strays.length} ${unusable.length ? "further " : ""}block${strays.length === 1 ? "" : "s"} (${new Set(strays.map((b) => b.position)).size === 1 ? "page" : "pages"} ${positionRanges(strays.map((b) => b.position))} of the file) ` +
        `consist${strays.length === 1 ? "s" : ""} mostly of undecodable characters (control codes or U+FFFD, e.g. a symbol font without Unicode mapping) ` +
        `and ${strays.length === 1 ? "has" : "have"} textSource 'image-only' — check against the page image (get_document_element).`
    );
  }
  notes.push(...plausibilityNotes(pl, { where: unusable.length ? "The rest of the text layer" : "The text layer", index: false }));
  if (ocrPages.length) {
    notes.push(
      `ℹ️ The text of ${ocrPages.length} of ${quality.length} pages comes from OCR (invisible GlyphLessFont layer; pages ${positionRanges(ocrPages)}): ` +
        `it can contain recognition errors — check quotes against the page image (get_document_element).`
    );
  }
  return {
    unusablePages: unusable,
    undecodableShare: all ? bad / all : 0,
    type3: fromType3,
    ocrPages,
    letterShare: pl.letterShare,
    stopwordShare: pl.stopwordShare,
    substituted: pl.substituted,
    verdict: plausibilityVerdict(pl),
    notes,
  };
}

// Whole PDF: pages = [{position, pageW, pageH, runs, graphics}] from the reader.
// ---------------------------------------------------------------------------
// Repair: glyph ids passed through as characters
// ---------------------------------------------------------------------------
//
// A composite font with Identity-H encoding and no ToUnicode CMap gives
// extractors nothing but glyph ids; pdf.js then passes each id through as the
// character with that number. Fonts converted from TrueType (Times New Roman,
// Arial … — seen in an IET/IEEE paper written with WPS and Acrobat Distiller
// 15) keep TrueType's standard glyph order for printable ASCII: glyph 3 is the
// space, 4 "!", … 36 "A", … 68 "a", … 97 "~" — character = glyph id + 29. The
// text then reads "'LJLWDO 7ZLQ" for "Digital Twin", digits and punctuation
// arrive as control codes ("\u0015" for "2").
// Above glyph 97 fonts differ (in that paper glyph 177 is the en dash, the
// standard order says "œ"), so those glyphs become U+FFFD and count as
// undecodable — never guessed. pdf.js turns glyph 3 into a space, so a glyph
// 32 ("=") cannot be told from a space and stays one.
// Decoded per font, only when the evidence is clear: the font's raw letters
// have almost no vowels while the decoded ones have the vowel share of
// running text, and the decoded text of all such fonts together reads as
// language (function words) while the raw text did not. Fonts are matched by
// name, so one font is either decoded everywhere or nowhere. The PDF itself
// is not changed; the lasting fix is a ToUnicode CMap (font repair).

const GLYPH_SHIFT = 29;
const GLYPH_ASCII_MIN = 3; // space
const GLYPH_ASCII_MAX = 97; // "~"
const GLYPH_STANDARD_MAX = 258; // TrueType's standard order has 258 glyphs
const SHIFT_MIN_LETTERS = 8; // a font with fewer letters can't be judged
const SHIFT_VOWEL_GAIN = 0.15; // decoded vowel share must exceed the raw one by this
const SHIFT_VOWEL_RANGE = [0.25, 0.6]; // vowel share of running text (en/de/fr …)
const SHIFT_RAW_VOWEL_MAX = 0.2; // shifted text keeps vowels only where "^bflr" were (running text: 0.35–0.45)
const SHIFT_MIN_WORDS = 30;
const SHIFT_STOPWORD_SHARE = 0.1; // decoded text of all candidate fonts together

// Text whose characters are glyph ids decoded back (+GLYPH_SHIFT within
// GLYPH_ASCII_MIN…MAX); whitespace stays, everything else becomes U+FFFD.
function decodeGlyphIds(str) {
  let out = "";
  for (const ch of str) {
    const c = ch.codePointAt(0);
    if (/\s/u.test(ch)) out += ch;
    else if (c >= GLYPH_ASCII_MIN && c <= GLYPH_ASCII_MAX) out += String.fromCharCode(c + GLYPH_SHIFT);
    else out += "�";
  }
  return out;
}

// {letters, share}: how many Latin letters, and the share of vowels among them.
function vowelShare(text) {
  const letters = String(text).match(/[A-Za-z]/g) || [];
  const vowels = letters.filter((ch) => /[aeiouAEIOU]/.test(ch)).length;
  return { letters: letters.length, share: letters.length ? vowels / letters.length : 0 };
}

// Decodes the runs of fonts that pass the checks above, in place (r.str, and
// r.decoded = true). Returns { fonts: [names], before, after } (function-word
// shares of those fonts' text) or null when nothing was decoded.
function decodeShiftedFonts(rawPages) {
  const byFont = new Map();
  for (const p of rawPages) {
    for (const r of p.runs || []) {
      if (typeof r.str !== "string" || !r.str.trim() || r.type3) continue;
      const key = r.font || "";
      if (!byFont.has(key)) byFont.set(key, []);
      byFont.get(key).push(r.str);
    }
  }
  const candidates = [];
  for (const [font, strs] of byFont) {
    const raw = strs.join(" ");
    const chars = [...raw].filter((ch) => !/\s/u.test(ch));
    // only glyph ids of the standard range — not a CJK or symbol font
    if (!chars.length || chars.filter((ch) => ch.codePointAt(0) < GLYPH_STANDARD_MAX).length < chars.length * 0.98) continue;
    const decoded = decodeGlyphIds(raw);
    const before = vowelShare(raw);
    const after = vowelShare(decoded);
    if (after.letters < SHIFT_MIN_LETTERS) continue;
    if (after.share < SHIFT_VOWEL_RANGE[0] || after.share > SHIFT_VOWEL_RANGE[1]) continue;
    if (after.share - before.share < SHIFT_VOWEL_GAIN || before.share > SHIFT_RAW_VOWEL_MAX) continue;
    // a font with enough text must read as language on its own, so a normal
    // font can't ride along with the decoded ones
    const own = textPlausibility(decoded);
    if (own.words >= SHIFT_MIN_WORDS && own.stopwordShare < SHIFT_STOPWORD_SHARE) continue;
    candidates.push({ font, raw, decoded });
  }
  if (!candidates.length) return null;
  const before = textPlausibility(candidates.map((c) => c.raw).join("\n"));
  const after = textPlausibility(candidates.map((c) => c.decoded).join("\n"));
  if (after.words < SHIFT_MIN_WORDS || after.stopwordShare < SHIFT_STOPWORD_SHARE || before.stopwordShare >= PLAUSIBLE_STOPWORD_SHARE) return null;
  const fonts = new Set(candidates.map((c) => c.font));
  for (const p of rawPages) {
    for (const r of p.runs || []) {
      if (typeof r.str !== "string" || r.type3 || !fonts.has(r.font || "")) continue;
      r.str = decodeGlyphIds(r.str);
      r.decoded = true;
    }
  }
  return { fonts: [...fonts], before: before.stopwordShare, after: after.stopwordShare };
}

// The note for fonts whose text was decoded from glyph ids.
function decodedFontsNote(dec) {
  const names = dec.fonts.map((f) => f.replace(/^[A-Z]{6}\+/, ""));
  return (
    `ℹ️ ${names.length === 1 ? "One font" : `${names.length} fonts`} (${names.join(", ")}) carry no Unicode mapping: the PDF gives only glyph ids. ` +
    `They follow TrueType's standard glyph order and were decoded for printable ASCII (glyph id + 29) — common function words ` +
    `${pct(dec.before)} before, ${pct(dec.after)} after. Other glyphs of these fonts (dashes, quotation marks, accented letters, ligatures) ` +
    `can't be decoded this way and appear as U+FFFD; an "=" can't be told from a space. Blocks with decoded text have textSource 'repaired' — ` +
    `check a quote against the page image (get_document_element). The PDF itself is unchanged; the lasting fix is a ToUnicode mapping for these fonts.`
  );
}

// ---------------------------------------------------------------------------
// Page classes: what the text layer of each page is
// ---------------------------------------------------------------------------
//
// plausible   original text layer without a finding (plausible, not proven
//             correct: that needs the page image)
// ocr         most characters in an OCR font
// repaired    characters decoded from glyph ids; 'unrepaired' counts the
//             glyphs that stayed U+FFFD (an "=" read as a space is not
//             countable — a known residual risk)
// image-only  the text layer is unusable (mostly control codes), or the page
//             has almost no text but an image that fills it: read it from
//             the image
// null        not judged: almost no text and no image that fills the page
//             (blank page, separator, figure made of drawn lines)
// "Almost no text" counts the text without running heads/feet and page
// numbers (markFurniture): a scan without OCR that carries only a running head
// in its text layer is still image-only. "Fills the page" means: covers the
// document's type area (where its body text sits on the other pages) — an
// image over half the page could leave the other half for text. Without any
// page of body text (a fully scanned file), the image must be page-sized.
// Ranked image-only > ocr > repaired > plausible; a page that qualifies for
// several gets the worst. Substitution (wrong but printable letters) is never
// judged per page — see documentAssessment.

const PAGE_CLASSES = ["plausible", "repaired", "ocr", "image-only"]; // best → worst
const TYPE_AREA_COVERAGE = 0.9; // share of the type area an image must cover on a page without text (to be calibrated)

// Share of `area` ([x0, y0, x1, y1]) that `box` covers (0..1).
function areaCoverage(box, area) {
  const w = Math.max(0, Math.min(box[2], area[2]) - Math.max(box[0], area[0]));
  const h = Math.max(0, Math.min(box[3], area[3]) - Math.max(box[1], area[1]));
  const size = (area[2] - area[0]) * (area[3] - area[1]);
  return size > 0 ? (w * h) / size : 0;
}

// Non-space characters of a laid-out page without running heads/feet and
// page numbers.
function bodyChars(page) {
  return [...page.lines, ...page.footnotes].filter((l) => !l.furniture).reduce((n, l) => n + l.text.replace(/\s/gu, "").length, 0);
}

// The document's type area: median edges of the body text over the pages
// that have body text. null without such a page.
function typeArea(pages) {
  const boxes = [];
  for (const p of pages) {
    const ls = [...p.lines, ...p.footnotes].filter((l) => !l.furniture);
    if (bodyChars(p) < QUALITY_MIN_CHARS) continue;
    boxes.push([Math.min(...ls.map((l) => l.x0)), Math.min(...ls.map((l) => l.bottom)), Math.max(...ls.map((l) => l.x1)), Math.max(...ls.map((l) => l.top))]);
  }
  if (!boxes.length) return null;
  const median = (xs) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  };
  return [0, 1, 2, 3].map((k) => median(boxes.map((b) => b[k])));
}

// raw: the reader's page; q: pageTextQuality; body: characters without
// running heads/feet (default: all); area: the document's type area (null:
// page-sized images only).
function pageClass(raw, q, { body = q.chars, area = null } = {}) {
  const out = { position: raw.position, class: null, chars: q.chars };
  if (body < QUALITY_MIN_CHARS) {
    const fills = (g) => (area ? areaCoverage(g.box, area) >= TYPE_AREA_COVERAGE : pageCoverage(g.box, raw.pageW, raw.pageH) >= PAGE_SIZED);
    if ((raw.graphics || []).some((g) => g.kind === "image" && fills(g))) {
      out.class = "image-only";
      out.why = "almost no text, image fills the page";
    }
    return out;
  }
  if (q.unusable) {
    out.class = "image-only";
    out.why = "mostly undecodable characters";
  } else if (q.fromOcr) out.class = "ocr";
  else if (q.decoded > 0) out.class = "repaired";
  else out.class = "plausible";
  if (q.decoded > 0) out.unrepaired = q.unrepaired;
  return out;
}

// Derived from the pages only: page ranges per class (counted from 1), the
// pages not judged, characters not repaired, blocks of unreadable text on
// pages that are otherwise readable, and the worst class.
function summarizePages(classes, blocks) {
  const byClass = {};
  const unjudged = [];
  for (const c of classes) {
    if (c.class) (byClass[c.class] ||= []).push(c.position);
    else unjudged.push(c.position);
  }
  const range = (ps) => ({ count: ps.length, ranges: positionRanges(ps, Infinity) });
  const imageOnly = new Set(byClass["image-only"] || []);
  const strays = blocks.filter((b) => b.textSource === "image-only" && !imageOnly.has(b.position)).map((b) => b.position);
  const worst = PAGE_CLASSES.filter((k) => byClass[k]).pop() || null;
  return {
    classes: Object.fromEntries(PAGE_CLASSES.filter((k) => byClass[k]).map((k) => [k, range(byClass[k])])),
    unjudged: range(unjudged),
    unrepairedChars: classes.reduce((n, c) => n + (c.unrepaired || 0), 0),
    unreadableBlocks: { count: strays.length, ranges: positionRanges(strays, Infinity) },
    worst,
  };
}

// The document of a PDF from the reader's pages: fonts decoded where
// needed, pages laid out (columns, reading order, running heads, footnotes,
// elements), blocks with headings and levels, page classes and page labels,
// the document assessment. tagged / pageLabels: from the PDF.
function buildPdfDocument(rawPages, { tagged = false, pageLabels = null } = {}) {
  const decodedFonts = decodeShiftedFonts(rawPages);
  const quality = rawPages.map((p) => pageTextQuality(p.runs));
  const pages = rawPages.map((p, i) => layoutPage(p.runs, p.pageW, p.pageH, { position: p.position, singleColumn: quality[i].unusable }));
  markFurniture(pages);
  const elements = [];
  pages.forEach((page, i) => {
    const raw = rawPages[i];
    const els = attachElements(page, raw.graphics || []);
    // tables are found from aligned text — undecodable text proves nothing
    if (!quality[i].unusable) els.push(...detectTables(page));
    attachCaptions(page, els);
    if (page.textless && (raw.graphics || []).length) {
      els.push({ kind: "page-without-text", position: page.position, box: [0, 0, page.pageW, page.pageH], status: "unidentified", how: "no text layer (scanned?)" });
    }
    elements.push(...els);
  });
  const blocks = assignHeadingLevels(blocksFromPages(pages));
  // Where each block's characters come from. Blocks whose own text is mostly
  // control characters are not the document's text — 'image-only', to be read
  // from the page image. Judged per block, not per page: a page can mix
  // readable paragraphs with an embedded garbled example (seen in a German
  // textbook). Decoded or OCR text is marked as such; the block's status
  // stays about its structure only.
  const unusable = new Set(quality.map((q, i) => (q.unusable ? pages[i].position : -1)).filter((p) => p >= 0));
  for (const b of blocks) {
    b.textSource = textSourceOf(b.text, { decoded: b._decoded, ocr: b._ocr });
    delete b._decoded;
    delete b._ocr;
  }
  const doc = finalize({ source: "file-pdf", readingOrder: "layout", tagged, pages: pages.length, blocks, elements, twoColumnPages: pages.filter((p) => p.twoColumns).map((p) => p.position) });
  doc.textRuns = rawPages.reduce((n, p) => n + (p.runs || []).filter((r) => typeof r.str === "string" && r.str.trim()).length, 0);
  const tq = pdfTextQuality(quality, blocks);
  doc.qualityNotes = decodedFonts ? [decodedFontsNote(decodedFonts), ...tq.notes] : tq.notes;
  delete tq.notes;
  if (decodedFonts) tq.decodedFonts = decodedFonts.fonts;
  const verdict = tq.verdict;
  delete tq.verdict;
  doc.textQuality = tq;
  const area = typeArea(pages);
  doc.pageClasses = rawPages.map((p, i) => pageClass(p, quality[i], { body: bodyChars(pages[i]), area }));
  doc.pageSummary = summarizePages(doc.pageClasses, blocks);
  // judged on the whole text only, so not derivable from the pages; the
  // verdict on Zotero's index (indexAssessment) is added by the caller
  doc.documentAssessment = { text: verdict, index: null };
  doc.diagnostics = layoutDiagnostics(pages, elements, doc, unusable);
  const chosen = choosePageLabels(pageLabels, printedPageLabels(pages), pages.length);
  doc.pageLabels = chosen ? chosen.labels : null;
  doc.pageLabelSource = chosen ? chosen.via : null;
  return doc;
}

// Self-check of the layout analysis: the steps must agree with each other.
// Text the PDF has must end up somewhere; if most of a page's text lines were
// taken into a figure or table, or the whole file yields no paragraph although
// it has text, that contradiction is reported (with the element responsible)
// so the result can be checked against the page image or Zotero's index.
function layoutDiagnostics(pages, elements, doc, unusable = new Set()) {
  const out = [];
  for (const page of pages) {
    const lines = [...page.lines, ...page.footnotes].filter((l) => !l.furniture);
    const taken = lines.filter((l) => l.inElement).length;
    if (lines.length < 5 || unusable.has(page.position)) continue; // undecodable pages: reported by the text quality check
    // Only elements that look like misread running text: a "table" whose
    // cells hold prose, or a figure whose text lines are mostly prose lines.
    // Table-of-contents lines (dot leaders) are no running text.
    const proseish = (all) => {
      const texts = all.filter((s) => !/\.{5,}|(\. ){4,}/.test(s));
      return texts.length >= 3 && texts.length >= all.length * 0.5 && texts.reduce((n, s) => n + s.length, 0) / texts.length > 45;
    };
    const suspect = elements.filter((e) => e.position === page.position && (
      (e.kind === "table" && proseish((e.rows || []).flat().filter(Boolean))) ||
      (e.kind === "figure" && proseish(e.textInside || []))));
    const proseTable = suspect.some((e) => e.kind === "table" && (e.rows || []).length >= 5);
    const nearlyAll = taken >= lines.length * 0.9;
    if (nearlyAll || (suspect.length && (taken >= lines.length * 0.6 || proseTable))) {
      const els = (suspect.length ? suspect : elements.filter((e) => e.position === page.position && e.kind !== "page-without-text")).map((e) => `${e.id} (${e.kind}, ${Math.round(pageCoverage(e.box, page.pageW, page.pageH) * 100)}% of the page)`);
      out.push(`⚠️ Layout check, ${page.position + 1}. page of the file: ${taken} of ${lines.length} text lines were assigned to ${els.join(", ")}, which hold running text — they may be misread text, not a table/figure; check with get_document_element or use source 'index'.`);
    }
  }
  if (doc.blocks.length === 0 && doc.textRuns > 0) {
    out.push(`⚠️ Layout check: the PDF has a text layer (${doc.textRuns} text pieces), but the layout analysis produced no paragraph — contradiction, the analysis is not reliable for this file.`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Printed page numbers
// ---------------------------------------------------------------------------
//
// A page is cited by its printed number ("p. 12", "p. iv", "p. IV") or, where
// none is known (a cover, a PDF without numbers), by its place in the file
// ("pos. 3" = the 3rd page of the file, the same number the zotero:// link
// uses). Kinds of printed numbers: arabic, lower-case roman, upper-case
// roman — case matters, "ii" and "II" are different pages — and arabic with
// a prefix, as appendices are numbered after ISO 7144 (per Hering 2019):
// "A-1", "B-12", "Glossary-1", "Index-3". Each prefix is a numbering of its
// own. Without a hyphen ("A1") a prefix is only taken from the PDF's own page
// labels, never from running heads/feet ("DIN A1" is no page number).

const ROMAN_STEPS = [[1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]];
// A number as an upper-case Roman numeral.
function toRoman(n) {
  let out = "";
  for (const [v, r] of ROMAN_STEPS) while (n >= v) {
    out += r;
    n -= v;
  }
  return out;
}

// "arabic" | "roman" (lower case) | "ROMAN" (upper case) | "pre:<prefix><sep>"
// (e.g. "pre:A-", "pre:Glossary-") | null. Only canonical numerals count
// ("iiii" or "IC" don't), never mixed case. { fromPdf: true } also accepts a
// prefix without separator ("A1"), as found in a PDF's own page labels.
const PREFIXED = /^([A-Z]|[A-Z][a-z]{2,15})([-–])(\d{1,4})$/;
const PREFIXED_BARE = /^([A-Z])()(\d{1,4})$/;
// The kind of a printed page number: arabic, roman, ROMAN or a prefixed form
// ("A-1"), or null.
function pageNumberKind(s, { fromPdf = false } = {}) {
  if (typeof s !== "string") return null;
  if (/^\d{1,7}$/.test(s)) return "arabic";
  if (/^[ivxlcdm]{1,12}$/.test(s) && toRoman(romanValue(s)).toLowerCase() === s) return "roman";
  if (/^[IVXLCDM]{1,12}$/.test(s) && toRoman(romanValue(s)) === s) return "ROMAN";
  const m = s.match(PREFIXED) || (fromPdf && s.match(PREFIXED_BARE));
  if (m) return `pre:${m[1]}${m[2]}`;
  return null;
}
// The numeric value of a printed page number of that kind.
function pageNumberValue(s, kind) {
  if (kind === "arabic") return Number(s);
  if (kind === "roman" || kind === "ROMAN") return romanValue(s);
  return Number(s.slice(kind.length - 4));
}
// A value written as a page number of that kind.
function pageNumberText(v, kind) {
  if (kind === "arabic") return String(v);
  if (kind === "roman") return toRoman(v).toLowerCase();
  if (kind === "ROMAN") return toRoman(v);
  return `${kind.slice(4)}${v}`;
}

// Minimum pages per section. Arabic numbers need 3 (with symbols stripped
// and edge lines found by position, stray numbers are more frequent); roman
// and prefixed numbering (front matter "ii, iii", appendix "B-1, B-2") is
// rarely accidental and keeps 2. Documents of up to SHORT_DOC pages: 2.
const SERIES_MIN_DEFAULT = 2;
const SERIES_MIN = { arabic: 3, roman: 2, ROMAN: 2 };
const SHORT_DOC = 4;
const SERIES_GAP = 5; // pages without a detected number allowed inside one section
const SERIES_FILL = 2; // pages a section may fill beyond its own (blind folios: chapter openings, an article's first page)

// Printed page numbers from the running heads/feet (the first or last word
// of a line at the top/bottom edge). Per kind (arabic, roman, ROMAN) and
// offset (number − position) the pages are grouped into sections of
// neighbouring pages; a section counts if at least SERIES_MIN pages agree.
// Several sections per kind are possible (a removed blank page shifts the
// offset). A section fills at most SERIES_FILL neighbouring pages without a
// number of their own, never a page whose own number of that kind disagrees,
// never a value below 1 (a cover gets no number). One label (or null) per
// page; null if no section was found.
const RUNNING_HEAD_MAX_TOKENS = 12;

// (see the comment above RUNNING_HEAD_MAX_TOKENS)
function printedPageLabels(pages) {
  const byKey = new Map(); // "kind|offset" -> positions
  const own = new Map(); // position -> {kind: Set(values)}: every number of the page's strong heads/feet
  const ownEnds = new Map(); // the same, only first/last tokens and "Page N"
  // running heads/feet: edge lines (markEdgeLines) and lines already marked
  // as furniture
  const edgeLines = (p) => [...p.lines, ...p.footnotes].filter((l) => l.furniture || l.edge);
  // strong running heads/feet: repeated on many pages (furniture) or in the
  // outermost band of the page. Only their numbers are a page's own numbers
  // (a section skips a page whose own numbers of its kind all disagree) and
  // only their tokens make a token constant; a line set apart by a gap alone
  // (a table-of-contents entry at the top of a page, a title block) only
  // votes for a series. Filling backwards (an article's first page, a
  // chapter opening) looks at first/last tokens only: "Softw Syst Model
  // (2006) 5:369–385" on an article's first page doesn't block it. Filling
  // forwards keeps every number as a veto ("Price based on 22 pages" on the
  // unnumbered back page of a standard).
  const strong = (l) => Boolean(l.furniture || l.edgeBand);
  // tokens without surrounding punctuation (":2", "[12]", "12.", "–12–")
  const tokens = (l) => l.text.trim().split(/\s+/).map(bareToken).filter(Boolean);
  // every token of a page's running heads/feet: a token that recurs on the
  // neighbouring page is constant text ("Part 1"), not a page number
  const edgeToks = new Map(pages.map((p) => [p.position, new Set(edgeLines(p).filter(strong).flatMap(tokens))]));
  const constant = (pos, t) => [pos - 1, pos + 1].some((q) => edgeToks.get(q)?.has(t));
  for (const p of pages) {
    for (const l of edgeLines(p)) {
      const toks = tokens(l);
      if (!toks.length) continue;
      // "Page 3 of 12" (also "Page 3") or "3 / 12" anywhere in a running
      // head/foot; never constant text, even where the number equals the
      // total named on the neighbouring page ("12 / 12" after "11 / 12")
      const pg = l.text.match(/\bpage\s+(\d{1,5})(?:\s+of\s+\d{1,5})?\b/i) || l.text.match(/(?:^|\s)(\d{1,5})\s*\/\s*\d{1,5}(?=\s|$)/);
      // a short running head/foot may carry the number between other text
      // ("1.05.06  19  OPC 10000-2: Security Model"): every token is a
      // candidate; only numbers that advance with the page form a series.
      // A token that recurs on a neighbouring page (a year "2018." at the end
      // of a journal foot) is constant text wherever it stands.
      const mid = toks.length <= RUNNING_HEAD_MAX_TOKENS ? toks.slice(1, -1).filter((t) => !constant(p.position, t)) : [];
      const ends = [toks[0], toks[toks.length - 1]].filter((t) => !constant(p.position, t));
      const atEnd = new Set([...ends, ...(pg ? [pg[1]] : [])]);
      for (const t of new Set([...ends, ...mid, ...(pg ? [pg[1]] : [])])) {
        const kind = pageNumberKind(t);
        if (!kind) continue;
        const v = pageNumberValue(t, kind);
        const k = `${kind}|${v - p.position}`;
        if (!byKey.has(k)) byKey.set(k, new Set());
        byKey.get(k).add(p.position);
        if (!strong(l)) continue;
        for (const m of atEnd.has(t) ? [own, ownEnds] : [own]) {
          if (!m.has(p.position)) m.set(p.position, {});
          (m.get(p.position)[kind] ||= new Set()).add(v);
        }
      }
    }
  }
  const candidates = [];
  for (const [k, set] of byKey) {
    const [kind, off] = k.split("|");
    const ps = [...set].sort((x, y) => x - y);
    let run = [ps[0]];
    const flush = () => {
      if (run.length >= (pages.length <= SHORT_DOC ? 2 : SERIES_MIN[kind] ?? SERIES_MIN_DEFAULT)) candidates.push({ kind, offset: Number(off), from: run[0], to: run[run.length - 1], size: run.length });
    };
    for (const p of ps.slice(1)) {
      if (p - run[run.length - 1] <= SERIES_GAP + 1) run.push(p);
      else {
        flush();
        run = [p];
      }
    }
    flush();
  }
  if (!candidates.length) return null;
  // biggest sections first; a section overlapping an accepted one is noise
  candidates.sort((x, y) => y.size - x.size || x.from - y.from);
  const kept = [];
  for (const c of candidates) if (!kept.some((s) => c.from <= s.to && c.to >= s.from)) kept.push(c);
  kept.sort((x, y) => x.from - y.from);
  const n = pages.length;
  const owner = new Array(n).fill(null);
  const fits = (s, pos, own_ = own) => {
    const v = s.offset + pos;
    const o = own_.get(pos) && own_.get(pos)[s.kind];
    return v >= 1 && (!o || o.has(v));
  };
  for (const s of kept) for (let pos = s.from; pos <= s.to; pos++) if (fits(s, pos)) owner[pos] = s;
  // fill: first each section backwards, then forwards
  for (const s of kept) for (let pos = s.from - 1, k = 0; k < SERIES_FILL && pos >= 0 && owner[pos] === null && fits(s, pos, ownEnds); pos--, k++) owner[pos] = s;
  for (const s of kept) for (let pos = s.to + 1, k = 0; k < SERIES_FILL && pos < n && owner[pos] === null && fits(s, pos); pos++, k++) owner[pos] = s;
  return owner.map((s, pos) => (s ? pageNumberText(s.offset + pos, s.kind) : null));
}

// Which labels to use: the PDF's own page labels, unless they are only the
// trivial 1..N while the running heads/feet show other numbers (e.g. a
// journal article printed as 167653–167671). Labels that are no number of a
// recognised kind (empty, letters) become null -> "pos. N". A prefix without
// separator ("A1") is kept only where a neighbouring page continues it
// ("A2"): a lone cover label like Springer's "C1" is no page number. A label
// that also names another page and that the running heads/feet don't confirm
// is dropped too (a cover labelled "1" next to the article's own "1").
// {labels, via: "pdf" | "layout"} or null.
function choosePageLabels(fromPdf, fromLayout, n) {
  const usable = (l) => {
    const kind = pageNumberKind(l, { fromPdf: true });
    return kind && pageNumberValue(l, kind) >= 1 ? l : null;
  };
  let pdf = Array.isArray(fromPdf) && fromPdf.length === n ? fromPdf.map(usable) : null;
  if (pdf) {
    const bare = (l) => l && PREFIXED_BARE.test(l);
    const kindOf = (l) => pageNumberKind(l, { fromPdf: true });
    const continues = (i, j, d) => pdf[j] && kindOf(pdf[j]) === kindOf(pdf[i]) && pageNumberValue(pdf[j], kindOf(pdf[j])) === pageNumberValue(pdf[i], kindOf(pdf[i])) + d;
    pdf = pdf.map((l, i) => (bare(l) && !(continues(i, i - 1, -1) || continues(i, i + 1, 1)) ? null : l));
  }
  // A PDF label that also names another page (e.g. Taylor & Francis label
  // their cover "1" and the article's first page "1" too) is kept only where
  // the running heads/feet confirm it or a neighbouring page continues it
  // ("1" followed by "2"); the cover's "1" followed by another "1" is dropped.
  if (pdf) {
    const src = pdf;
    const count = new Map();
    for (const l of src) if (l) count.set(l, (count.get(l) || 0) + 1);
    const kindOf = (l) => pageNumberKind(l, { fromPdf: true });
    const continued = (i, j, d) => src[j] && kindOf(src[j]) === kindOf(src[i]) && pageNumberValue(src[j], kindOf(src[j])) === pageNumberValue(src[i], kindOf(src[i])) + d;
    pdf = src.map((l, i) => {
      if (!l || count.get(l) < 2) return l;
      if (fromLayout && fromLayout[i] === l) return l;
      return continued(i, i + 1, 1) || continued(i, i - 1, -1) ? l : null;
    });
  }
  const pdfUsable = pdf && pdf.some(Boolean);
  const trivial = pdfUsable && pdf.every((l, i) => l === String(i + 1));
  const layoutDiffers = fromLayout && fromLayout.some((l, i) => l !== null && l !== String(i + 1));
  if (pdfUsable && !(trivial && layoutDiffers)) return { labels: pdf, via: "pdf" };
  if (fromLayout) return { labels: fromLayout, via: "layout" };
  return null;
}

// How a page is cited: "p. <printed number>" or "pos. <N>" (N-th page of
// the file, counted from 1). undefined for no position (web snapshots).
function pageRef(doc, position) {
  if (position === undefined || position === null) return undefined;
  const l = doc && doc.pageLabels && doc.pageLabels[position];
  return l ? `p.\u00a0${l}` : `pos.\u00a0${position + 1}`;
}

// How a passage over several pages is cited (APA/IEEE: "pp." and a range;
// APA prescribes an en dash, which also keeps "pp. A-1–A-3" unambiguous):
// "pp. 12–13", "pp. xv–1"; "pos. 3–4" if either end has no printed number.
// One page: pageRef.
function pageRangeRef(doc, start, end) {
  if (end === undefined || end === null || end === start) return pageRef(doc, start);
  const a = doc && doc.pageLabels && doc.pageLabels[start];
  const b = doc && doc.pageLabels && doc.pageLabels[end];
  return a && b ? `pp.\u00a0${a}–${b}` : `pos.\u00a0${start + 1}–${end + 1}`;
}

// The page(s) where the searched words of a hit actually are: for a
// paragraph over a page break only the part(s) that contain them.
function hitPageRef(doc, block, terms) {
  if (!block.parts) return pageRangeRef(doc, block.position, block.endPosition);
  const wanted = terms.map((t) => matchForms(t)[0].trim());
  const hit = block.parts.filter((p) => matchForms(p.text).some((f) => wanted.some((w) => f.includes(w))));
  if (!hit.length) return pageRangeRef(doc, block.position, block.endPosition); // the words run over the break
  return pageRangeRef(doc, hit[0].position, hit[hit.length - 1].position);
}

// Number of pages a document has (PDF: from the file; index text: from the
// page breaks it carries).
function pageCount(doc) {
  if (doc.pages) return doc.pages;
  const ps = doc.blocks.map((b) => b.position).filter((p) => p !== undefined);
  return ps.length ? Math.max(...ps) + 1 : 0;
}

// The printed numbering of a document in short, e.g.
// "pos. 1, pp. i–xii (pos. 2–13), pp. 1–300 (pos. 14–313)".
function pageNumberingSummary(doc) {
  const n = pageCount(doc);
  const runs = [];
  for (let pos = 0; pos < n; pos++) {
    const l = doc.pageLabels && doc.pageLabels[pos];
    const kind = l ? pageNumberKind(l, { fromPdf: true }) : null;
    const last = runs[runs.length - 1];
    const cont = last && (kind === null ? last.kind === null : last.kind === kind && pageNumberValue(l, kind) === last.endValue + 1);
    if (cont) {
      last.to = pos;
      if (kind) {
        last.endValue++;
        last.end = l;
      }
    } else {
      runs.push({ kind, from: pos, to: pos, start: l, end: l, endValue: kind ? pageNumberValue(l, kind) : null });
    }
  }
  const span = (a, b) => (a === b ? `${a}` : `${a}–${b}`);
  return runs
    .map((r) => (r.kind === null ? `pos.\u00a0${span(r.from + 1, r.to + 1)}` : `${r.start === r.end ? "p." : "pp."}\u00a0${span(r.start, r.end)} (pos.\u00a0${span(r.from + 1, r.to + 1)})`))
    .join(", ");
}

// The pages a 'page' argument names. Accepted: "p. 12", "12", "p. iv",
// "pos. 3", a range ("p. 12–14", "pos. 2-4", "pp. 12–14"), or a
// zotero://open-pdf link to this attachment. Printed numbers are matched
// exactly (case matters); a number printed on several pages names all of
// them. Returns {positions, ambiguous: [label…]} or throws with the
// document's numbering, so the caller can correct the request in one step.
function resolvePages(doc, input, { attachmentKey } = {}) {
  const n = pageCount(doc);
  if (!n) throw new Error("This document has no pages (a web snapshot) — 'page' can't be used.");
  const raw = String(input).trim();
  const link = raw.match(/^zotero:\/\/open-pdf\/(?:groups\/\d+|library)\/items\/([A-Za-z0-9]+)\?(.*)$/);
  if (link) {
    if (attachmentKey && link[1] !== attachmentKey) throw new Error(`The link points to attachment '${link[1]}', not '${attachmentKey}'.`);
    const pg = new URLSearchParams(link[2]).get("page");
    if (!/^\d+$/.test(pg || "")) throw new Error("The link has no page=<number>.");
    return resolvePages(doc, `pos.\u00a0${pg}`);
  }
  const posForm = /^pos\.?\s*/i.test(raw);
  const body = raw.replace(/^(?:pos|pp|p)\.?\s*/i, "");
  if (!body) throw new Error(`'${raw}' is not a page: use "p. 12", "p. iv", "p. A-3", "pos. 3" or a range like "p. 12–14".`);
  const summary = () => `Pages of this document: ${pageNumberingSummary(doc)}.`;
  const ambiguous = [];
  const find = (tok) => {
    if (posForm) {
      if (!/^\d+$/.test(tok) || Number(tok) < 1 || Number(tok) > n) throw new Error(`There is no pos.\u00a0${tok}: the file has ${n} pages (pos. 1–${n}).`);
      return [Number(tok) - 1];
    }
    const hits = [];
    (doc.pageLabels || []).forEach((l, i) => l === tok && hits.push(i));
    if (!hits.length) throw new Error(`No page is printed as "${tok}". ${summary()}`);
    if (hits.length > 1) ambiguous.push(tok);
    return hits;
  };
  // A single page ("A-3" contains a hyphen, so try the whole first), else a
  // range split at one of its dashes ("12–14", "A-1–A-5", "A-1-A-5").
  const exists = (tok) => (posForm ? /^\d+$/.test(tok) && Number(tok) >= 1 && Number(tok) <= n : (doc.pageLabels || []).includes(tok));
  let a = body;
  let b;
  if (!exists(body)) {
    const cuts = [...body.matchAll(/\s*[-–—]\s*/g)].map((m) => [body.slice(0, m.index), body.slice(m.index + m[0].length)]);
    const ok = cuts.find(([x, y]) => x && y && exists(x) && exists(y));
    if (ok) [a, b] = ok;
    else if (cuts.length === 1 && cuts[0][0] && cuts[0][1] && !PREFIXED.test(body)) [a, b] = cuts[0]; // let find() say which end is missing
  }
  const starts = find(a);
  const ends = b === undefined ? null : find(b);
  const positions = new Set();
  for (const s of starts) {
    if (!ends) {
      positions.add(s);
      continue;
    }
    const e = ends.find((x) => x >= s);
    if (e === undefined) continue;
    for (let p = s; p <= e; p++) positions.add(p);
  }
  if (!positions.size) throw new Error(`"${raw}" names no pages: its end comes before its start. ${summary()}`);
  return { positions: [...positions].sort((x, y) => x - y), ambiguous: [...new Set(ambiguous)] };
}

// The document restricted to some pages.
function restrictToPositions(doc, positions, via) {
  const keep = new Set(positions);
  const touches = (b) => keep.has(b.position) || (b.endPosition !== undefined && positions.some((p) => p > b.position && p <= b.endPosition));
  return {
    ...doc,
    blocks: doc.blocks.filter(touches),
    elements: doc.elements.filter((e) => keep.has(e.position)),
    part: { pages: positions.map((p) => pageRef(doc, p)), via, status: "original" },
  };
}

// ---------------------------------------------------------------------------
// Part of a document (a book chapter): by page labels, else by title
// ---------------------------------------------------------------------------

// "365-381", "365–381", "365" -> ["365", "381"]
function parsePageRange(pages) {
  if (typeof pages !== "string" || !pages.trim()) return null;
  const m = pages.trim().match(/^([0-9A-Za-z]+)\s*(?:[-–—]\s*([0-9A-Za-z]+))?$/);
  if (!m) return null;
  return [m[1], m[2] || m[1]];
}

// A title for loose comparison: normalized, lower case, letters and digits only.
const looseTitle = (s) => normalizeText(String(s || "")).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Locates a chapter in a (book) document. { range: [firstPosition,
// lastPosition], via, notes } or null.
function locateChapter(doc, { title, pages }) {
  const range = parsePageRange(pages);
  if (range && doc.pageLabels) {
    const first = doc.pageLabels.indexOf(range[0]);
    const last = doc.pageLabels.lastIndexOf(range[1]);
    if (first >= 0 && last >= first) {
      const want = looseTitle(title);
      const titled = !want || doc.blocks.some((b) => b.position >= first && b.position <= Math.min(first + 1, last) && looseTitle(b.text).includes(want.slice(0, 40)));
      return { range: [first, last], via: `page labels ${range[0]}–${range[1]}`, titleFound: titled };
    }
  }
  const want = looseTitle(title);
  if (want) {
    const i = doc.blocks.findIndex((b) => b.kind === "heading" && (looseTitle(b.text).includes(want) || (want.includes(looseTitle(b.text)) && looseTitle(b.text).length >= 12)));
    if (i >= 0) {
      const level = doc.blocks[i].level || 1;
      let end = doc.blocks.length - 1;
      for (let k = i + 1; k < doc.blocks.length; k++) {
        if (doc.blocks[k].kind === "heading" && (doc.blocks[k].level || 1) <= level) {
          end = k - 1;
          break;
        }
      }
      return { range: [doc.blocks[i].position, doc.blocks[end].position], via: "chapter title as heading", titleFound: true, blockRange: [i, end] };
    }
  }
  return null;
}

// The part of a document between two positions (inclusive) — or, when found
// by its heading, exactly its blocks.
function restrictDocument(doc, loc) {
  const [p0, p1] = loc.range;
  const blocks = loc.blockRange ? doc.blocks.slice(loc.blockRange[0], loc.blockRange[1] + 1) : doc.blocks.filter((b) => b.position >= p0 && b.position <= p1);
  const elements = doc.elements.filter((e) => e.position === undefined || (e.position >= p0 && e.position <= p1));
  return { ...doc, blocks, elements, part: { pages: [pageRef(doc, p0), pageRef(doc, p1)], via: loc.via, status: "inferred" } };
}

// ---------------------------------------------------------------------------
// Blocks from HTML (parse5 tree) — structure is explicit, so "original"
// ---------------------------------------------------------------------------

const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "svg", "nav", "button", "form", "iframe"]);
const BLOCK_TAGS = new Set(["p", "li", "blockquote", "pre", "dd", "dt", "figcaption", "caption", "address"]);

// The text of an HTML node (skipped tags give nothing, <br> a space).
function textOf(node) {
  if (node.nodeName === "#text") return node.value;
  if (SKIP_TAGS.has(node.nodeName)) return "";
  if (node.nodeName === "br") return " ";
  return (node.childNodes || []).map(textOf).join("");
}
// An attribute of an HTML node.
const attr = (node, name) => ((node.attrs || []).find((a) => a.name === name) || {}).value;

// The document of an HTML snapshot: blocks (headings, paragraphs, list
// items …) and elements (tables, figures) from the parsed tree.
function buildHtmlDocument(tree) {
  const blocks = [];
  const elements = [];
  const walk = (node) => {
    const tag = node.nodeName;
    if (SKIP_TAGS.has(tag)) return;
    if (/^h[1-6]$/.test(tag)) {
      const text = normalizeText(textOf(node).replace(/\s+/g, " ").trim());
      if (text) blocks.push({ kind: "heading", level: Number(tag[1]), text, status: "original", textSource: "original" });
      return;
    }
    if (tag === "table") {
      const rows = [];
      const collect = (n) => {
        if (n.nodeName === "tr") {
          rows.push((n.childNodes || []).filter((c) => c.nodeName === "td" || c.nodeName === "th").map((c) => normalizeText(textOf(c).replace(/\s+/g, " ").trim())));
          return;
        }
        for (const c of n.childNodes || []) collect(c);
      };
      collect(node);
      const capNode = (node.childNodes || []).find((c) => c.nodeName === "caption");
      const el = { kind: "table", rows, status: "original", how: "HTML <table>", textSource: "original" };
      if (capNode) el.caption = normalizeText(textOf(capNode).replace(/\s+/g, " ").trim());
      if (rows.length) elements.push(el);
      blocks.push({ kind: "element-ref", element: elements.length - 1 });
      return;
    }
    if (tag === "img") {
      elements.push({ kind: "image", src: attr(node, "src") || null, alt: attr(node, "alt") || null, status: "original", how: "HTML <img>" });
      blocks.push({ kind: "element-ref", element: elements.length - 1 });
      return;
    }
    if (BLOCK_TAGS.has(tag)) {
      const text = normalizeText(textOf(node).replace(/\s+/g, " ").trim());
      if (text) blocks.push({ kind: "paragraph", text, status: "original", textSource: "original" });
      return;
    }
    for (const c of node.childNodes || []) walk(c);
  };
  // prefer <main>/<article> if present (skips site navigation)
  const find = (n, names) => {
    if (names.includes(n.nodeName)) return n;
    for (const c of n.childNodes || []) {
      const f = find(c, names);
      if (f) return f;
    }
    return null;
  };
  walk(find(tree, ["main", "article"]) || find(tree, ["body"]) || tree);
  return finalize({ source: "file-html", readingOrder: "html", blocks: blocks.filter((b) => b.kind !== "element-ref"), elements });
}

// ---------------------------------------------------------------------------
// Blocks from Zotero's plain-text index (fallback without the file)
// ---------------------------------------------------------------------------

function buildIndexDocument(content) {
  const pageTexts = content.includes("\f") ? content.split("\f") : [content];
  const blocks = [];
  pageTexts.forEach((pt, i) => {
    let cur = null;
    for (const raw of pt.split(/\n/)) {
      const line = raw.trim();
      if (!line) {
        if (cur) blocks.push(cur);
        cur = null;
        continue;
      }
      if (cur && !TERMINAL.test(cur.text) && /^\p{Ll}/u.test(line)) {
        cur.text = `${cur.text} ${line}`;
        cur.status = "inferred";
        cur.joined = "across lines";
      } else {
        if (cur) blocks.push(cur);
        cur = { kind: "paragraph", text: line, status: "original", textSource: "zotero-index" };
        if (pageTexts.length > 1) cur.position = i;
      }
    }
    if (cur) blocks.push(cur);
  });
  for (const b of blocks) b.text = normalizeText(b.text.replace(/(\p{Ll})- (\p{Ll})/gu, "$1-$2"));
  return finalize({ source: "zotero-index", readingOrder: "index", blocks, elements: [] });
}

// Gives blocks and elements their ids (b1 …, e1 …).
function finalize(doc) {
  doc.blocks.forEach((b, i) => (b.id = `b${i + 1}`));
  doc.elements.forEach((e, i) => (e.id = `e${i + 1}`));
  return doc;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

function blockJson(b) {
  const out = { id: b.id, kind: b.kind, text: b.text, status: b.status };
  if (b.textSource) out.textSource = b.textSource;
  if (b.level) out.level = b.level;
  if (b.position !== undefined) out.position = b.position;
  if (b.endPosition !== undefined) out.endPosition = b.endPosition;
  if (b.parts) out.parts = b.parts.map((p) => ({ text: p.text, position: p.position }));
  if (b.column) out.column = b.column;
  if (b.joined) out.joined = b.joined;
  return out;
}

// The section a block belongs to: from the nearest heading before it to the
// next heading of the same or a higher level.
function sectionRange(blocks, idx) {
  let start = -1;
  for (let i = idx; i >= 0; i--) {
    if (blocks[i].kind === "heading") {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  const level = blocks[start].level || 1;
  let end = blocks.length - 1;
  for (let i = start + 1; i < blocks.length; i++) {
    if (blocks[i].kind === "heading" && (blocks[i].level || 1) <= level) {
      end = i - 1;
      break;
    }
  }
  return [start, end];
}

// Exact, case-insensitive search of a document (see item_fulltext's
// description): hits with their context paragraphs or their section,
// totalHits and hitPages over all hits.
function search(doc, terms, { context = 1, scope = "paragraph", maxHits = 10 } = {}) {
  if (!Number.isInteger(context) || context < 1) throw new Error("'context' must be a whole number >= 1 (at least one paragraph before and after).");
  const wanted = terms.map((t) => matchForms(t)[0].trim()).filter(Boolean);
  if (!wanted.length) throw new Error("'query' must contain at least one non-empty term.");
  const textual = doc.blocks;
  const matches = [];
  textual.forEach((b, i) => {
    const forms = matchForms(b.text);
    const hit = terms.filter((t, k) => forms.some((f) => f.includes(wanted[k])));
    if (hit.length) matches.push({ i, terms: hit });
  });
  const notes = [];
  const result = { totalHits: matches.length, hitPages: [...new Set(matches.filter((m) => textual[m.i].position !== undefined).map((m) => hitPageRef(doc, textual[m.i], m.terms)))] };
  const shown = matches.slice(0, maxHits);
  if (matches.length > shown.length) notes.push(`⚠️ ${matches.length} paragraphs match; the first ${shown.length} are shown — raise 'max_hits' or narrow the query.`);

  if (scope === "section") {
    const sections = [];
    const seen = new Set();
    for (const m of shown) {
      const range = sectionRange(textual, m.i);
      if (!range) {
        sections.push({ heading: null, terms: m.terms, blocks: windowJson(textual, m.i, context), note: "no heading before this hit — paragraph context instead" });
        continue;
      }
      const key = range.join("-");
      if (seen.has(key)) {
        sections.find((s) => s._key === key).terms = [...new Set([...sections.find((s) => s._key === key).terms, ...m.terms])];
        continue;
      }
      seen.add(key);
      const blocks = textual.slice(range[0], range[1] + 1);
      sections.push({
        _key: key,
        heading: blockJson(textual[range[0]]),
        terms: m.terms,
        status: textual[range[0]].status === "original" ? "original" : "inferred",
        blocks: blocks.slice(1).map(blockJson),
      });
    }
    for (const s of sections) delete s._key;
    result.sections = sections;
  } else {
    result.hits = shown.map((m) => ({ terms: m.terms, ...windowJsonSplit(textual, m.i, context) }));
  }
  if (notes.length) result.notes = notes;
  return result;
}

// A hit with `context` blocks before and after, as JSON blocks.
function windowJson(blocks, i, context) {
  return blocks.slice(Math.max(0, i - context), i + context + 1).map(blockJson);
}
// The same, split into before / match / after.
function windowJsonSplit(blocks, i, context) {
  return {
    before: blocks.slice(Math.max(0, i - context), i).map(blockJson),
    match: blockJson(blocks[i]),
    after: blocks.slice(i + 1, i + 1 + context).map(blockJson),
  };
}

// Map of the document to decide where to read: headings with the start of
// their first paragraph, and all elements.
function outline(doc) {
  const items = [];
  doc.blocks.forEach((b, i) => {
    if (b.kind !== "heading") return;
    const next = doc.blocks.slice(i + 1).find((x) => x.kind === "paragraph");
    const item = { id: b.id, level: b.level, text: b.text, status: b.status };
    if (b.textSource) item.textSource = b.textSource;
    if (b.position !== undefined) item.position = b.position;
    if (next) item.firstSentence = (next.text.match(/^.{20,}?[.!?](\s|$)/) || [next.text.slice(0, 160)])[0].trim().slice(0, 200);
    items.push(item);
  });
  return {
    headings: items,
    elements: doc.elements.map(elementSummary),
    paragraphs: doc.blocks.filter((b) => b.kind === "paragraph").length,
  };
}

// An element as the outline lists it: id, kind, status, text source,
// position, caption, and a table's size (rows x columns).
function elementSummary(e) {
  const out = { id: e.id, kind: e.kind, status: e.status };
  if (e.textSource) out.textSource = e.textSource;
  if (e.position !== undefined) out.position = e.position;
  if (e.caption) out.caption = e.caption;
  if (e.rows) out.size = `${e.rows.length}x${Math.max(...e.rows.map((r) => r.length))}`;
  return out;
}

export {
  normalizeText,
  matchForms,
  layoutPage,
  markFurniture,
  detectTables,
  attachElements,
  gridFromRuns,
  isFramedText,
  blocksFromPages,
  buildPdfDocument,
  buildHtmlDocument,
  buildIndexDocument,
  search,
  outline,
  numberingReadings,
  assignHeadingLevels,
  printedPageLabels,
  choosePageLabels,
  pageNumberKind,
  pageNumberValue,
  markEdgeLines,
  bareToken,
  lineSegments,
  pageTextQuality,
  decodeGlyphIds,
  decodeShiftedFonts,
  textPlausibility,
  plausibilityVerdict,
  indexAssessment,
  textSourceOf,
  pageClass,
  summarizePages,
  plausibilityNotes,
  positionRanges,
  toRoman,
  pageRef,
  pageRangeRef,
  pageCount,
  pageNumberingSummary,
  resolvePages,
  restrictToPositions,
  parsePageRange,
  locateChapter,
  restrictDocument,
  sectionRange,
  blockJson,
  elementSummary,
};
