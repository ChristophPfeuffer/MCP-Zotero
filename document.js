// Document model for item_fulltext: turns a source (PDF layout, HTML snapshot,
// or Zotero's plain-text index) into ordered blocks (headings, paragraphs,
// footnotes) and elements (images, drawings, tables), and answers queries on
// it with whole paragraphs plus context, whole sections, or an outline.
//
// Pure logic only — no I/O, no pdf.js. The PDF and HTML readers in
// pdf-engine.js produce the inputs; this file is what the tests exercise.
//
// Status of every delivered block/element:
//   original      content AND its structure/boundaries come 1:1 from the source
//                 (text as written, HTML headings/tables, embedded raster images)
//   inferred      content from the source, structure derived from the layout
//                 (paragraph joined across a column/page break, headings found by
//                 font, table grid from aligned text, drawing area from lines)
//                 — check against the evidence image
//   unidentified  something non-textual with no interpretation (e.g. a page
//                 without a text layer)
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
function layoutPage(runs, pageW, pageH, { position = 0 } = {}) {
  const rs = runs.filter((r) => typeof r.str === "string" && r.str.trim() !== "");
  if (rs.length === 0) return { position, pageW, pageH, lines: [], footnotes: [], edges: {}, twoColumns: false, gutter: null, bodySize: null, textless: true };

  const sizeChars = new Map();
  for (const r of rs) sizeChars.set(r.size, (sizeChars.get(r.size) || 0) + r.str.length);
  const bodySize = [...sizeChars.entries()].sort((a, b) => b[1] - a[1])[0][0];

  // gutter: middle of the widest band in the middle third crossed by the fewest runs
  const scan = [];
  for (let x = pageW * 0.35; x <= pageW * 0.65; x += 1) {
    scan.push({ x, crossing: rs.filter((r) => r.x < x - 1 && r.x + r.w > x + 1).length });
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
  const leftN = rs.filter((r) => r.x + r.w <= gutter).length;
  const rightN = rs.filter((r) => r.x >= gutter).length;
  const twoColumns = best <= rs.length * 0.05 && leftN > rs.length * 0.2 && rightN > rs.length * 0.2;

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

// Lines that repeat at the top/bottom of most pages (running heads, page
// numbers) — "furniture", not content.
function markFurniture(pages) {
  const key = (l) => l.text.replace(/\d+/g, "#").toLowerCase();
  const counts = new Map();
  for (const p of pages) {
    const seen = new Set();
    for (const l of [...p.lines, ...p.footnotes]) {
      if (l.y > p.pageH * 0.92 || l.y < p.pageH * 0.08) seen.add(key(l));
    }
    for (const k of seen) counts.set(k, (counts.get(k) || 0) + 1);
  }
  const min = Math.max(2, Math.ceil(pages.length * 0.5));
  for (const p of pages) {
    for (const l of [...p.lines, ...p.footnotes]) {
      const edge = l.y > p.pageH * 0.92 || l.y < p.pageH * 0.08;
      if (edge && ((pages.length >= 3 && counts.get(key(l)) >= min) || /^\d{1,4}$/.test(l.text))) l.furniture = true;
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
        tables.push({ kind: "table", position: page.position, box, rows, status: "inferred", how: "aligned text cells" });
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
function attachElements(page, graphics) {
  const elements = [];
  for (const g of graphics) {
    const textLines = [...page.lines, ...page.footnotes].filter((l) => !l.furniture && !l.inElement && inside(g.box, l));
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
      } else {
        el.kind = "figure";
        el.status = "inferred";
        el.how = "area of drawn lines";
      }
    }
    for (const l of textLines) l.inElement = true;
    if (textLines.length && el.kind !== "table") el.textInside = textLines.map((l) => normalizeText(l.text));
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
  const flush = () => {
    if (cur) {
      cur.text = normalizeText(cur.lines.join(" ").replace(/(\p{Ll})- (\p{Ll})/gu, "$1-$2").replace(/\s+/g, " ").trim());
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
        } else {
          blocks.push({ kind: "heading", level: headingLevel(line, page.bodySize), text: normalizeText(line.text), position: page.position, status: "inferred", _strong: headingCue.strong });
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
          cur.lines.push(line.text);
          cur.status = "inferred";
          cur.joined = cur.position === line.position ? "across columns" : "across pages";
          prev = line;
          continue;
        }
        flush();
        cur = { kind: "paragraph", lines: [line.text], position: page.position, column: page.twoColumns ? line.column : undefined, status: "original" };
      } else {
        cur.lines.push(line.text);
      }
      prev = line;
    }
    // footnotes of this page as their own blocks (paragraph flow continues)
    for (const f of page.footnotes) {
      if (f.furniture || f.inElement) continue;
      blocks.push({ kind: "footnote", text: normalizeText(f.text), position: page.position, status: "original", _pending: true });
    }
  }
  flush();
  // footnotes were pushed while a paragraph could still be open: move each
  // behind the paragraph that was open at that point (keeps document order
  // without splitting a paragraph that continues on the next page)
  return reorderFootnotes(blocks);
}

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

// Whole PDF: pages = [{position, pageW, pageH, runs, graphics}] from the reader.
function buildPdfDocument(rawPages, { tagged = false, pageLabels = null } = {}) {
  const pages = rawPages.map((p) => layoutPage(p.runs, p.pageW, p.pageH, { position: p.position }));
  markFurniture(pages);
  const elements = [];
  pages.forEach((page, i) => {
    const raw = rawPages[i];
    const els = attachElements(page, raw.graphics || []);
    els.push(...detectTables(page));
    attachCaptions(page, els);
    if (page.textless && (raw.graphics || []).length) {
      els.push({ kind: "page-without-text", position: page.position, box: [0, 0, page.pageW, page.pageH], status: "unidentified", how: "no text layer (scanned?)" });
    }
    elements.push(...els);
  });
  const blocks = assignHeadingLevels(blocksFromPages(pages));
  const doc = finalize({ source: "file-pdf", readingOrder: "layout", tagged, pages: pages.length, blocks, elements, twoColumnPages: pages.filter((p) => p.twoColumns).map((p) => p.position) });
  doc.pageLabels = pageLabels || printedPageLabels(pages);
  return doc;
}

// Printed page numbers from the running heads/feet, if the PDF has no page
// labels: the most common (printed number − position) offset across pages.
// null if fewer than 3 pages agree.
function printedPageLabels(pages) {
  const offsets = new Map();
  for (const p of pages) {
    for (const l of [...p.lines, ...p.footnotes]) {
      if (l.furniture && /^\d{1,4}$/.test(l.text)) {
        const off = Number(l.text) - p.position;
        offsets.set(off, (offsets.get(off) || 0) + 1);
      }
    }
  }
  const best = [...offsets.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!best || best[1] < 3) return null;
  return pages.map((p) => String(p.position + best[0]));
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
  return { ...doc, blocks, elements, part: { positions: [p0, p1], via: loc.via, status: "inferred" } };
}

// ---------------------------------------------------------------------------
// Blocks from HTML (parse5 tree) — structure is explicit, so "original"
// ---------------------------------------------------------------------------

const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "svg", "nav", "button", "form", "iframe"]);
const BLOCK_TAGS = new Set(["p", "li", "blockquote", "pre", "dd", "dt", "figcaption", "caption", "address"]);

