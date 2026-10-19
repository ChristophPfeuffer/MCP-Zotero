// Tests for document.js (pure logic behind item_fulltext). Run with: node --test
// Synthetic pages stand in for pdf.js output; a hand-built node tree stands in
// for parse5 — so these run without the PDF/HTML libraries.

import test from "node:test";
import assert from "node:assert/strict";
import * as D from "./document.js";

const run = (str, x, y, w, size = 10, font = "Times") => ({ str, x, y, w, size, font });

// Two-column page 600x800 like an IEEE paper: chapter II starts left, its
// paragraph runs to the bottom of the left column ("…selected based") and
// continues at the top of the right column ("one popularity…"); chapter III
// starts further down the right column; a full-width table sits below; a
// footnote and a page number at the bottom.
function twoColumnPage(position = 1) {
  const runs = [
    run("A Wide Title Spanning Both Columns", 60, 760, 480, 16),
    run("II. REFERENCE MODELS", 60, 720, 120, 10),
    run("The first paragraph starts here and", 60, 706, 220),
  ];
  for (let i = 0; i < 24; i++) runs.push(run(`continues on line ${i} of the left column`, 60, 694 - i * 12, 220));
  runs.push(run("ends with a sentence that we selected based", 60, 400, 220));
  runs.push(
    run("one popularity, and (2) a synthesis.", 320, 706, 220),
    run("A new paragraph in the right column.", 330, 682, 210),
    run("It mentions the Model Manager twice.", 320, 670, 220),
    run("Model Manager is the key.", 320, 658, 150),
    run("III. UNIFYING MODEL", 320, 634, 120, 10),
    run("The final paragraph closes the paper.", 320, 620, 220)
  );
  for (let i = 0; i < 18; i++) runs.push(run(`right filler line ${i} goes on`, 320, 608 - i * 12, 220));
  runs.push(
    run("Concept", 60, 300, 60, 8), run("Kritzinger", 200, 300, 60, 8), run("Tao", 380, 300, 40, 8),
    run("Object", 60, 288, 60, 8), run("physical object", 200, 288, 80, 8), run("entity", 380, 288, 40, 8),
    run("Model", 60, 276, 60, 8), run("digital model", 200, 276, 80, 8), run("virtual", 380, 276, 40, 8),
    run("Funded by the Deutsche Forschungsgemeinschaft", 60, 60, 200, 7),
    run(String(position + 1), 295, 30, 10, 9)
  );
  return { position, pageW: 600, pageH: 800, runs, graphics: [] };
}

test("normalizeText: TeX spacing accents are combined, ligatures split, unknown combos left alone", () => {
  assert.equal(D.normalizeText("J ́erˆome Pfeiffer"), "Jérôme Pfeiffer", "as in Zotero's index: space + combining acute, spacing circumflex");
  assert.equal(D.normalizeText("J´erome"), "Jérome", "spacing acute before the letter");
  assert.equal(D.normalizeText("Beno´ıt"), "Beno´ıt", "dotless i + acute has no precomposed form -> left as in the source");
  assert.equal(D.normalizeText("eﬃcient ﬁle"), "efficient file");
  assert.equal(D.normalizeText("x^2 and 3ˆ2"), "x^2 and 3ˆ2", "an accent after a digit isn't touched");
});

test("matchForms: case-insensitive and tolerant of line-break hyphens", () => {
  const [plain, joined] = D.matchForms("The imple-mentation of DTs");
  assert.ok(plain.includes("imple-mentation"));
  assert.ok(joined.includes("implementation"));
});

test("layoutPage: two columns, spanning title/table rows, footnote apart, sentence continues into the right column", () => {
  const p = D.layoutPage(twoColumnPage().runs, 600, 800, { position: 1 });
  assert.equal(p.twoColumns, true);
  assert.ok(Math.abs(p.gutter - 300) < 20);
  assert.deepEqual(p.footnotes.map((l) => l.text), ["Funded by the Deutsche Forschungsgemeinschaft"]);
  const texts = p.lines.map((l) => l.text);
  const iBased = texts.findIndex((t) => t.endsWith("selected based"));
  assert.equal(texts[iBased + 1], "one popularity, and (2) a synthesis.");
  assert.equal(texts[0], "A Wide Title Spanning Both Columns");
});

