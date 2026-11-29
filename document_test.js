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
  assert.equal(D.printedPageLabels(pages.slice(0, 1)), null, "one page is too few to trust");
});

// ---------------------------------------------------------------------------
// Printed page numbers: p. / pos., roman series, case, input forms
// ---------------------------------------------------------------------------

const furniturePages = (texts) => texts.map((t, position) => ({ position, lines: t === null ? [] : [{ furniture: true, text: t }], footnotes: [] }));

test("printedPageLabels: number at the start or end of a running head/foot; 6-digit journal pagination", () => {
  const pages = furniturePages(["167653 VOLUME 7, 2019", "VOLUME 7, 2019 167654", "167655 VOLUME 7, 2019", "VOLUME 7, 2019 167656"]);
  assert.deepEqual(D.printedPageLabels(pages), ["167653", "167654", "167655", "167656"]);
});

test("printedPageLabels: a cover gets no number (never 'p.\u00a00'); an unnumbered first page is filled in", () => {
  // cover, first article page (no number printed), then 2, 3, 4
  const pages = furniturePages([null, null, "2 I. Y. WUNI ET AL.", "DIGITAL TWIN 3", "4 I. Y. WUNI ET AL."]);
  assert.deepEqual(D.printedPageLabels(pages), [null, "1", "2", "3", "4"]);
});

test("printedPageLabels: lower-case roman front matter, arabic body, upper-case roman after it — case kept", () => {
  const pages = furniturePages([null, "ii", "iii", null, "1", "2", "3", "4", "I", "II"]);
  assert.deepEqual(D.printedPageLabels(pages), ["i", "ii", "iii", "iv", "1", "2", "3", "4", "I", "II"]);
});

test("printedPageLabels: series don't extend over a page whose own number disagrees", () => {
  const pages = furniturePages(["1", "2", "3", "99", null]);
  assert.deepEqual(D.printedPageLabels(pages), ["1", "2", "3", null, null]);
});

test("pageNumberKind: arabic, roman, ROMAN, prefixed (A-3, Glossary-1); no mixed case, no non-canonical numerals", () => {
  assert.equal(D.pageNumberKind("12"), "arabic");
  assert.equal(D.pageNumberKind("xiv"), "roman");
  assert.equal(D.pageNumberKind("XIV"), "ROMAN");
  assert.equal(D.pageNumberKind("A-3"), "pre:A-");
  assert.equal(D.pageNumberKind("Glossary-1"), "pre:Glossary-");
  assert.equal(D.pageNumberValue("Index-12", "pre:Index-"), 12);
  assert.equal(D.pageNumberKind("A1"), null, "no separator: not from running heads/feet");
  assert.equal(D.pageNumberKind("A1", { fromPdf: true }), "pre:A", "…but from the PDF's own labels");
  for (const s of ["Xiv", "iiii", "IC", "A", "a-3", "Ab-1", "DIN", "", null]) assert.equal(D.pageNumberKind(s), null, String(s));
});

test("choosePageLabels: PDF labels win, unless they are only 1..N while the running feet say otherwise", () => {
  assert.deepEqual(D.choosePageLabels(["i", "ii", "1"], null, 3), { labels: ["i", "ii", "1"], via: "pdf" });
  assert.deepEqual(D.choosePageLabels(["1", "2", "3"], ["167653", "167654", "167655"], 3).via, "layout");
  assert.deepEqual(D.choosePageLabels(["1", "2", "3"], ["1", "2", "3"], 3).via, "pdf");
  assert.deepEqual(D.choosePageLabels(["A-1", "A-2"], null, 2).labels, ["A-1", "A-2"], "appendix numbering");
  assert.deepEqual(D.choosePageLabels(["C1", "1", "2", "A1", "A2"], null, 5).labels, [null, "1", "2", "A1", "A2"], "a lone 'C1' (cover) is no page number, A1/A2 are");
  assert.deepEqual(D.choosePageLabels(["Cover", "Back"], null, 2), null, "words -> no labels");
  assert.deepEqual(
    D.choosePageLabels(["1", "1", "2", "3"], [null, "1", "2", "3"], 4).labels,
    [null, "1", "2", "3"],
    "a cover labelled '1' next to the article's '1' -> dropped (the feet give the cover no number)"
  );
  assert.deepEqual(
    D.choosePageLabels(["1", "1", "2", "3"], [null, null, "2", "3"], 4).labels,
    [null, "1", "2", "3"],
    "…also when the feet don't show the article's first number: its '1' is continued by '2', the cover's isn't"
  );
  assert.deepEqual(D.choosePageLabels(["1", "2", "1", "2"], null, 4).labels, ["1", "2", "1", "2"], "duplicates without running-feet evidence are kept (each result has its own link)");
  assert.deepEqual(D.choosePageLabels(null, null, 2), null);
});

const labelled = (labels) => ({ source: "file-pdf", pages: labels.length, pageLabels: labels, blocks: labels.map((_, i) => ({ text: `t${i}`, position: i })), elements: [] });

test("pageRef: 'p. <label>' or 'pos.\u00a0N' counted from 1; nothing without a position", () => {
  const doc = labelled([null, "1", "ii"]);
  assert.equal(D.pageRef(doc, 0), "pos.\u00a01");
  assert.equal(D.pageRef(doc, 1), "p.\u00a01");
  assert.equal(D.pageRef(doc, 2), "p.\u00a0ii");
  assert.equal(D.pageRef(doc, undefined), undefined);
  assert.equal(D.pageRef({ pageLabels: null }, 4), "pos.\u00a05");
});