function textOf(node) {
  if (node.nodeName === "#text") return node.value;
  if (SKIP_TAGS.has(node.nodeName)) return "";
  if (node.nodeName === "br") return " ";
  return (node.childNodes || []).map(textOf).join("");
}
const attr = (node, name) => ((node.attrs || []).find((a) => a.name === name) || {}).value;

function buildHtmlDocument(tree) {
  const blocks = [];
  const elements = [];
  const walk = (node) => {
    const tag = node.nodeName;
    if (SKIP_TAGS.has(tag)) return;
    if (/^h[1-6]$/.test(tag)) {
      const text = normalizeText(textOf(node).replace(/\s+/g, " ").trim());
      if (text) blocks.push({ kind: "heading", level: Number(tag[1]), text, status: "original" });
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
      const el = { kind: "table", rows, status: "original", how: "HTML <table>" };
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
      if (text) blocks.push({ kind: "paragraph", text, status: "original" });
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
      } else {
        if (cur) blocks.push(cur);
        cur = { kind: "paragraph", text: line, status: "original" };
        if (pageTexts.length > 1) cur.position = i;
      }
    }
    if (cur) blocks.push(cur);
  });
  for (const b of blocks) b.text = normalizeText(b.text.replace(/(\p{Ll})- (\p{Ll})/gu, "$1-$2"));
  return finalize({ source: "zotero-index", readingOrder: "index", blocks, elements: [] });
}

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
  if (b.level) out.level = b.level;
  if (b.position !== undefined) out.position = b.position;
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
  const result = { totalHits: matches.length, hitPositions: [...new Set(matches.map((m) => textual[m.i].position).filter((p) => p !== undefined))] };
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

function windowJson(blocks, i, context) {
  return blocks.slice(Math.max(0, i - context), i + context + 1).map(blockJson);
}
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

function elementSummary(e) {
  const out = { id: e.id, kind: e.kind, status: e.status };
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
  parsePageRange,
  locateChapter,
  restrictDocument,
  sectionRange,
  blockJson,
  elementSummary,
};