test("buildPdfDocument: headings, a paragraph joined across columns (inferred), footnote kept apart, page number dropped", () => {
  const doc = D.buildPdfDocument([twoColumnPage(1), twoColumnPage(2)]);
  const texts = doc.blocks.map((b) => `${b.kind}:${b.text.slice(0, 30)}`);
  const joined = doc.blocks.find((b) => b.text.includes("selected based one popularity"));
  assert.ok(joined, texts.join("\n"));
  assert.equal(joined.status, "inferred");
  assert.equal(joined.joined, "across columns");
  assert.ok(doc.blocks.some((b) => b.kind === "heading" && b.text === "II. REFERENCE MODELS" && b.level === 1));
  assert.ok(doc.blocks.some((b) => b.kind === "footnote" && /Forschungsgemeinschaft/.test(b.text)));
  assert.ok(!doc.blocks.some((b) => /^\d+$/.test(b.text)), "page numbers are furniture");
  assert.ok(!doc.blocks.some((b) => b.text.includes("Kritzinger")), "table text isn't mixed into paragraphs");
});

test("detectTables: aligned cells become an inferred table with rows, no caption needed", () => {
  const doc = D.buildPdfDocument([twoColumnPage(1)]);
  const t = doc.elements.find((e) => e.kind === "table");
  assert.ok(t);
  assert.equal(t.status, "inferred");
  assert.deepEqual(t.rows[0], ["Concept", "Kritzinger", "Tao"]);
  assert.deepEqual(t.rows[1], ["Object", "physical object", "entity"]);
  assert.equal(t.caption, undefined);
});

test("attachElements: text inside a drawing goes with the drawing, not into paragraphs; images are original", () => {
  const page = twoColumnPage(1);
  page.runs.push(run("Gateway Element", 330, 420, 60, 7), run("1..*", 400, 410, 15, 7));
  page.graphics = [
    { kind: "drawing", box: [320, 400, 540, 440] },
    { kind: "image", box: [60, 100, 280, 200] },
  ];
  const doc = D.buildPdfDocument([page]);
  const drawing = doc.elements.find((e) => e.kind === "figure");
  assert.equal(drawing.status, "inferred");
  assert.ok(drawing.textInside.some((t) => t.includes("Gateway Element")));
  assert.ok(!doc.blocks.some((b) => b.text.includes("Gateway Element")));
  assert.equal(doc.elements.find((e) => e.kind === "image").status, "original");
});

test("a page without text but with graphics is reported as unidentified", () => {
  const doc = D.buildPdfDocument([{ position: 0, pageW: 600, pageH: 800, runs: [], graphics: [{ kind: "image", box: [0, 0, 600, 800] }] }]);
  assert.ok(doc.elements.some((e) => e.kind === "page-without-text" && e.status === "unidentified"));
});

test("buildHtmlDocument: headings, paragraphs and tables are original; script/nav skipped; <main> preferred", () => {
  const t = (value) => ({ nodeName: "#text", value });
  const el = (nodeName, childNodes = [], attrs = []) => ({ nodeName, childNodes, attrs });
  const tree = el("#document", [
    el("html", [
      el("body", [
        el("nav", [t("Menu")]),
        el("main", [
          el("h1", [t("Title")]),
          el("p", [t("First "), el("b", [t("bold")]), t(" para.")]),
          el("script", [t("var x")]),
          el("h2", [t("Data")]),
          el("table", [el("caption", [t("Tab 1")]), el("tbody", [el("tr", [el("th", [t("A")]), el("th", [t("B")])]), el("tr", [el("td", [t("1")]), el("td", [t("2")])])])]),
          el("img", [], [{ name: "src", value: "fig.png" }, { name: "alt", value: "A figure" }]),
        ]),
      ]),
    ]),
  ]);
  const doc = D.buildHtmlDocument(tree);
  assert.equal(doc.source, "file-html");
  assert.deepEqual(doc.blocks.map((b) => [b.kind, b.text, b.status]), [
    ["heading", "Title", "original"],
    ["paragraph", "First bold para.", "original"],
    ["heading", "Data", "original"],
  ]);
  assert.deepEqual(doc.elements[0].rows, [["A", "B"], ["1", "2"]]);
  assert.equal(doc.elements[0].caption, "Tab 1");
  assert.equal(doc.elements[1].alt, "A figure");
  assert.ok(doc.blocks.every((b) => b.position === undefined), "HTML has no pages");
});