test("resolvePages: p./bare/pos./ranges/links; case matters; duplicates name all pages; errors show the numbering", () => {
  const doc = labelled([null, "i", "ii", "1", "2", "3", "I", "II", "1"]);
  assert.deepEqual(D.resolvePages(doc, "p.\u00a02").positions, [4]);
  assert.deepEqual(D.resolvePages(doc, "2").positions, [4]);
  assert.deepEqual(D.resolvePages(doc, "p.\u00a0ii").positions, [2]);
  assert.deepEqual(D.resolvePages(doc, "p.\u00a0II").positions, [7], "upper and lower case are different pages");
  assert.deepEqual(D.resolvePages(doc, "pos.\u00a01").positions, [0]);
  assert.deepEqual(D.resolvePages(doc, "pp.\u00a02–3").positions, [4, 5]);
  assert.deepEqual(D.resolvePages(doc, "pos.\u00a02-4").positions, [1, 2, 3]);
  const dup = D.resolvePages(doc, "p.\u00a01");
  assert.deepEqual(dup.positions, [3, 8]);
  assert.deepEqual(dup.ambiguous, ["1"]);
  assert.deepEqual(D.resolvePages(doc, "zotero://open-pdf/groups/9/items/ATT1?page=9&annotation=X", { attachmentKey: "ATT1" }).positions, [8]);
  assert.throws(() => D.resolvePages(doc, "zotero://open-pdf/groups/9/items/OTHER?page=1", { attachmentKey: "ATT1" }), /points to attachment 'OTHER'/);
  assert.throws(() => D.resolvePages(doc, "p.\u00a07"), /No page is printed as "7"\. Pages of this document: pos\.\u00a01, pp\.\u00a0i–ii \(pos\.\u00a02–3\), pp\.\u00a01–3 \(pos\.\u00a04–6\), pp\.\u00a0I–II \(pos\.\u00a07–8\), p\.\u00a01 \(pos\.\u00a09\)/);
  assert.throws(() => D.resolvePages(doc, "pos.\u00a010"), /file has 9 pages/);
  assert.throws(() => D.resolvePages({ blocks: [{ text: "x" }], elements: [] }, "p.\u00a01"), /web snapshot/);
});

test("restrictToPositions / search: results name their pages, not positions", () => {
  const doc = labelled([null, "1", "2"]);
  const part = D.restrictToPositions(doc, [0, 2], "page test");
  assert.deepEqual(part.blocks.map((b) => b.text), ["t0", "t2"]);
  assert.deepEqual(part.part.pages, ["pos.\u00a01", "p.\u00a02"]);
  assert.deepEqual(D.search(doc, ["t2"]).hitPages, ["p.\u00a02"]);
});

test("printedPageLabels: appendix pages 'A-1', 'B-1' and 'Glossary-1' from the feet, each prefix its own numbering", () => {
  const pages = furniturePages(["98", "99", "100", "A-1", "A-2", "A-3", "B-1", "B-2", "Glossary-1", "Glossary-2"]);
  assert.deepEqual(D.printedPageLabels(pages), ["98", "99", "100", "A-1", "A-2", "A-3", "B-1", "B-2", "Glossary-1", "Glossary-2"]);
});

test("resolvePages: prefixed pages and ranges of them; a hyphen inside a page isn't a range", () => {
  const doc = labelled(["1", "2", "A-1", "A-2", "A-3", "Glossary-1"]);
  assert.deepEqual(D.resolvePages(doc, "p.\u00a0A-2").positions, [3]);
  assert.deepEqual(D.resolvePages(doc, "pp.\u00a0A-1–A-3").positions, [2, 3, 4]);
  assert.deepEqual(D.resolvePages(doc, "A-1-A-2").positions, [2, 3]);
  assert.deepEqual(D.resolvePages(doc, "p.\u00a01-2").positions, [0, 1]);
  assert.deepEqual(D.resolvePages(doc, "Glossary-1").positions, [5]);
  assert.throws(() => D.resolvePages(doc, "p.\u00a0A-9"), /No page is printed as "A-9"\. Pages of this document: pp\.\u00a01–2 \(pos\.\u00a01–2\), pp\.\u00a0A-1–A-3 \(pos\.\u00a03–5\), p\.\u00a0Glossary-1 \(pos\.\u00a06\)/);
});

test("pageRangeRef: 'pp. a–b' (en dash) over a page break; 'pos. a–b' if an end has no printed number; one page = pageRef", () => {
  const doc = labelled([null, "xv", "1", "A-1", "A-2"]);
  assert.equal(D.pageRangeRef(doc, 1, 2), "pp.\u00a0xv–1");
  assert.equal(D.pageRangeRef(doc, 3, 4), "pp.\u00a0A-1–A-2");
  assert.equal(D.pageRangeRef(doc, 0, 1), "pos.\u00a01–2");
  assert.equal(D.pageRangeRef(doc, 2, 2), "p.\u00a01");
  assert.equal(D.pageRangeRef(doc, 2), "p.\u00a01");
});

test("a paragraph joined across a page break knows its last page; restricting to that page keeps it; hitPages shows the range", () => {
  const doc = { ...labelled(["11", "12", "13"]), blocks: [{ id: "b1", text: "starts here and goes on", position: 0, endPosition: 1 }, { id: "b2", text: "other", position: 2 }] };
  assert.deepEqual(D.restrictToPositions(doc, [1], "t").blocks.map((b) => b.id), ["b1"]);
  assert.deepEqual(D.search(doc, ["goes on"]).hitPages, ["pp.\u00a011–12"]);
  assert.equal(D.blockJson(doc.blocks[0]).endPosition, 1);
});

test("markFurniture: a running head on every other page (left/right pages, odd page count) is furniture", () => {
  const pages = Array.from({ length: 19 }, (_, i) => {
    const line = (text, y) => ({ text, y, x0: 0, x1: 100 });
    const lines = [line(`Body text ${i}`, 400)];
    if (i % 2 === 1) lines.push(line("B. R. Barricelli et al.: Survey on DT", 780)); // 9 of 19 pages
    return { position: i, pageH: 800, lines, footnotes: [] };
  });
  D.markFurniture(pages);
  assert.ok(pages[1].lines.find((l) => l.text.startsWith("B. R.")).furniture);
  assert.ok(!pages[1].lines.find((l) => l.text.startsWith("Body")).furniture);
});

test("a paragraph over a page break has one part per page; hitPages names only the page(s) the words are on", () => {
  const doc = {
    ...labelled(["40", "41"]),
    blocks: [{ id: "b1", text: "starts on one page and continues on the next one.", position: 0, endPosition: 1, parts: [{ text: "starts on one page and", position: 0 }, { text: "continues on the next one.", position: 1 }] }],
  };
  assert.deepEqual(D.search(doc, ["starts on one"]).hitPages, ["p.\u00a040"], "only on the first page -> p., not pp.");
  assert.deepEqual(D.search(doc, ["next one"]).hitPages, ["p.\u00a041"]);
  assert.deepEqual(D.search(doc, ["page and continues"]).hitPages, ["pp.\u00a040–41"], "words across the break -> the range");
  assert.deepEqual(D.blockJson(doc.blocks[0]).parts, [{ text: "starts on one page and", position: 0 }, { text: "continues on the next one.", position: 1 }]);
});

