// The analysis fingerprint: what the PDF analysis does, as one short hash.
//
// Not a version number kept by hand (that depends on someone remembering to
// raise it): a fixed set of test inputs — one per case the analysis tells
// apart — is analysed, and the hash of the results is the fingerprint. A
// change of the code that leaves every result as it was (a comment, a
// refactoring) keeps it; a change of the result changes it, including one
// that comes from a dependency (pdf.js reads the real PDFs below).
//
// Limits: a change that only affects PDFs unlike any of these inputs goes
// unnoticed, so every case the code distinguishes needs an input here.
// Every fingerprint must be described in docs/analysis-versions.md (a test
// checks it).
//
// Inputs:
// - real PDFs, written below byte by byte and read with pdf.js: two columns
//   with a paragraph across them and a drawing; a Type 3 font without
//   Unicode mapping next to a readable page; a scan (page-sized image) with
//   only a running head in its text layer, next to body text; an invisible
//   OCR text layer (GlyphLessFont); a table of aligned cells;
// - reader output built by hand (pdf.js can't be made to produce these from
//   a hand-written PDF without embedding fonts): glyph ids passed through as
//   characters (decoded), substituted letters (whole-text finding), symbols
//   instead of letters, a stray undecodable block.

import { createHash } from "node:crypto";
import { buildPdfDocument } from "./document.js";

// --- real PDFs ---------------------------------------------------------------

