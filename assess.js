// Assessment of one PDF attachment: from the analysed document to the
// 'text:' tags and the note. Pure — no I/O; the job system (jobs.js) reads
// the file, runs the analysis and writes the result (zotero-write.js).
//
// The note text depends only on the analysis result and the attachment key —
// no date, no time — so the same file and the same analysis always give the
// same note (zotero-write.js relies on that to compare an edited note with
// its original).

import { positionRanges } from "./document.js";

const CLASS_TEXT = {
  plausible: "original text layer without a finding (plausible, not proven correct)",
  ocr: "text from an OCR layer, may contain recognition errors",
  repaired: "characters decoded from glyph ids (fonts without Unicode mapping)",
  "image-only": "no usable text layer — read these pages from the page image",
};
// A share as a percentage with one decimal.
const pct = (x) => `${Math.round(x * 1000) / 10}%`;

// The part of an analysed document the assessment needs (what a worker sends
// back): pages, pageClasses, pageSummary, documentAssessment, decoded fonts.
function assessmentInput(doc) {
  return {
    pages: doc.pages,
    pageClasses: doc.pageClasses,
    pageSummary: doc.pageSummary,
    documentAssessment: doc.documentAssessment,
    decodedFonts: (doc.textQuality && doc.textQuality.decodedFonts) || [],
  };
}

// The assessment of one attachment: {values, finding, content: {title,
// lines}}. values: the 'text:' values — one per page class present, plus
// 'garbled' when the whole-text test fails; a PDF without any page that
// could be judged is 'image-only' (nothing readable in its text layer).
// finding: anything but plausible pages, or a document finding, or Zotero's
// index implausible → a note is written.
function assessment(input, { attachmentKey }) {
  const { pages, pageClasses, pageSummary: ps, documentAssessment: da, decodedFonts } = input;
  const text = (da && da.text) || { verdict: "not judged" };
  const index = da && da.index;
  const values = Object.keys(ps.classes);
  if (!values.length) values.push("image-only");
  if (text.verdict === "implausible") values.push("garbled");
  const finding = values.some((v) => v !== "plausible") || ps.unreadableBlocks.count > 0 || Boolean(index && index.verdict === "implausible");

  const lines = [`Attachment ${attachmentKey} (PDF, ${pages} page${pages === 1 ? "" : "s"}), checked by zotero-mcp.`];
  if (!Object.keys(ps.classes).length) lines.push("No page could be judged: the text layer is empty or almost empty.");
  for (const cls of ["plausible", "repaired", "ocr", "image-only"]) {
    if (!ps.classes[cls]) continue;
    if (cls === "image-only") {
      // the two reasons separately: unusable text vs. almost no text but a page-filling image
      const byWhy = {};
      for (const c of pageClasses.filter((x) => x.class === "image-only")) (byWhy[c.why] ||= []).push(c.position);
      for (const [why, ps2] of Object.entries(byWhy)) lines.push(`Page${ps2.length === 1 ? "" : "s"} ${positionRanges(ps2, Infinity)}: image-only (${why}) — read from the page image.`);
    } else {
      const n = ps.classes[cls].count;
      lines.push(`Page${n === 1 ? "" : "s"} ${ps.classes[cls].ranges}: ${cls} — ${CLASS_TEXT[cls]}.`);
    }
  }
  if (ps.unjudged.count) lines.push(`Page${ps.unjudged.count === 1 ? "" : "s"} ${ps.unjudged.ranges}: not judged (almost no text, no page-filling image).`);
  if (ps.classes.repaired) {
    if (decodedFonts.length) lines.push(`Decoded fonts: ${decodedFonts.map((f) => f.replace(/^[A-Z]{6}\+/, "")).join(", ")}.`);
    const per = pageClasses.filter((c) => c.unrepaired).map((c) => `page ${c.position + 1}: ${c.unrepaired}`);
    lines.push(
      ps.unrepairedChars
        ? `${ps.unrepairedChars} character${ps.unrepairedChars === 1 ? "" : "s"} could not be repaired and appear as U+FFFD (${per.join(", ")}). An "=" may appear as a space.`
        : `All decoded characters could be repaired. An "=" may appear as a space.`
    );
  }
  if (ps.unreadableBlocks.count) {
    lines.push(`${ps.unreadableBlocks.count} block${ps.unreadableBlocks.count === 1 ? "" : "s"} of undecodable characters on otherwise readable page${ps.unreadableBlocks.ranges.includes(",") || ps.unreadableBlocks.ranges.includes("–") ? "s" : ""} ${ps.unreadableBlocks.ranges} (e.g. a symbol font) — read from the page image.`);
  }
  if (text.verdict === "plausible") lines.push(`Whole-text check: plausible (${pct(text.stopwordShare)} common function words).`);
  else if (text.verdict === "implausible") {
    lines.push(
      text.why === "few letters"
        ? `Whole-text check: implausible — only ${pct(text.letterShare)} of the characters are letters; the fonts probably map glyphs to symbols.`
        : `Whole-text check: implausible — only ${pct(text.stopwordShare)} common function words; the font encoding probably gives wrong letters (e.g. "0RGHO $FFHVV" for "Model Access").`
    );
  } else lines.push("Whole-text check: not judged (too little text).");
  if (index) {
    if (index.verdict === "missing") lines.push("Zotero's index: missing (no indexed text).");
    else if (index.verdict === "implausible") lines.push(`Zotero's index: implausible (${index.why}).`);
    else if (index.verdict === "plausible") lines.push("Zotero's index: plausible.");
    else lines.push("Zotero's index: not judged (too little text).");
  }
  const todo = [];
  if (values.includes("image-only") || values.includes("garbled") || ps.unreadableBlocks.count) todo.push("read the affected pages from the page image (get_document_element); a lasting fix is OCR or a repaired font mapping");
  if (values.includes("repaired")) todo.push("check quotes against the page image; a lasting fix is a ToUnicode mapping for the decoded fonts");
  if (values.includes("ocr")) todo.push("check quotes against the page image");
  if (index && index.verdict === "implausible" && !todo.length) todo.push("search with source 'file' rather than Zotero's index");
  if (todo.length) lines.push(`What to do: ${[...new Set(todo)].join("; ")}.`);
  return { values, finding, content: { title: `Text layer check: ${values.join(", ")}`, lines } };
}

export { assessment, assessmentInput };