test("a page-sized drawing (page frame/background) never swallows the text flow", () => {
  const page = twoColumnPage(1);
  page.graphics = [{ kind: "drawing", box: [18, 20, 582, 785] }];
  const doc = D.buildPdfDocument([page]);
  assert.ok(doc.blocks.length > 5, "text stays in the flow");
  assert.ok(!doc.elements.some((e) => e.kind === "figure"), "no figure from a frame");
  assert.deepEqual(doc.diagnostics, []);
  const bleed = twoColumnPage(1);
  bleed.graphics = [{ kind: "drawing", box: [-16, -8, 608, 851] }];
  assert.ok(D.buildPdfDocument([bleed]).blocks.length > 5, "a background bleeding over the page edge counts as page-sized too");
});

test("a page-sized image behind a text layer is kept as image, the text stays in the flow", () => {
  const page = twoColumnPage(1);
  page.graphics = [{ kind: "image", box: [0, 0, 600, 800] }];
  const doc = D.buildPdfDocument([page]);
  assert.ok(doc.blocks.length > 5);
  assert.ok(doc.elements.some((e) => e.kind === "image" && /behind the text layer/.test(e.how)));
});

test("layout self-check: most of a page's text taken by one element is reported, and no paragraph despite text is a contradiction", () => {
  const page = twoColumnPage(1);
  page.graphics = [{ kind: "drawing", box: [40, 20, 560, 790] }]; // 84% of the page: not page-sized, swallows everything
  const doc = D.buildPdfDocument([page]);
  assert.ok(doc.diagnostics.some((d) => /(\d+) of \1 text lines were assigned to e\d+ \((figure|table), 8\d% of the page\)/.test(d)), doc.diagnostics.join("\n"));
  assert.equal(doc.blocks.length, 0);
  assert.ok(doc.diagnostics.some((d) => /contradiction/i.test(d)));
  assert.ok(doc.textRuns > 0);
});

test("a column piece on the baseline of a spanning line joins that line instead of being dropped (running head '240 • Author')", () => {
  const page = twoColumnPage(1);
  page.runs.push(run("240", 46, 790, 17, 9), run("•", 85, 790, 4, 9), run("R. Conradi and B. Westfechtel", 113, 790, 330, 9));
  const p = D.layoutPage(page.runs, 600, 800, { position: 1 });
  const head = [...p.lines, ...p.footnotes].find((l) => /Westfechtel/.test(l.text));
  assert.equal(head.text, "240 • R. Conradi and B. Westfechtel");
});

test("layout self-check: a table of contents (dot leaders) is not reported as misread running text", () => {
  const runs = [];
  for (let i = 0; i < 30; i++) runs.push(run(`6.3.${i} Description of some metamodel class with a long title`, 60, 760 - i * 20, 300), run(".......................", 370, 760 - i * 20, 150), run(String(20 + i), 530, 760 - i * 20, 12));
  const doc = D.buildPdfDocument([{ position: 2, pageW: 600, pageH: 800, runs, graphics: [] }]);
  assert.ok(!doc.diagnostics.some((d) => /running text/.test(d)), doc.diagnostics.join("\n"));
});

test("printed page numbers: a running foot 'Page N of M' gives the page number", () => {
  const pages = [1, 2, 3, 4].map((n, i) => ({ position: i, pageW: 600, pageH: 800, graphics: [], runs: [run(`Body text of page ${n} goes here and continues.`, 60, 700, 300), run(`Page ${n} of 4`, 60, 30, 60, 9), run("Digital Twin White Paper", 400, 30, 120, 9)] }));
  const doc = D.buildPdfDocument(pages);
  assert.deepEqual(doc.pageLabels, ["1", "2", "3", "4"]);
});

test("printedPageLabels: a number between other text in a running head is the page number; constant text is not", () => {
  // "1.05.06  19  OPC 10000-2: Security Model" alternating with "OPC 10000-2: Security Model  20  1.05.06"
  const head = (n) => (n % 2 ? `1.05.06 ${n} OPC 10000-2: Security Model` : `OPC 10000-2: Security Model ${n} 1.05.06`);
  const pages = [19, 20, 21, 22].map((n, position) => ({ position, lines: [{ furniture: true, text: head(n) }], footnotes: [] }));
  assert.deepEqual(D.printedPageLabels(pages), ["19", "20", "21", "22"]);
  // "Part 1" recurs on every page: its "1" is no page number, the roman one is
  const roman = ["xxi", "xxii", "xxiii", "xxiv"];
  const front = roman.map((r, position) => ({ position, lines: [{ furniture: true, text: `Systems Modeling Language v2.0, Part 1 ${r}` }], footnotes: [] }));
  assert.deepEqual(D.printedPageLabels(front), roman);
});

// ---------------------------------------------------------------------------
// Page numbers with symbols, running heads found by position (not a band)
// ---------------------------------------------------------------------------

test("bareToken: punctuation around a number is dropped, inner characters stay", () => {
  for (const [s, want] of [[":2", "2"], ["[12]", "12"], ["12.", "12"], ["–12–", "12"], ["(xiv)", "xiv"], ["A-3", "A-3"], ["1.05.06", "1.05.06"], ["—", ""], ["\u00151", "\u00151"]]) assert.equal(D.bareToken(s), want, s);
});

test("printedPageLabels: numbers with symbols attached (':2', '[12]', '12.', '–12–') are page numbers", () => {
  const acm = furniturePages([null, ":2 C. Gomes et al.", "Co-simulation: a Survey :3", ":4 C. Gomes et al.", "Co-simulation: a Survey :5"]);
  assert.deepEqual(D.printedPageLabels(acm), ["1", "2", "3", "4", "5"]);
  for (const f of [(n) => `[${n}]`, (n) => `${n}.`, (n) => `–${n}–`, (n) => `– ${n} –`]) {
    assert.deepEqual(D.printedPageLabels(furniturePages([10, 11, 12, 13].map(f))), ["10", "11", "12", "13"], f(10));
  }
});

test("printedPageLabels: an article's first page is filled despite a number inside its head; a back page with another number isn't", () => {
  const kuehne = furniturePages(["Softw Syst Model (2006) 5:369–385", "370 T. Kühne", "Matters of (meta-) modeling 371", "372 T. Kühne", "Matters of (meta-) modeling 373"]);
  assert.deepEqual(D.printedPageLabels(kuehne), ["369", "370", "371", "372", "373"]);
  const iso = furniturePages(["21", "22", "23", "24", "Price based on 22 pages"]);
  assert.deepEqual(D.printedPageLabels(iso), ["21", "22", "23", "24", null]);
});

test("printedPageLabels: 'N / M' in a running foot is the page number, also on the last page where N equals the total", () => {
  const pages = furniturePages(["1 / 6 Volume 42 (2011)", "Proc. MPM 2010 2 / 6", "3 / 6 Volume 42 (2011)", "Proc. MPM 2010 4 / 6", "5 / 6 Volume 42 (2011)", "Proc. MPM 2010 6 / 6"]);
  assert.deepEqual(D.printedPageLabels(pages), ["1", "2", "3", "4", "5", "6"]);
});

