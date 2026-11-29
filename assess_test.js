// Tests for the assessment (assess.js), the job system (jobs.js, with a real
// worker pool and mocked Zotero), the build check (build-info.js) and the
// analysis fingerprint (analysis-fingerprint.js). Run with: node --test

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as D from "./document.js";
import { assessment, assessmentInput } from "./assess.js";
import { createJobManager, previousAssessment, noteMismatch, clampConcurrency } from "./jobs.js";
import { buildInfo } from "./build-info.js";
import { codeHash } from "./zotero-write.js";
import * as F from "./analysis-fingerprint.js";

let hasPdfjs = false;
try {
  await import("pdfjs-dist/legacy/build/pdf.mjs");
  hasPdfjs = true;
} catch {
  // not installed here
}

const SENT = "The model of the digital twin is stored in the repository and the service reads it.";
const page = (position, lines, font = "Times", extra = {}) => ({ position, pageW: 440, pageH: 666, graphics: [], runs: lines.map((t, i) => ({ str: t, x: 60, y: 600 - i * 13, w: 320, size: 10, font, ...extra })) });
const docOf = (pages) => D.buildPdfDocument(pages);

// --- assess.js ------------------------------------------------------------------

test("assessment: plausible pages only → text:plausible, no finding, a note text anyway (deterministic)", () => {
  const a = assessment(assessmentInput(docOf([page(0, Array(40).fill(SENT)), page(1, Array(40).fill(SENT))])), { attachmentKey: "AAAAAAAA" });
  assert.deepEqual(a.values, ["plausible"]);
  assert.equal(a.finding, false);
  assert.equal(a.content.title, "Text layer check: plausible");
  const again = assessment(assessmentInput(docOf([page(0, Array(40).fill(SENT)), page(1, Array(40).fill(SENT))])), { attachmentKey: "AAAAAAAA" });
  assert.deepEqual(again, a, "same input, same note — no date, no time");
  assert.ok(!a.content.lines.some((l) => /\d{4}-\d{2}-\d{2}/.test(l)));
});

test("assessment: one tag per class present; OCR pages and an index verdict make a finding with what to do", () => {
  const input = assessmentInput(docOf([page(0, Array(40).fill(SENT)), page(1, Array(40).fill(SENT), "GlyphLessFont")]));
  input.documentAssessment = { ...input.documentAssessment, index: D.indexAssessment("") };
  const a = assessment(input, { attachmentKey: "AAAAAAAA" });
  assert.deepEqual(a.values, ["plausible", "ocr"]);
  assert.equal(a.finding, true);
  assert.ok(a.content.lines.includes("Page 1: plausible — original text layer without a finding (plausible, not proven correct)."), a.content.lines.join("\n"));
  assert.ok(a.content.lines.includes("Page 2: ocr — text from an OCR layer, may contain recognition errors."));
  assert.ok(a.content.lines.includes("Zotero's index: missing (no indexed text)."));
  assert.match(a.content.lines.at(-1), /^What to do: check quotes against the page image\.$/);
});

test("assessment: substituted letters → text:plausible + text:garbled; image-only reasons are told apart", () => {
  const shift3 = (t) => t.replace(/[a-z]/gi, (c) => String.fromCharCode(((c.charCodeAt(0) - (c <= "Z" ? 65 : 97) + 3) % 26) + (c <= "Z" ? 65 : 97)));
  const g = assessment(assessmentInput(docOf([page(0, Array(40).fill(shift3(SENT))), page(1, Array(40).fill(shift3(SENT)))])), { attachmentKey: "AAAAAAAA" });
  assert.deepEqual(g.values, ["plausible", "garbled"]);
  assert.equal(g.finding, true);
  assert.ok(g.content.lines.some((l) => /^Whole-text check: implausible — only .* common function words/.test(l)));
  const scan = { position: 1, pageW: 440, pageH: 666, graphics: [{ kind: "image", box: [0, 0, 440, 666] }], runs: [] };
  const garbled = page(2, Array(30).fill("\u001d\u001e\u0002 \u0006\u0001\u0002\u000e\u0002\u0004\u0005 \u001f\b\u0012 \u0002"), "Type3", { type3: true });
  const i = assessment(assessmentInput(docOf([page(0, Array(30).fill(SENT)), scan, garbled])), { attachmentKey: "AAAAAAAA" });
  assert.deepEqual(i.values, ["plausible", "image-only"]);
  assert.ok(i.content.lines.includes("Page 2: image-only (almost no text, image fills the page) — read from the page image."), i.content.lines.join("\n"));
  assert.ok(i.content.lines.includes("Page 3: image-only (mostly undecodable characters) — read from the page image."));
  // nothing judgeable at all
  const none = assessment(assessmentInput(docOf([{ position: 0, pageW: 440, pageH: 666, graphics: [], runs: [] }])), { attachmentKey: "AAAAAAAA" });
  assert.deepEqual(none.values, ["image-only"]);
  assert.ok(none.content.lines.includes("No page could be judged: the text layer is empty or almost empty."));
});