test("buildIndexDocument: paragraphs from Zotero's text; pages only if the index has page breaks", () => {
  const doc = D.buildIndexDocument("Intro line one\ncontinues here.\n\nSecond para.\fPage two para.");
  assert.deepEqual(doc.blocks.map((b) => [b.text, b.position]), [["Intro line one continues here.", 0], ["Second para.", 0], ["Page two para.", 1]]);
  const flat = D.buildIndexDocument("One.\nTwo.");
  assert.equal(flat.blocks[0].position, undefined);
  assert.equal(flat.readingOrder, "index");
});

test("search: whole paragraphs with at least one before/after; more context on request; all hits counted", () => {
  const doc = D.buildPdfDocument([twoColumnPage(1), twoColumnPage(2)]);
  const r = D.search(doc, ["model manager"], { context: 1 });
  assert.equal(r.totalHits, 2, "one paragraph per page mentions it (two lines, one paragraph)");
  const h = r.hits[0];
  assert.equal(h.before.length, 1);
  assert.equal(h.after.length, 1);
  assert.match(h.match.text, /Model Manager/);
  const wide = D.search(doc, ["model manager"], { context: 3 });
  assert.equal(wide.hits[0].before.length, 3);
  assert.throws(() => D.search(doc, ["x"], { context: 0 }), /at least one paragraph/);
  const capped = D.search(doc, ["paragraph"], { maxHits: 1 });
  assert.equal(capped.hits.length, 1);
  assert.match(capped.notes[0], /raise 'max_hits'/);
  assert.equal(D.search(doc, ["nothing like this"]).totalHits, 0);
});

test("search scope 'section': the whole chapter of each hit, once per chapter", () => {
  const doc = D.buildPdfDocument([twoColumnPage(1)]);
  const r = D.search(doc, ["model manager", "synthesis"], { scope: "section" });
  assert.equal(r.sections.length, 1);
  assert.equal(r.sections[0].heading.text, "II. REFERENCE MODELS");
  assert.deepEqual(r.sections[0].terms.sort(), ["model manager", "synthesis"]);
  assert.ok(!r.sections[0].blocks.some((b) => b.kind === "heading" && b.text.startsWith("III.")), "stops at the next chapter");
});

test("outline: headings with the first sentence after them, plus elements", () => {
  const doc = D.buildPdfDocument([twoColumnPage(1)]);
  const o = D.outline(doc);
  const h = o.headings.find((x) => x.text === "II. REFERENCE MODELS");
  assert.match(h.firstSentence, /^The first paragraph starts here/);
  assert.ok(o.elements.some((e) => e.kind === "table" && e.size === "3x3"));
});

test("a drawn frame around running text (e.g. a 'Conclusion' box) keeps its text in the paragraphs — no element", () => {
  const page = twoColumnPage(1);
  page.runs.push(run("Conclusion C4: A DT needs to manage different", 322, 240, 216), run("kinds of data and relate data to its models.", 322, 228, 210));
  page.graphics = [{ kind: "drawing", box: [318, 220, 542, 252] }];
  const doc = D.buildPdfDocument([page]);
  assert.ok(doc.blocks.some((b) => b.text.includes("Conclusion C4: A DT needs to manage")));
  assert.ok(!doc.elements.some((e) => e.kind === "figure"));
});

test("gridFromRuns: a ruled table becomes rows; a wrapped cell continues the row above", () => {
  const r = (str, x, y) => run(str, x, y, str.length * 4, 8);
  const rows = D.gridFromRuns([
    r("Main Concept", 52, 700), r("Kritzinger", 150, 700), r("IDTA", 400, 700),
    r("Digital Object", 52, 686), r("digital object", 150, 686), r("digital representation from a given", 400, 686),
    r("viewpoint (AAS)", 400, 676),
    r("Model", 52, 662), r("digital model", 150, 662), r("submodel", 400, 662),
  ]);
  assert.deepEqual(rows, [
    ["Main Concept", "Kritzinger", "IDTA"],
    ["Digital Object", "digital object", "digital representation from a given viewpoint (AAS)"],
    ["Model", "digital model", "submodel"],
  ]);
  assert.equal(D.gridFromRuns([r("just", 52, 700), r("text", 52, 690)]), null);
});

test("headings: 'C. Reference Models…' is a section (level 2), 'II. REFERENCE MODELS' a chapter (level 1)", () => {
  const page = twoColumnPage(1);
  page.runs.push(
    run("A. First Part", 320, 270, 60, 10), run("Text of part A.", 320, 256, 200),
    run("B. Second Part", 320, 236, 60, 10), run("Text of part B.", 320, 222, 200),
    run("C. Reference Models from Industry", 320, 202, 140, 10), run("Text of the section follows here.", 320, 188, 200)
  );
  const doc = D.buildPdfDocument([page]);
  assert.equal(doc.blocks.find((b) => b.text === "C. Reference Models from Industry").level, 2);
  assert.equal(doc.blocks.find((b) => b.text === "II. REFERENCE MODELS").level, 1);
});