test("printedPageLabels: an arabic series needs 3 pages, except in documents of up to 4 pages", () => {
  assert.deepEqual(D.printedPageLabels(furniturePages(["7", "8", null])), ["7", "8", "9"], "short document: 2 pages suffice");
  assert.equal(D.printedPageLabels(furniturePages([null, "7", "8", null, null, null])), null, "6 pages: 2 numbers are too few");
  assert.deepEqual(D.printedPageLabels(furniturePages([null, "ii", "iii", "1", "2", "3"])), ["i", "ii", "iii", "1", "2", "3"], "roman front matter keeps 2");
});

// ACM preprint page (720 high): the running head ":N C. Gomes et al." /
// "Co-simulation: a Survey :N" sits at y = 653 (0.907 of the page), outside a
// 92% band; the foot names the journal but has no page number.
function acmPage(position) {
  const n = position + 1;
  const runs = [];
  if (position === 0) runs.push(run("Co-simulation: a Survey", 60, 626, 200, 14.3));
  else runs.push(run(n % 2 ? `Co-simulation: a Survey :${n}` : `:${n} C. Gomes et al.`, 60, 653, 300, 10));
  for (let i = 0; i < 40; i++) runs.push(run(`body line ${i} of page ${n} with ordinary words`, 60, 600 - i * 12, 300, 10));
  runs.push(run("ACM Computing Surveys, Vol. 1, No. 1, Article . Publication date: January 2018.", 60, 40, 330, 8));
  return { position, pageW: 504, pageH: 720, runs, graphics: [] };
}