// --- jobs.js ----------------------------------------------------------------------

function fakeZotero(attachments) {
  const writes = [];
  const writer = {
    checkWriteAccess: async () => true,
    setTextTags: async (lib, updates) => {
      writes.push({ kind: "tags", updates });
      return { written: updates.map((u) => u.key), unchanged: [], failed: [] };
    },
    upsertNote: async (lib, parent, marker, content) => {
      writes.push({ kind: "note", parent, marker, content });
      return { action: "created", key: "NOTE" + marker.attachmentKey.slice(4) };
    },
    removeNote: async (lib, parent, key) => {
      writes.push({ kind: "remove", parent, key });
      return { action: "none" };
    },
  };
  return { writes, writer, listAttachments: async () => attachments };
}

const LIB = { type: "group", id: "6606399" };
const att = (key, extra = {}) => ({ key, library: LIB, data: { key, parentItem: "PARENT01", md5: "0123456789abcdef0123456789abcdef", filename: "x.pdf", title: "PDF", tags: [], ...extra } });

function manager(z, files, { build = { commit: "3de21eb" }, dir } = {}) {
  return createJobManager({
    dir,
    concurrency: "2",
    deps: {
      listAttachments: z.listAttachments,
      getFile: async (a) => files[a.key] || { unavailable: "not stored" },
      getIndex: async () => null,
      writer: z.writer,
      build,
      fingerprint: async () => "a1b2c3d4",
    },
  });
}

test("jobs: previousAssessment reads the MCP's own tags; concurrency is clamped to 1–4", () => {
  assert.deepEqual(previousAssessment([{ tag: "text:ocr" }, { tag: "MCP-build:3de21eb" }, { tag: "text: mine" }, { tag: "other" }]), { build: "3de21eb", values: ["ocr"] });
  assert.deepEqual([clampConcurrency(0), clampConcurrency("3"), clampConcurrency(9), clampConcurrency(undefined)], [2, 3, 4, 2]);
});