test("numbering: the sequence decides — C. continues A./B. (not Roman 100), a stray label without other cues is text", () => {
  const h = (text, extra = {}) => ({ kind: "heading", text, level: 9, status: "inferred", _strong: false, ...extra });
  const blocks = D.assignHeadingLevels([
    h("I. INTRODUCTION"),
    h("II. MODELS"),
    h("A. Data Flows"),
    h("B. Components"),
    h("C. Industry"),
    h("III. UNIFYING MODEL"),
    h("A. Engine"),
    h("7) stray label in the middle"),
    h("IV. OUTLOOK"),
    h("4.2 Dotted Section"),
  ]);
  const lv = Object.fromEntries(blocks.map((b) => [b.text, b.kind === "heading" ? b.level : "text"]));
  assert.deepEqual(lv, {
    "I. INTRODUCTION": 1,
    "II. MODELS": 1,
    "A. Data Flows": 2,
    "B. Components": 2,
    "C. Industry": 2,
    "III. UNIFYING MODEL": 1,
    "A. Engine": 2,
    "7) stray label in the middle": "text",
    "IV. OUTLOOK": 1,
    "4.2 Dotted Section": 2,
  });
  assert.equal(blocks[4].numbering, "LETTER");
});

test("numbering: chapters lettered A, B, C stay level 1; a bare capitalised word isn't a label", () => {
  const h = (text) => ({ kind: "heading", text, level: 9, status: "inferred", _strong: true });
  const blocks = D.assignHeadingLevels([h("A Wide Title"), h("A. Appendix One"), h("B. Appendix Two"), h("C. Appendix Three"), h("1. Inside C")]);
  assert.deepEqual(blocks.map((b) => b.level), [9, 1, 1, 1, 2]);
  assert.deepEqual(D.numberingReadings("C. X").map((r) => r.scheme).sort(), ["LETTER.", "ROMAN."]);
});

test("locateChapter: by page labels (PDF or printed numbers), else by the chapter title as heading", () => {
  const doc = {
    blocks: [
      { kind: "heading", level: 1, text: "1 Intro", position: 0 },
      { kind: "paragraph", text: "a", position: 1 },
      { kind: "heading", level: 1, text: "2 TemporalEMF: A Temporal Metamodeling Framework", position: 2 },
      { kind: "paragraph", text: "b", position: 3 },
      { kind: "heading", level: 1, text: "3 Next Chapter", position: 4 },
    ],
    elements: [{ id: "e1", position: 3 }, { id: "e2", position: 4 }],
    pageLabels: ["363", "364", "365", "366", "367"],
  };
  const byLabel = D.locateChapter(doc, { title: "TemporalEMF: A Temporal Metamodeling Framework", pages: "365–366" });
  assert.deepEqual(byLabel.range, [2, 3]);
  assert.match(byLabel.via, /page labels 365–366/);
  assert.equal(byLabel.titleFound, true);
  const byTitle = D.locateChapter({ ...doc, pageLabels: null }, { title: "TemporalEMF: a temporal metamodeling framework", pages: "" });
  assert.deepEqual(byTitle.range, [2, 3]);
  assert.equal(byTitle.via, "chapter title as heading");
  const part = D.restrictDocument(doc, byLabel);
  assert.deepEqual(part.blocks.map((b) => b.text), ["2 TemporalEMF: A Temporal Metamodeling Framework", "b"]);
  assert.deepEqual(part.elements.map((e) => e.id), ["e1"]);
  assert.equal(part.part.status, "inferred");
  assert.equal(D.locateChapter(doc, { title: "Unknown", pages: "999-1000" }), null);
});

test("printedPageLabels: page numbers in running heads give the labels when the PDF has none", () => {
  const pages = [0, 1, 2, 3].map((position) => ({ position, lines: [{ furniture: true, text: String(position + 101) }], footnotes: [] }));
  assert.deepEqual(D.printedPageLabels(pages), ["101", "102", "103", "104"]);
  assert.equal(D.printedPageLabels(pages.slice(0, 2)), null, "too few pages to trust");
});