test("ACM running heads at 0.907 of the page height give 'p. N'; the unnumbered first page is filled in; heads leave the text", () => {
  const doc = D.buildPdfDocument(Array.from({ length: 10 }, (_, i) => acmPage(i)));
  assert.deepEqual(doc.pageLabels, ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
  assert.equal(doc.pageLabelSource, "layout");
  const text = doc.blocks.map((b) => b.text).join("\n");
  assert.ok(!/Gomes et al|:3\b/.test(text), "running heads are furniture");
  assert.ok(!/ACM Computing Surveys/.test(text), "running feet are furniture");
});

test("markEdgeLines: only outermost lines set apart by a gap or a size change; not the last line of a half-empty page", () => {
  const p = D.layoutPage(acmPage(1).runs, 504, 720, { position: 1 });
  D.markEdgeLines(p);
  const all = [...p.lines, ...p.footnotes];
  assert.deepEqual(all.filter((l) => l.edge).map((l) => l.text), [":2 C. Gomes et al.", "ACM Computing Surveys, Vol. 1, No. 1, Article . Publication date: January 2018."]);
  const short = D.layoutPage([run("Heading of a short last page", 60, 650, 200, 12), ...[0, 1, 2].map((i) => run(`last body line ${i}`, 60, 620 - i * 12, 200, 10))], 504, 720);
  D.markEdgeLines(short);
  assert.ok(!short.lines.some((l) => l.edge === "bottom"), "y = 0.83 of the page is no running foot");
});

test("a lone number that disagrees with the page's printed number stays text (equation number); the page number is furniture", () => {
  const pages = [0, 1, 2, 3].map((position) => {
    const runs = [];
    if (position === 2) runs.push(run("(7)", 450, 690, 20, 10));
    for (let i = 0; i < 30; i++) runs.push(run(`text line ${i} on page ${position} of the paper`, 60, 640 - i * 12, 300, 10));
    runs.push(run(String(position + 41), 250, 30, 12, 9));
    return { position, pageW: 504, pageH: 720, runs, graphics: [] };
  });
  const doc = D.buildPdfDocument(pages);
  assert.deepEqual(doc.pageLabels, ["41", "42", "43", "44"]);
  const text = doc.blocks.map((b) => b.text).join("\n");
  assert.ok(/\(7\)/.test(text), "equation number kept");
  assert.ok(!/\b4[1-4]\b/.test(text), "page numbers dropped");
});

// --- text quality: undecodable fonts, substituted characters, OCR layers ---

const GARBLED = "\u001d\u001e\u0002 \u0006\u0001\u0002\u000e\u0002\u0004\u0005 \u001f\b\u0012 \u0002";
const ENGLISH_LINE = "The present volume outlines how to describe domains and how to prescribe the requirements of a system.";
const shift3 = (t) => t.replace(/[a-z]/gi, (c) => {
  const b = c <= "Z" ? 65 : 97;
  return String.fromCharCode(((c.charCodeAt(0) - b + 3) % 26) + b);
});
function textPage(position, lines, font = "Times", extra = {}) {
  return { position, pageW: 440, pageH: 666, graphics: [], runs: lines.map((t, i) => ({ str: t, x: 60, y: 600 - i * 13, w: 320, size: 10, font, ...extra })) };
}
// a garbled page laid out like the Bjørner book: short runs scattered over the
// page, some starting right of the middle (looked like two columns before)
function garbledPage(position) {
  const runs = [];
  for (let i = 0; i < 30; i++) {
    runs.push({ str: GARBLED, x: 60, y: 600 - i * 13, w: 120, size: 10, font: "Type3", type3: true });
    runs.push({ str: GARBLED, x: 250, y: 600 - i * 13, w: 120, size: 10, font: "Type3", type3: true });
  }
  return { position, pageW: 440, pageH: 666, graphics: [], runs };
}

test("pageTextQuality: control characters make a page unusable, Type 3 counted; little text is not judged; GlyphLessFont is OCR", () => {
  const q = D.pageTextQuality(garbledPage(0).runs);
  assert.equal(q.unusable, true);
  assert.equal(q.type3, q.undecodable);
  assert.ok(q.undecodable > q.chars * 0.9);
  assert.equal(D.pageTextQuality(textPage(0, [ENGLISH_LINE]).runs).unusable, false);
  assert.equal(D.pageTextQuality([{ str: "\u0001\u0002\u0003", font: "Type3" }]).unusable, false, "fewer than 20 characters: not judged");
  assert.equal(D.pageTextQuality(textPage(0, [ENGLISH_LINE], "GlyphLessFont").runs).fromOcr, true);
});

test("buildPdfDocument: an undecodable page → blocks textSource 'image-only', no columns/tables, one note naming the PDF and Type 3 fonts", () => {
  const good = textPage(0, Array(20).fill(ENGLISH_LINE));
  const doc = D.buildPdfDocument([good, garbledPage(1)]);
  assert.deepEqual(doc.twoColumnPages, []);
  assert.equal(doc.elements.filter((e) => e.kind === "table").length, 0);
  const onBad = doc.blocks.filter((b) => b.position === 1);
  assert.ok(onBad.length > 0);
  assert.ok(onBad.every((b) => b.textSource === "image-only"));
  assert.ok(onBad.every((b) => b.status !== "unidentified"), "status is about structure only");
  assert.ok(doc.blocks.filter((b) => b.position === 0).every((b) => b.textSource === "original"));
  assert.deepEqual(doc.textQuality.unusablePages, [1]);
  assert.equal(doc.textQuality.type3, true);
  assert.equal(doc.qualityNotes.length, 1);
  assert.match(doc.qualityNotes[0], /No usable text layer on 1 of 2 pages of the file \(2\)/);
  assert.match(doc.qualityNotes[0], /Type 3 fonts carry no Unicode mapping/);
  assert.match(doc.qualityNotes[0], /defect of the PDF itself/);
  assert.ok(!doc.diagnostics.some((d) => /2\. page of the file/.test(d)), "no layout warning for the undecodable page");
});

test("buildPdfDocument: normal text gives no quality note; substituted characters give a whole-text note; OCR pages are named", () => {
  const lines = Array(40).fill(ENGLISH_LINE);
  const clean = D.buildPdfDocument([textPage(0, lines), textPage(1, lines)]);
  assert.deepEqual(clean.qualityNotes, []);
  assert.deepEqual(clean.textQuality.unusablePages, []);
  const shifted = D.buildPdfDocument([textPage(0, lines.map(shift3)), textPage(1, lines.map(shift3))]);
  assert.equal(shifted.qualityNotes.length, 1);
  assert.match(shifted.qualityNotes[0], /The text layer doesn't read as natural language/);
  assert.ok(shifted.blocks.every((b) => b.textSource === "original"), "substitution is judged for the whole text only");
  const ocr = D.buildPdfDocument([textPage(0, lines, "GlyphLessFont"), textPage(1, lines)]);
  assert.equal(ocr.qualityNotes.length, 1);
  assert.match(ocr.qualityNotes[0], /text of 1 of 2 pages comes from OCR .*pages 1\)/);
});

test("textPlausibility / plausibilityNotes: English and German pass; shifted text and symbol soup are flagged with their own wording", () => {
  const en = D.textPlausibility(Array(60).fill(ENGLISH_LINE).join(" "));
  assert.equal(en.substituted, false);
  assert.equal(en.fewLetters, false);
  assert.ok(en.stopwordShare > 0.15);
  const de = D.textPlausibility(Array(60).fill("Der digitale Zwilling wird mit dem physischen Objekt synchronisiert und die Daten werden im Modell gespeichert.").join(" "));
  assert.equal(de.substituted, false);
  const sh = D.textPlausibility(shift3(Array(60).fill(ENGLISH_LINE).join(" ")));
  assert.equal(sh.substituted, true);
  const soup = D.textPlausibility("' ' ' =9 '9 A $ ' ' => '9' 6 $ ".repeat(300));
  assert.equal(soup.fewLetters, true);
  assert.match(D.plausibilityNotes(soup)[0], /Zotero's index holds little readable text: only .* 'Fully indexed' counts processed pages/);
  assert.match(D.plausibilityNotes(soup, { where: "The text layer", index: false })[0], /fonts probably map glyphs to symbols/);
  assert.match(D.plausibilityNotes(sh)[0], /Zotero's index doesn't read as natural language/);
  assert.deepEqual(D.plausibilityNotes(en), []);
  assert.deepEqual(D.plausibilityNotes(D.textPlausibility("x")), [], "too little text is not judged");
});

test("positionRanges: file pages counted from 1, runs collapsed, long lists capped", () => {
  assert.equal(D.positionRanges([4, 5, 6, 8, 10, 11]), "5–7, 9, 11–12");
  assert.equal(D.positionRanges([0, 2, 4, 6], 2), "1, 3 and 2 more ranges");
});

test("buildPdfDocument: a page mixing readable paragraphs with a garbled example keeps the readable ones 'original'", () => {
  const runs = [];
  for (let i = 0; i < 12; i++) runs.push({ str: GARBLED + GARBLED, x: 60, y: 600 - i * 13, w: 320, size: 10, font: "Times" });
  for (let i = 0; i < 6; i++) runs.push({ str: ENGLISH_LINE, x: 60, y: 400 - i * 13, w: 320, size: 10, font: "Times" });
  const doc = D.buildPdfDocument([{ position: 0, pageW: 440, pageH: 666, graphics: [], runs }]);
  assert.deepEqual(doc.textQuality.unusablePages, [0]);
  const readable = doc.blocks.filter((b) => b.text.includes("present volume"));
  const garbled = doc.blocks.filter((b) => b.text.includes("\u001d"));
  assert.ok(readable.length && readable.every((b) => b.textSource === "original"));
  assert.ok(garbled.length && garbled.every((b) => b.textSource === "image-only"));
  assert.equal(doc.textQuality.type3, false);
  assert.match(doc.qualityNotes[0], /the PDF's fonts carry no Unicode mapping/);
});

test("a garbled table of contents with dot leaders is still undecodable (punctuation doesn't dilute the share)", () => {
  const toc = "\u001a'>'\u001b B\u0002\u0004\u0002\u0001\u0007\u0012 " + "' ".repeat(30) + "\u001b\u0016";
  const runs = [];
  for (let i = 0; i < 20; i++) runs.push({ str: toc, x: 60, y: 600 - i * 20, w: 320, size: 10, font: "Type3", type3: true });
  const doc = D.buildPdfDocument([{ position: 0, pageW: 440, pageH: 666, graphics: [], runs }]);
  assert.deepEqual(doc.textQuality.unusablePages, [0]);
  assert.ok(doc.blocks.length > 0 && doc.blocks.every((b) => b.textSource === "image-only"));
});

test("a stray undecodable block on an otherwise readable page is 'image-only', named in one note and counted in pageSummary", () => {
  const runs = Array(20).fill(0).map((_, i) => ({ str: ENGLISH_LINE, x: 60, y: 600 - i * 13, w: 320, size: 10, font: "Times" }));
  runs.push({ str: "\u0000 \u0001", x: 60, y: 200, w: 20, size: 10, font: "Symbol" });
  const doc = D.buildPdfDocument([{ position: 0, pageW: 440, pageH: 666, graphics: [], runs }, textPage(1, [ENGLISH_LINE])]);
  assert.deepEqual(doc.textQuality.unusablePages, []);
  assert.equal(doc.blocks.filter((b) => b.textSource === "image-only").length, 1);
  assert.equal(doc.qualityNotes.length, 1);
  assert.match(doc.qualityNotes[0], /^ℹ️ 1 block \(page 1 of the file\) consists mostly of undecodable characters/);
  assert.equal(doc.pageClasses[0].class, "plausible", "the page stays plausible");
  assert.deepEqual(doc.pageSummary.unreadableBlocks, { count: 1, ranges: "1" });
});

// --- column detection on fragmented runs (dvips → Distiller places every word separately) ---

// one line split into word runs like pdf.js returns it for such PDFs: words
// (and pieces at kerning points) as separate runs, the spaces left out
function wordRuns(text, x, y, size = 10, charW = 5) {
  const out = [];
  let cx = x;
  for (const w of text.split(" ")) {
    // split long words at a "kerning point" like "someho" + "w"
    const parts = w.length > 6 ? [w.slice(0, -1), w.slice(-1)] : [w];
    for (const p of parts) {
      out.push({ str: p, x: cx, y, w: p.length * charW, size, font: "Type3" });
      cx += p.length * charW;
    }
    cx += charW * 0.7; // word space
  }
  return out;
}

test("lineSegments: word runs of one line join; a gap wider than 1 em (a gutter) splits", () => {
  const segs = D.lineSegments([...wordRuns("Two chapters open this book", 60, 600), ...wordRuns("right column", 260, 600)]);
  assert.equal(segs.length, 2);
  assert.ok(segs[0].x1 < 200 && segs[1].x0 === 260);
});

test("layoutPage: a single-column page delivered word by word is not two-column (Bjørner book case)", () => {
  const runs = [];
  const text = ["Two chapters open this book. Their contents are somehow orthogonal, that", "is, the chapters are independent of one another.", "1. The Triptych Dogma:"];
  for (let i = 0; i < 30; i++) {
    // justified lines with word gaps at different places, short last lines and list items
    const t = i % 6 === 5 ? text[1] : i % 9 === 8 ? text[2] : text[0].split(" ").slice(i % 3).concat(text[0].split(" ").slice(0, i % 3)).join(" ");
    runs.push(...wordRuns(t, 60 + (i % 9 === 8 ? 10 : 0), 640 - i * 13));
  }
  const p = D.layoutPage(runs, 440, 666);
  assert.equal(p.twoColumns, false);
  assert.ok(p.lines.every((l) => l.column === 1));
});

test("layoutPage: a real two-column page delivered word by word is still two-column", () => {
  const runs = [];
  for (let i = 0; i < 40; i++) {
    runs.push(...wordRuns("left column text goes on here", 50, 700 - i * 12, 9, 4.5));
    runs.push(...wordRuns("right column text continues here", 320, 700 - i * 12, 9, 4.5));
  }
  const p = D.layoutPage(runs, 600, 800);
  assert.equal(p.twoColumns, true);
  assert.ok(p.gutter > 200 && p.gutter < 320, String(p.gutter));
});

test("layoutPage: a table page with a free band in the middle is not two-column; a two-column page with figure labels in one column still is", () => {
  const table = [];
  for (let i = 0; i < 30; i++) {
    table.push({ str: `Key ${i}`, x: 60, y: 700 - i * 14, w: 40, size: 9, font: "Times" });
    table.push({ str: `value ${i}`, x: 150, y: 700 - i * 14, w: 45, size: 9, font: "Times" });
    table.push({ str: `note ${i}`, x: 380, y: 700 - i * 14, w: 40, size: 9, font: "Times" });
  }
  assert.equal(D.layoutPage(table, 600, 800).twoColumns, false);
  const runs = [];
  for (let i = 0; i < 40; i++) runs.push({ str: "left column text line that runs across the whole column", x: 50, y: 700 - i * 12, w: 240, size: 9, font: "Times" });
  for (let i = 0; i < 20; i++) runs.push({ str: "right column text line running the full width here", x: 320, y: 700 - i * 12, w: 240, size: 9, font: "Times" });
  for (let i = 0; i < 25; i++) runs.push({ str: `lbl${i}`, x: 330 + (i % 5) * 45, y: 440 - Math.floor(i / 5) * 20, w: 18, size: 7, font: "Helvetica" });
  assert.equal(D.layoutPage(runs, 600, 800).twoColumns, true);
});

// ---------------------------------------------------------------------------
// Repair: glyph ids passed through as characters (decodeShiftedFonts)
// ---------------------------------------------------------------------------

// What pdf.js delivers for an Identity-H font without ToUnicode whose glyphs
// follow TrueType's standard order: character = glyph id = code - 29
// (pdf.js turns glyph 3 into a plain space).
const glyphIds = (s) => [...s].map((ch) => (ch === " " ? " " : String.fromCharCode(ch.charCodeAt(0) - 29))).join("");

const SENTENCES = [
  "The digital twin workshop is an important scene of intelligent manufacturing in the future,",
  "which improves the production efficiency of the workshop with the advantage of a combination",
  "of virtuality and reality. However, there is still a lack of study on the whole life cycle of",
  "digital twin workshop production and the interaction mechanism between the various systems.",
];

function shiftedPage(position = 0, { footer = true } = {}) {
  const runs = [run(glyphIds("Digital Twin Workshop Architecture"), 60, 760, 400, 16, "PDKADC+TimesNewRomanPS-BoldMT")];
  for (let i = 0; i < 40; i++) runs.push(run(glyphIds(SENTENCES[i % 4]), 60, 720 - i * 12, 480, 10, "PDKAEE+TimesNewRomanPSMT"));
  runs.push(run(glyphIds("2.1 Introduction to UAF, pp. 753") + String.fromCharCode(177) + glyphIds("768"), 60, 220, 300, 10, "PDKAEE+TimesNewRomanPSMT"));
  if (footer) runs.push(run("Authorized licensed use limited to: Universitaet Linz. Downloaded from IEEE Xplore.", 60, 30, 400, 7, "Helvetica"));
  return { position, pageW: 600, pageH: 800, runs, graphics: [] };
}

test("decodeGlyphIds: glyph ids 3–97 become printable ASCII, other ids U+FFFD, spaces stay", () => {
  assert.equal(D.decodeGlyphIds(glyphIds("Digital Twin 2.1 [15].")), "Digital Twin 2.1 [15].");
  assert.equal(D.decodeGlyphIds("\u0015\u0011\u0014"), "2.1", "digits and punctuation arrive as control codes");
  assert.equal(D.decodeGlyphIds(String.fromCharCode(177) + "瀤"), "��", "above glyph 97 nothing is guessed");
});

test("buildPdfDocument decodes fonts that give only glyph ids; normal fonts stay; blocks 'repaired'; pages counted; noted", () => {
  const doc = D.buildPdfDocument([shiftedPage(0), shiftedPage(1)]);
  assert.deepEqual(doc.textQuality.decodedFonts.sort(), ["PDKADC+TimesNewRomanPS-BoldMT", "PDKAEE+TimesNewRomanPSMT"]);
  const text = doc.blocks.map((b) => b.text).join("\n");
  assert.ok(text.includes("Digital Twin Workshop Architecture"), "the short heading font is decoded too");
  assert.ok(text.includes("interaction mechanism between the various systems"));
  assert.ok(text.includes("2.1 Introduction to UAF, pp. 753�768"), "en dash (glyph 177) not guessed");
  assert.equal(D.search(doc, ["whole life cycle"]).totalHits > 0, true, "phrase search works on decoded text");
  for (const b of doc.blocks.filter((x) => /digital twin|Introduction/i.test(x.text))) assert.equal(b.textSource, "repaired", b.text.slice(0, 40));
  assert.ok(doc.blocks.some((b) => b.textSource === "repaired" && b.status === "original"), "decoding no longer touches the structural status");
  assert.ok(doc.pageClasses.every((c) => c.class === "repaired"));
  assert.ok(doc.pageClasses.every((c) => c.unrepaired >= 1), "the en dash stays U+FFFD and is counted per page");
  assert.equal(doc.pageSummary.unrepairedChars, doc.pageClasses.reduce((n, c) => n + c.unrepaired, 0));
  assert.equal(doc.pageSummary.worst, "repaired");
  assert.equal(D.blockJson(doc.blocks[0]).textSource, doc.blocks[0].textSource, "textSource is delivered");
  assert.ok(doc.qualityNotes.some((n) => n.includes("glyph ids") && n.includes("TimesNewRomanPSMT") && !n.includes("PDKAEE+")), doc.qualityNotes.join("\n"));
  assert.ok(!doc.qualityNotes.some((n) => n.includes("doesn't read as natural language")), "no 'garbled' warning after the repair");
});

test("decodeShiftedFonts leaves normal text alone (English, German, code, CJK, Type 3)", () => {
  const plainRuns = (font, lines) => lines.map((s, i) => run(s, 60, 760 - i * 12, 480, 10, font));
  const en = { position: 0, pageW: 600, pageH: 800, graphics: [], runs: plainRuns("TimesNewRomanPSMT", Array(40).fill(SENTENCES).flat()) };
  const de = { position: 0, pageW: 600, pageH: 800, graphics: [], runs: plainRuns("Arial", Array(30).fill("Der digitale Zwilling wird mit dem physischen System gekoppelt und ist ein Modell für die Entwicklung.")) };
  const code = { position: 0, pageW: 600, pageH: 800, graphics: [], runs: plainRuns("Courier", Array(30).fill("if (x[i] == 0) { y = f(x, 2); return z->next; } // TODO: XYZ")) };
  const cjk = { position: 0, pageW: 600, pageH: 800, graphics: [], runs: [...plainRuns("TimesNewRomanPSMT", Array(30).fill(SENTENCES).flat()), run("瀤瀤瀠漓", 60, 40, 60, 10, "DengXian")] };
  for (const [name, page] of Object.entries({ en, de, code, cjk })) {
    const before = page.runs.map((r) => r.str);
    assert.equal(D.decodeShiftedFonts([page]), null, name);
    assert.deepEqual(page.runs.map((r) => r.str), before, `${name}: runs unchanged`);
  }
  // Type 3 runs are never decoded (their codes are per-font numbers, not glyph ids of a TrueType order)
  const t3 = shiftedPage(0, { footer: false });
  for (const r of t3.runs) r.type3 = true;
  assert.equal(D.decodeShiftedFonts([t3]), null);
});

test("decodeShiftedFonts needs clear evidence: too little text is not decoded", () => {
  const page = { position: 0, pageW: 600, pageH: 800, graphics: [], runs: [run(glyphIds("Digital Twin Workshop Architecture"), 60, 760, 400, 16, "X+TimesNewRomanPS-BoldMT")] };
  assert.equal(D.decodeShiftedFonts([page]), null, "a lone title can't prove the font is shifted");
  assert.equal(page.runs[0].str, glyphIds("Digital Twin Workshop Architecture"));
});

// --- page classes, page summary, document assessment, textSource ---

test("pageClass: plausible, ocr, repaired, image-only; the worst wins when a page qualifies for several", () => {
  const lines = Array(20).fill(ENGLISH_LINE);
  const q = (page) => D.pageTextQuality(page.runs);
  const plain = textPage(0, lines);
  assert.equal(D.pageClass(plain, q(plain)).class, "plausible");
  const ocr = textPage(0, lines, "GlyphLessFont");
  assert.equal(D.pageClass(ocr, q(ocr)).class, "ocr");
  const decoded = textPage(0, lines, "Times", { decoded: true });
  assert.equal(D.pageClass(decoded, q(decoded)).class, "repaired");
  assert.equal(D.pageClass(decoded, q(decoded)).unrepaired, 0);
  // an OCR layer that is itself control codes: unusable and OCR at once
  const garbledOcr = textPage(0, Array(30).fill(GARBLED), "GlyphLessFont");
  assert.equal(q(garbledOcr).fromOcr, true);
  assert.deepEqual(D.pageClass(garbledOcr, q(garbledOcr)), { position: 0, class: "image-only", chars: q(garbledOcr).chars, why: "mostly undecodable characters" });
  // decoded text whose glyphs mostly stayed U+FFFD
  const lost = textPage(0, Array(30).fill("��� ab"), "Times", { decoded: true });
  const c = D.pageClass(lost, q(lost));
  assert.equal(c.class, "image-only");
  assert.equal(c.unrepaired, 90);
});

test("pageClass: a page with almost no text is image-only with a page-sized image, else not judged", () => {
  const short = (graphics) => ({ position: 3, pageW: 440, pageH: 666, graphics, runs: [{ str: "Figure 3.", x: 60, y: 60, w: 40, size: 10, font: "Times" }] });
  const scan = short([{ kind: "image", box: [0, 0, 440, 666] }]);
  assert.deepEqual(D.pageClass(scan, D.pageTextQuality(scan.runs)), { position: 3, class: "image-only", chars: 8, why: "almost no text, image fills the page" });
  const small = short([{ kind: "image", box: [60, 500, 160, 600] }]);
  assert.equal(D.pageClass(small, D.pageTextQuality(small.runs)).class, null);
  const drawing = short([{ kind: "drawing", box: [0, 0, 440, 666] }]);
  assert.equal(D.pageClass(drawing, D.pageTextQuality(drawing.runs)).class, null, "drawn lines are not an image of text");
  const blank = short([]);
  assert.equal(D.pageClass(blank, D.pageTextQuality(blank.runs)).class, null);
});

test("buildPdfDocument: pageSummary gives ranges per class, the unjudged pages and the worst class", () => {
  const lines = Array(20).fill(ENGLISH_LINE);
  const blank = { position: 3, pageW: 440, pageH: 666, graphics: [], runs: [] };
  const scan = { position: 4, pageW: 440, pageH: 666, graphics: [{ kind: "image", box: [0, 0, 440, 666] }], runs: [] };
  const doc = D.buildPdfDocument([textPage(0, lines), textPage(1, lines), textPage(2, lines, "GlyphLessFont"), blank, scan]);
  assert.deepEqual(doc.pageClasses.map((c) => c.class), ["plausible", "plausible", "ocr", null, "image-only"]);
  assert.deepEqual(doc.pageSummary.classes, { plausible: { count: 2, ranges: "1–2" }, ocr: { count: 1, ranges: "3" }, "image-only": { count: 1, ranges: "5" } });
  assert.deepEqual(doc.pageSummary.unjudged, { count: 1, ranges: "4" });
  assert.equal(doc.pageSummary.worst, "image-only");
  assert.equal(doc.pageSummary.unrepairedChars, 0);
  assert.ok(doc.blocks.filter((b) => b.position === 2).every((b) => b.textSource === "ocr"));
  assert.ok(doc.blocks.filter((b) => b.position < 2).every((b) => b.textSource === "original"));
  // a PDF without any text layer: every page with a scan is image-only
  const scanned = D.buildPdfDocument([{ ...scan, position: 0 }, { ...scan, position: 1 }]);
  assert.equal(scanned.textRuns, 0);
  assert.deepEqual(scanned.pageSummary.classes, { "image-only": { count: 2, ranges: "1–2" } });
  assert.equal(D.buildPdfDocument([blank]).pageSummary.worst, null, "nothing judged → no worst class");
});

test("documentAssessment: only plausible pages can still fail the whole-text test (D3)", () => {
  const lines = Array(40).fill(ENGLISH_LINE);
  const clean = D.buildPdfDocument([textPage(0, lines), textPage(1, lines)]);
  assert.equal(clean.documentAssessment.text.verdict, "plausible");
  assert.equal(clean.documentAssessment.index, null, "Zotero's index is judged by the caller");
  // substituted letters: every page plausible, the whole text is not
  const shifted = D.buildPdfDocument([textPage(0, lines.map(shift3)), textPage(1, lines.map(shift3))]);
  assert.ok(shifted.pageClasses.every((c) => c.class === "plausible"));
  assert.equal(shifted.pageSummary.worst, "plausible");
  assert.deepEqual([shifted.documentAssessment.text.verdict, shifted.documentAssessment.text.why], ["implausible", "no function words"]);
  // symbols instead of letters, no control codes
  const soup = D.buildPdfDocument([textPage(0, Array(60).fill("' ' ' =9 '9 A $ ' ' => '9' 6 $ ' ' =9 '9 A $ ' ' => '9' 6 $ ' ' =9"))]);
  assert.equal(soup.pageClasses[0].class, "plausible");
  assert.deepEqual([soup.documentAssessment.text.verdict, soup.documentAssessment.text.why], ["implausible", "few letters"]);
  // too little text for either test
  assert.equal(D.buildPdfDocument([textPage(0, [ENGLISH_LINE, ENGLISH_LINE])]).documentAssessment.text.verdict, "not judged");
});

test("indexAssessment: missing, plausible, implausible", () => {
  assert.deepEqual(D.indexAssessment(""), { verdict: "missing" });
  assert.deepEqual(D.indexAssessment(null), { verdict: "missing" });
  assert.equal(D.indexAssessment(Array(60).fill(ENGLISH_LINE).join(" ")).verdict, "plausible");
  const sh = D.indexAssessment(shift3(Array(60).fill(ENGLISH_LINE).join(" ")));
  assert.deepEqual([sh.verdict, sh.why], ["implausible", "no function words"]);
});

test("textSource: tables and figure text carry it too; HTML is original, Zotero's index is zotero-index", () => {
  const rows = ["Name Value Unit", "Alpha 1.0 m", "Beta 2.0 s", "Gamma 3.0 kg"];
  const page = { position: 0, pageW: 440, pageH: 666, graphics: [], runs: [] };
  rows.forEach((r, i) => r.split(" ").forEach((cell, k) => page.runs.push({ str: cell, x: 60 + k * 100, y: 600 - i * 13, w: 30, size: 10, font: "GlyphLessFont" })));
  const doc = D.buildPdfDocument([page]);
  const table = doc.elements.find((e) => e.kind === "table");
  assert.ok(table, "aligned cells give a table");
  assert.equal(table.textSource, "ocr");
  assert.equal(D.elementSummary(table).textSource, "ocr");
  const index = D.buildIndexDocument("A line that\ncontinues here.\n\nSecond para.");
  assert.deepEqual(index.blocks.map((b) => [b.status, b.joined, b.textSource]), [["inferred", "across lines", "zotero-index"], ["original", undefined, "zotero-index"]]);
});

test("page classes: 'almost no text' ignores running heads; an image must fill the type area, half a page is not enough", () => {
  const head = (position) => ({ str: `${240 + position} • R. Conradi et al. • Software Evolution`, x: 60, y: 640, w: 150, size: 8, font: "Times" });
  const body = (position) => ({ ...textPage(position, Array(20).fill(ENGLISH_LINE)), runs: [head(position), ...textPage(position, Array(20).fill(ENGLISH_LINE)).runs] });
  // type area of the text pages: x 60–380, y ≈ 350–610
  const scan = (position, box) => ({ position, pageW: 440, pageH: 666, graphics: [{ kind: "image", box }], runs: [head(position)] });
  const doc = D.buildPdfDocument([body(0), body(1), body(2), scan(3, [50, 330, 390, 620]), scan(4, [50, 470, 390, 620])]);
  assert.ok(doc.pageClasses[3].chars >= 20, "the running head alone has 20+ characters");
  assert.deepEqual(doc.pageClasses.map((c) => c.class), ["plausible", "plausible", "plausible", "image-only", null]);
  assert.equal(doc.pageClasses[3].why, "almost no text, image fills the page");
});