test("jobs: a writing run needs code from git; a dry run doesn't", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  try {
    const z = fakeZotero([]);
    await assert.rejects(manager(z, {}, { dir, build: { commit: null, reason: "uncommitted changes in jobs.js" } }).start({ library: LIB, all: true }, { dryRun: false }), /Writing runs need code that is in git: uncommitted changes in jobs\.js/);
    const m = manager(z, {}, { dir, build: { commit: null, reason: "x" } });
    const r = await m.start({ library: LIB, all: true }, { dryRun: true });
    assert.equal(r.state, "preparing", "returns at once; listing the input runs in the background");
    await m.settled(r.jobId);
    assert.equal(m.status(r.jobId).state, "done");
    assert.deepEqual(m.status(r.jobId).notes, ["No PDF attachments in the input."]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("jobs (real workers and pdf.js): dry run analyses, reports, writes nothing; a writing run writes the note first and the tags last, no 'in progress' tag", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  try {
    const pdfs = F.realPdfs();
    const files = { OCRPDF01: { bytes: pdfs.ocr, source: "local" }, PLAIN001: { bytes: pdfs.table, source: "download" } };
    const z = fakeZotero([att("OCRPDF01"), att("PLAIN001"), att("NOFILE01"), att("ORPHAN01", { parentItem: undefined })]);
    const m = manager(z, files, { dir });
    const started = await m.start({ library: LIB, all: true }, { dryRun: true });
    assert.equal(started.state, "preparing", "returns at once, works in the background");
    await m.settled(started.jobId);
    const s = m.status(started.jobId, { detail: true });
    assert.equal(s.state, "done");
    assert.deepEqual(s.counts, { done: 2, "no-file": 1, "no-parent": 1 });
    assert.deepEqual(s.classes, { "plausible+ocr": 1, plausible: 1 });
    assert.equal(s.noParent.items[0].key, "ORPHAN01");
    assert.deepEqual(s.items.find((u) => u.key === "OCRPDF01").file, "local");
    assert.ok(s.time.msPerPdf.pdfs === 2 && s.time.peakRssMB > 0);
    assert.equal(z.writes.length, 0, "a dry run writes nothing");
    assert.ok(existsSync(join(dir, "jobs", `${started.jobId}.json`)), "the job is persisted");

    const w = await m.start({ library: LIB, all: true }, { dryRun: false });
    await m.settled(w.jobId);
    assert.equal(m.status(w.jobId).state, "done");
    const tagWrites = z.writes.filter((x) => x.kind === "tags");
    assert.ok(!tagWrites.some((x) => x.updates.some((u) => u.values.includes("assessing"))), "no 'in progress' tag");
    const order = z.writes.filter((x) => (x.kind === "note" && x.marker.attachmentKey === "OCRPDF01") || (x.kind === "tags" && x.updates[0].key === "OCRPDF01")).map((x) => x.kind);
    assert.deepEqual(order, ["note", "tags"], "the tags come last: they say the unit is complete");
    assert.ok(tagWrites.some((x) => x.updates[0].key === "OCRPDF01" && x.updates[0].values.join() === "plausible,ocr"));
    assert.ok(tagWrites.some((x) => x.updates[0].key === "NOFILE01" && x.updates[0].values.join() === "no-file"));
    const note = z.writes.find((x) => x.kind === "note");
    assert.equal(note.marker.attachmentKey, "OCRPDF01");
    assert.equal(note.marker.analysis, "a1b2c3d4");
    assert.ok(z.writes.some((x) => x.kind === "remove" && x.key === "PLAIN001"), "no finding: an old note of the MCP would be removed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("jobs: attachments assessed by another build wait for a decision; 'keep' leaves them, 'rerun' assesses them", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  try {
    const pdfs = F.realPdfs();
    const files = { OLDBUILD: { bytes: pdfs.table, source: "local" }, OLDKEEP1: { bytes: pdfs.table, source: "local" }, FRESH001: { bytes: pdfs.table, source: "local" } };
    const z = fakeZotero([
      att("OLDBUILD", { tags: [{ tag: "text:plausible" }, { tag: "MCP-build:1a6df17" }] }),
      att("OLDKEEP1", { tags: [{ tag: "text:plausible" }, { tag: "MCP-build:0bad0bad" }] }),
      att("FRESH001"),
    ]);
    const m = manager(z, files, { dir });
    const j = await m.start({ library: LIB, all: true }, { dryRun: false });
    await m.settled(j.jobId);
    const s = m.status(j.jobId);
    assert.equal(s.state, "needs-decision");
    assert.deepEqual(s.needsDecision.byOldBuild, { "1a6df17": 1, "0bad0bad": 1 });
    assert.equal(s.counts.done, 1, "the others went on");
    const d = m.decide(j.jobId, { "1a6df17": "rerun", "0bad0bad": "keep" });
    await m.settled(d.jobId);
    const after = m.status(j.jobId, { detail: true });
    assert.equal(after.state, "done");
    assert.equal(after.items.find((u) => u.key === "OLDBUILD").state, "done");
    assert.equal(after.items.find((u) => u.key === "OLDKEEP1").state, "kept");
    assert.ok(!z.writes.some((x) => x.kind === "tags" && x.updates.some((u) => u.key === "OLDKEEP1")), "kept: nothing written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("jobs: a job that was running when the MCP stopped shows 'interrupted' and can be resumed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  try {
    const z = fakeZotero([]);
    const m = manager(z, {}, { dir });
    const job = { id: "2026-11-29-abcdef", created: "2026-11-29T10:00:00Z", input: { library: LIB, all: true }, library: LIB, dryRun: true, concurrency: 1, build: { commit: "3de21eb" }, analysis: "a1b2c3d4", decisions: {}, notes: [], state: "running", units: [{ key: "AAAAAAAA", parentKey: null, data: {}, oldValues: [], state: "running" }] };
    mkdirSync(join(dir, "jobs"), { recursive: true });
    writeFileSync(join(dir, "jobs", `${job.id}.json`), JSON.stringify(job));
    assert.equal(m.status(job.id).state, "interrupted");
    const r = m.resume(job.id);
    await m.settled(r.jobId);
    assert.deepEqual(m.status(job.id).counts, { "no-parent": 1 });
    assert.equal(m.list()[0].jobId, job.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- build-info.js ------------------------------------------------------------------

test("buildInfo: a git checkout needs committed program files; an installed copy needs install.json with commit and unchanged code", () => {
  const dir = mkdtempSync(join(tmpdir(), "build-"));
  try {
    writeFileSync(join(dir, "document.js"), "x\n");
    // installed copy
    assert.match(buildInfo(dir).reason, /neither a git checkout nor an installed copy/);
    writeFileSync(join(dir, "install.json"), JSON.stringify({ commit: "3de21eb", code: codeHash(dir) }));
    assert.deepEqual(buildInfo(dir), { commit: "3de21eb", code: codeHash(dir), source: "install" });
    writeFileSync(join(dir, "document.js"), "changed\n");
    assert.match(buildInfo(dir).reason, /no longer match commit 3de21eb/);
    writeFileSync(join(dir, "install.json"), JSON.stringify({ commit: "3de21eb", code: codeHash(dir), uncommitted: ["jobs.js"] }));
    assert.match(buildInfo(dir).reason, /installed from uncommitted changes \(jobs\.js\)/);
    // git checkout (git simulated)
    mkdirSync(join(dir, ".git"));
    const git = (out) => (args) => (args[0] === "rev-parse" ? { status: 0, stdout: "a7c91f0\n" } : { status: 0, stdout: out });
    assert.equal(buildInfo(dir, { git: git("") }).commit, "a7c91f0");
    assert.match(buildInfo(dir, { git: git(" M jobs.js\n?? assess.js\n") }).reason, /uncommitted changes in jobs\.js, assess\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- analysis-fingerprint.js ----------------------------------------------------------

test("analysis fingerprint: every case comes out as intended, the hash is stable and documented", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const E = await import("./pdf-engine.js");
  const res = await F.fingerprintResults(E.readPdf, E.closePdf);
  const cls = (k) => res[k].pageClasses.map((c) => c.class);
  assert.deepEqual(res.twoColumns.twoColumnPages, [0]);
  assert.deepEqual(cls("type3"), ["image-only", "plausible"]);
  assert.deepEqual(cls("scan"), ["plausible", "plausible", "image-only", "plausible"], "a scan with only a running head is image-only");
  assert.deepEqual(cls("ocr"), ["plausible", "ocr"]);
  assert.equal(res.table.elements.filter((e) => e[0] === "table").length, 1);
  assert.deepEqual(cls("raw:glyphIds"), ["repaired", "repaired"]);
  assert.equal(res["raw:substituted"].documentAssessment.text.verdict, "implausible");
  assert.equal(res["raw:symbols"].documentAssessment.text.why, "few letters");
  assert.equal(res["raw:stray"].pageSummary.unreadableBlocks.count, 1);
  const hash = F.hashOf(res);
  assert.equal(F.hashOf(await F.fingerprintResults(E.readPdf, E.closePdf)), hash, "deterministic");
  assert.equal(await F.analysisFingerprint(), hash);
  const docs = readFileSync(new URL("./docs/analysis-versions.md", import.meta.url), "utf8");
  assert.ok(docs.includes(`\`${hash}\``), `The analysis fingerprint is now ${hash}: describe what changed in docs/analysis-versions.md (a section with \`${hash}\` in its heading).`);
});

test("noteMismatch: a note of the MCP must name the build of the tags and the file's MD5", () => {
  const md5 = "0123456789abcdef0123456789abcdef";
  assert.equal(noteMismatch(null, { build: "3de21eb", md5 }), null, "no note");
  assert.equal(noteMismatch({ commit: "3de21eb", md5 }, { build: "3de21eb", md5 }), null, "consistent");
  assert.deepEqual(noteMismatch({ commit: "c2821bc", md5 }, { build: "3de21eb", md5 }), { build: { note: "c2821bc", tags: "3de21eb" } }, "cut off between note and tags");
  assert.deepEqual(noteMismatch({ commit: "c2821bc", md5 }, { build: null, md5 }), { tags: "no MCP-build tag, but a note of the MCP" });
  assert.deepEqual(noteMismatch({ commit: "c2821bc", md5: "f".repeat(32) }, { build: "c2821bc", md5 }), { md5: { note: "f".repeat(32), file: md5 } }, "the file changed since the note");
});

test("jobs: a note that doesn't match the tags is reported (also in a dry run)", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  try {
    const z = fakeZotero([att("OCRPDF01", { tags: [{ tag: "text:plausible" }, { tag: "MCP-build:1a6df17" }] })]);
    z.writer.inspectNote = async () => ({ key: "NOTE0001", marker: { commit: "c2821bc", md5: "0123456789abcdef0123456789abcdef" } });
    const m = manager(z, { OCRPDF01: { bytes: F.realPdfs().ocr, source: "local" } }, { dir });
    const j = await m.start({ library: LIB, all: true }, { dryRun: true });
    await m.settled(j.jobId);
    assert.deepEqual(m.status(j.jobId).noteMismatch.items, [{ key: "OCRPDF01", note: "NOTE0001", build: { note: "c2821bc", tags: "1a6df17" } }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("jobs: attachments already assessed by this build are skipped ('current'), unless recheck", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  try {
    const z = fakeZotero([att("SAMEBLD1", { tags: [{ tag: "text:plausible" }, { tag: "MCP-build:3de21eb" }] }), att("FRESH001")]);
    const files = { SAMEBLD1: { bytes: F.realPdfs().table, source: "local" }, FRESH001: { bytes: F.realPdfs().table, source: "local" } };
    const m = manager(z, files, { dir });
    const j = await m.start({ library: LIB, all: true }, { dryRun: false });
    await m.settled(j.jobId);
    assert.deepEqual(m.status(j.jobId).counts, { current: 1, done: 1 });
    assert.ok(!z.writes.some((x) => (x.kind === "tags" && x.updates.some((u) => u.key === "SAMEBLD1")) || x.key === "SAMEBLD1"), "nothing read or written for it");
    const r = await m.start({ library: LIB, all: true }, { dryRun: true, recheck: true });
    await m.settled(r.jobId);
    assert.deepEqual(m.status(r.jobId).counts, { done: 2 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("jobs: an attachment of this build is assessed again when its file changed since the MCP's note (MD5 in the marker)", { skip: !hasPdfjs && "pdfjs-dist not installed here" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "jobs-"));
  try {
    const tags = [{ tag: "text:ocr" }, { tag: "MCP-build:3de21eb" }];
    const z = fakeZotero([att("CHANGED1", { tags, md5: "1".repeat(32) }), att("SAMEFILE", { tags, md5: "2".repeat(32) })]);
    const files = { CHANGED1: { bytes: F.realPdfs().table, source: "local" }, SAMEFILE: { bytes: F.realPdfs().table, source: "local" } };
    const m = createJobManager({
      dir,
      concurrency: "1",
      deps: {
        listAttachments: z.listAttachments,
        listNoteMarkers: async () => new Map([["CHANGED1", { md5: "f".repeat(32) }], ["SAMEFILE", { md5: "2".repeat(32) }]]),
        getFile: async (a) => files[a.key],
        getIndex: async () => null,
        writer: z.writer,
        build: { commit: "3de21eb" },
        fingerprint: async () => "a1b2c3d4",
      },
    });
    const j = await m.start({ library: LIB, all: true }, { dryRun: true });
    await m.settled(j.jobId);
    const s = m.status(j.jobId, { detail: true });
    assert.deepEqual(s.counts, { done: 1, current: 1 });
    assert.equal(s.items.find((u) => u.key === "CHANGED1").state, "done");
    assert.deepEqual(s.fileChanged.items, ["CHANGED1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