// A PDF from page content streams and resources (fonts, images).
// pages: [{content, fonts: {F1: "<< … >>"}, images: {Im1: {w, h, data}}}]
function writePdf(pages, { width = 600, height = 800 } = {}) {
  const objs = [];
  const add = (o) => objs.push(o) && objs.length;
  const catalog = add(null);
  const pagesObj = add(null);
  const kids = [];
  for (const p of pages) {
    const fonts = Object.entries(p.fonts || {}).map(([name, def]) => `/${name} ${add(def)} 0 R`);
    const images = Object.entries(p.images || {}).map(([name, im]) => {
      const n = add(`<< /Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${im.data.length} >>\nstream\n${im.data}\nendstream`);
      return `/${name} ${n} 0 R`;
    });
    const content = add(`<< /Length ${Buffer.byteLength(p.content, "latin1")} >>\nstream\n${p.content}\nendstream`);
    const res = `<< /Font << ${fonts.join(" ")} >> /XObject << ${images.join(" ")} >> >>`;
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${width} ${height}] /Resources ${res} /Contents ${content} 0 R >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

const HELVETICA = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
const GLYPHLESS = "<< /Type /Font /Subtype /Type1 /BaseFont /GlyphLessFont >>";
// PDF content-stream helpers for the generated test PDFs: one text line;
// n body lines from BODY.
const tj = (font, size, x, y, s, mode = 0) => `BT /${font} ${size} Tf ${mode} Tr ${x} ${y} Td (${s}) Tj ET`;
const BODY = [
  "The digital twin of a production system is kept in step with the physical system,",
  "and the model of the twin is stored in the repository of the model manager.",
  "Each service reads the data of the twin and writes its results back to the model.",
];
const bodyLines = (font, x, y0, n, mode = 0) => Array.from({ length: n }, (_, i) => tj(font, 10, x, y0 - i * 12, BODY[i % 3], mode));

// The generated test PDFs (two columns, table, OCR layer, scan, Type 3 font):
// {name: bytes}.
function realPdfs() {
  const twoColumns = writePdf([
    {
      fonts: { F1: HELVETICA },
      content: [
        tj("F1", 14, 60, 760, "I. INTRODUCTION"),
        ...Array.from({ length: 20 }, (_, i) => tj("F1", 10, 60, 740 - i * 12, `left column line ${i} keeps going on`)),
        tj("F1", 10, 60, 500, "and this sentence continues into the"),
        tj("F1", 10, 320, 740, "right column where it ends here."),
        ...Array.from({ length: 20 }, (_, i) => tj("F1", 10, 320, 728 - i * 12, `right column line ${i} keeps going on`)),
        "1 w 330 300 m 540 300 l 540 420 l 330 420 l h S 350 320 m 520 400 l S",
      ].join("\n"),
    },
  ]);
  const procs = [1, 2, 3, 4, 5, 6].map((i) => `0 0 0 0 500 700 d1 0 0 ${300 + i * 20} 700 re f`);
  const type3 = writePdf([
    {
      fonts: {
        T3:
          "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 500 700] /FontMatrix [0.001 0 0 0.001 0 0] /FirstChar 1 /LastChar 6 /Widths [500 500 500 500 500 500] " +
          "/Encoding << /Type /Encoding /Differences [1 /C8 /D6 /CT /CU /CP /CR] >> /CharProcs << " +
          procs.map((p, i) => `/${["C8", "D6", "CT", "CU", "CP", "CR"][i]} PROC${i}`).join(" ") +
          " >> /Resources << >> >>",
      },
      content: Array.from({ length: 25 }, (_, i) => `BT /T3 10 Tf 60 ${740 - i * 14} Td <${"010203040506".repeat(6)}> Tj ET`).join("\n"),
    },
    { fonts: { F1: HELVETICA }, content: bodyLines("F1", 60, 740, 25).join("\n") },
  ]);
  // Type 3 char procs are separate objects: patch the placeholders in
  const t3 = patchProcs(type3, procs);
  const head = (n) => tj("F1", 8, 60, 770, `${240 + n} - R. Conradi et al. - Software Evolution`);
  const scan = writePdf([
    { fonts: { F1: HELVETICA }, content: [head(0), ...bodyLines("F1", 60, 740, 40)].join("\n") },
    { fonts: { F1: HELVETICA }, content: [head(1), ...bodyLines("F1", 60, 740, 40)].join("\n") },
    { fonts: { F1: HELVETICA }, images: { Im1: { w: 2, h: 2, data: "\x80\x40\x40\x80" } }, content: ["q 600 0 0 800 0 0 cm /Im1 Do Q", head(2)].join("\n") },
    { fonts: { F1: HELVETICA }, content: [head(3), ...bodyLines("F1", 60, 740, 40)].join("\n") },
  ]);
  const ocr = writePdf([
    { fonts: { F1: HELVETICA }, content: bodyLines("F1", 60, 740, 40).join("\n") },
    { fonts: { G1: GLYPHLESS }, images: { Im1: { w: 2, h: 2, data: "\x80\x40\x40\x80" } }, content: ["q 600 0 0 800 0 0 cm /Im1 Do Q", ...bodyLines("G1", 60, 740, 40, 3)].join("\n") },
  ]);
  const cells = [["Concept", "Source", "Year"], ["Object", "physical", "2019"], ["Model", "digital", "2020"], ["Service", "virtual", "2021"], ["Data", "sensor", "2022"]];
  const table = writePdf([
    {
      fonts: { F1: HELVETICA },
      content: [...bodyLines("F1", 60, 740, 10), ...cells.flatMap((row, r) => row.map((c, k) => tj("F1", 9, 60 + k * 150, 560 - r * 14, c)))].join("\n"),
    },
  ]);
  return { twoColumns, type3: t3, scan, ocr, table };
}

// writePdf has no notion of objects referenced from a font: rewrite the Type 3
// PDF with its char procs as objects.
function patchProcs(pdf, procs) {
  let s = pdf.toString("latin1");
  const n = Number(s.match(/\/Size (\d+)/)[1]) - 1;
  const objs = [];
  for (let i = 1; i <= n; i++) objs.push(s.match(new RegExp(`\\n${i} 0 obj\\n([\\s\\S]*?)\\nendobj\\n`))[1]);
  procs.forEach((p, i) => objs.push(`<< /Length ${Buffer.byteLength(p)} >>\nstream\n${p}\nendstream`));
  const fixed = objs.map((o) => o.replace(/PROC(\d)/g, (_, i) => `${n + 1 + Number(i)} 0 R`));
  s = "%PDF-1.4\n";
  const offsets = [];
  fixed.forEach((o, i) => {
    offsets.push(Buffer.byteLength(s, "latin1"));
    s += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(s, "latin1");
  s += `xref\n0 ${fixed.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  s += `trailer\n<< /Size ${fixed.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(s, "latin1");
}

// --- reader output built by hand ------------------------------------------------

// Raw-page helpers for the fixtures that bypass pdf.js: a text run; text as
// shifted glyph ids; text with a substitution cipher; a page.
const run = (str, x, y, w, size = 10, font = "Times", extra = {}) => ({ str, x, y, w, size, font, ...extra });
const glyphIds = (s) => [...s].map((ch) => (ch === " " ? " " : String.fromCharCode(ch.charCodeAt(0) - 29))).join("");
const shift3 = (t) => t.replace(/[a-z]/gi, (c) => String.fromCharCode(((c.charCodeAt(0) - (c <= "Z" ? 65 : 97) + 3) % 26) + (c <= "Z" ? 65 : 97)));
const page = (position, runs) => ({ position, pageW: 600, pageH: 800, graphics: [], runs });
const SENTENCES = [
  "The digital twin workshop is an important scene of intelligent manufacturing in the future,",
  "which improves the production efficiency of the workshop with the advantage of a combination",
  "of virtuality and reality. However, there is still a lack of study on the whole life cycle of",
  "digital twin workshop production and the interaction mechanism between the various systems.",
];

// The raw-page fixtures (glyph ids, substituted text, symbols, stray
// characters): {name: pages}.
function rawFixtures() {
  const shifted = (p) =>
    page(p, [
      run(glyphIds("Digital Twin Workshop Architecture"), 60, 760, 400, 16, "PDKADC+TimesNewRomanPS-BoldMT"),
      ...Array.from({ length: 40 }, (_, i) => run(glyphIds(SENTENCES[i % 4]), 60, 720 - i * 12, 480, 10, "PDKAEE+TimesNewRomanPSMT")),
      run(glyphIds("2.1 Introduction to UAF, pp. 753") + String.fromCharCode(177) + glyphIds("768"), 60, 220, 300, 10, "PDKAEE+TimesNewRomanPSMT"),
    ]);
  const lines = (p, f = (s) => s) => page(p, Array.from({ length: 40 }, (_, i) => run(f(SENTENCES[i % 4]), 60, 740 - i * 13, 480)));
  const soup = page(0, Array.from({ length: 60 }, (_, i) => run("' ' ' =9 '9 A $ ' ' => '9' 6 $ ' ' =9 '9 A $ ' ' => '9' 6 $ ' ' =9", 60, 760 - i * 12, 480)));
  const stray = lines(0);
  stray.runs.push(run("\u0000 \u0001", 60, 120, 20, 10, "Symbol"));
  return { glyphIds: [shifted(0), shifted(1)], substituted: [lines(0, shift3), lines(1, shift3)], symbols: [soup], stray: [stray, lines(1)] };
}

// --- the fingerprint -----------------------------------------------------------

// What of a result counts: everything the MCP delivers or decides from.
function projection(doc) {
  return {
    pages: doc.pages,
    twoColumnPages: doc.twoColumnPages,
    blocks: doc.blocks.map((b) => [b.kind, b.text, b.status, b.textSource, b.level ?? null, b.position ?? null, b.endPosition ?? null, b.joined ?? null]),
    elements: doc.elements.map((e) => [e.kind, e.status, e.textSource ?? null, e.position ?? null, e.rows ?? null, e.caption ?? null]),
    pageClasses: doc.pageClasses,
    pageSummary: doc.pageSummary,
    documentAssessment: doc.documentAssessment,
    textQuality: doc.textQuality,
    qualityNotes: doc.qualityNotes,
    diagnostics: doc.diagnostics,
    pageLabels: doc.pageLabels,
  };
}

// Results of all inputs ({name: projection}). readPdf: pdf-engine's reader.
async function fingerprintResults(readPdf, closePdf) {
  const out = {};
  for (const [name, bytes] of Object.entries(realPdfs())) {
    const r = await readPdf(bytes);
    out[name] = projection(buildPdfDocument(r.pages, { tagged: r.tagged, pageLabels: r.pageLabels }));
    if (closePdf) await closePdf(r.handle).catch(() => {});
  }
  for (const [name, pages] of Object.entries(rawFixtures())) out[`raw:${name}`] = projection(buildPdfDocument(structuredClone(pages)));
  return out;
}

// The fingerprint: 8 hex digits of SHA-1 over the results.
const hashOf = (results) => createHash("sha1").update(JSON.stringify(results)).digest("hex").slice(0, 8);

let memo = null;
// The fingerprint of the running analysis (computed once per process).
function analysisFingerprint() {
  if (!memo) {
    memo = (async () => {
      const E = await import("./pdf-engine.js");
      return hashOf(await fingerprintResults(E.readPdf, E.closePdf));
    })();
    memo.catch(() => (memo = null));
  }
  return memo;
}

export { analysisFingerprint, fingerprintResults, hashOf, projection, realPdfs, rawFixtures, writePdf };
