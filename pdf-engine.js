// Reads original attachment files for item_fulltext: PDF (pdf.js) and HTML
// snapshots (parse5, also inside Zotero's snapshot ZIPs). Produces the raw
// input for document.js and renders page regions as PNG evidence.
//
// The libraries are imported lazily, so the MCP server starts and every other
// tool works even if they are missing; item_fulltext then falls back to
// Zotero's text index and says so.

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";

const require = createRequire(import.meta.url);

let pdfjsPromise = null;
// pdf.js, loaded on first use (a failed load is not cached).
function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist/legacy/build/pdf.mjs").catch((e) => {
      pdfjsPromise = null;
      throw new Error(`PDF support isn't installed (pdfjs-dist): ${e.message}. Re-run the installer.`);
    });
  }
  return pdfjsPromise;
}

let canvasPromise = null;
// The canvas library for rendering page images, loaded on first use (a
// failed load is not cached).
function loadCanvas() {
  if (!canvasPromise) {
    canvasPromise = import("@napi-rs/canvas").catch((e) => {
      canvasPromise = null;
      throw new Error(`Image rendering isn't installed (@napi-rs/canvas): ${e.message}. Re-run the installer.`);
    });
  }
  return canvasPromise;
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
// Geometry: a point through a transform matrix; the bounding box of a
// transformed rectangle; a box's area; whether two boxes are within gap.
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
function boxOf(m, x0, y0, x1, y1) {
  const pts = [apply(m, x0, y0), apply(m, x1, y0), apply(m, x0, y1), apply(m, x1, y1)];
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
const area = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const near = (a, b, gap) => !(a[2] + gap < b[0] || b[2] + gap < a[0] || a[3] + gap < b[1] || b[3] + gap < a[1]);

// Merges boxes that are within gap of each other until none are.
function mergeBoxes(boxes, gap) {
  const out = boxes.map((b) => [...b]);
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        if (near(out[i], out[j], gap)) {
          out[i] = [Math.min(out[i][0], out[j][0]), Math.min(out[i][1], out[j][1]), Math.max(out[i][2], out[j][2]), Math.max(out[i][3], out[j][3])];
          out.splice(j, 1);
          changed = true;
          break outer;
        }
      }
    }
  }
  return out;
}

// Images (exact object areas) and drawings (areas of drawn lines, merged) from
// a pdf.js operator list. Page-wide thin rules and tiny marks are ignored;
// drawings must be big enough to be a figure, not an underline.
function graphicsFromOperators(opList, OPS, pageW, pageH) {
  const graphics = [];
  const paths = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.transform) ctm = mul(ctm, args);
    else if (fn === OPS.paintFormXObjectBegin) {
      // embedded form (e.g. a figure pasted from another PDF): its own matrix
      stack.push(ctm);
      const m = args && args[0];
      if (m && m.length === 6) ctm = mul(ctm, Array.from(m));
    } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject) {
      const b = boxOf(ctm, 0, 0, 1, 1);
      if (area(b) > 400) graphics.push({ kind: "image", box: b.map((v) => Math.round(v)) });
    } else if (fn === OPS.constructPath) {
      // the path's bounding box: last numeric 4-array in the args (its place
      // differs between pdf.js versions)
      const mm = [...(args || [])].reverse().find((a) => a && typeof a.length === "number" && a.length === 4 && typeof a[0] === "number");
      if (mm && Number.isFinite(mm[0]) && Number.isFinite(mm[2])) {
        const b = boxOf(ctm, mm[0], mm[1], mm[2], mm[3]);
        const w = b[2] - b[0];
        const h = b[3] - b[1];
        const pageRule = (w > pageW * 0.85 && h < 3) || (h > pageH * 0.85 && w < 3);
        if (!pageRule && w + h > 2) paths.push(b);
      }
    }
  }
  for (const b of mergeBoxes(paths, 8)) {
    const w = b[2] - b[0];
    const h = b[3] - b[1];
    // a figure, not a table rule or a box around one line of text
    if (area(b) > 4000 && w > 40 && h > 30) graphics.push({ kind: "drawing", box: b.map((v) => Math.round(v)) });
  }
  return graphics;
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

async function openPdf(bytes) {
  const pdfjs = await loadPdfjs();
  const distDir = dirname(require.resolve("pdfjs-dist/package.json"));
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(bytes),
    standardFontDataUrl: join(distDir, "standard_fonts") + "/",
    cMapUrl: join(distDir, "cmaps") + "/",
    cMapPacked: true,
    wasmUrl: join(distDir, "wasm") + "/",
    verbosity: 0,
  }).promise;
  return { pdfjs, doc };
}

// Opens a PDF for rendering only (no page is read): used when the analysed
// document comes from the disk cache. Free it with closePdf.
async function openPdfDocument(bytes) {
  return (await openPdf(bytes)).doc;
}

// Raw pages for document.js: text runs with position, size and font name,
// plus images and drawings.
async function readPdf(bytes) {
  const { pdfjs, doc } = await openPdf(bytes);
  const pages = [];
  let tagged = false;
  try {
    const mark = await doc.getMarkInfo();
    tagged = Boolean(mark && mark.Marked);
  } catch {
    // older files: no MarkInfo
  }
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const [x0, y0, x1, y1] = page.view;
    const pageW = x1 - x0;
    const pageH = y1 - y0;
    const opList = await page.getOperatorList();
    const content = await page.getTextContent();
    const fontNames = {};
    const type3Fonts = new Set();
    const runs = [];
    for (const it of content.items) {
      if (typeof it.str !== "string") continue;
      if (!(it.fontName in fontNames)) {
        let name = it.fontName;
        try {
          const f = page.commonObjs.get(it.fontName);
          name = (f && (f.name || f.loadedName)) || it.fontName;
          // Type 3 fonts draw their glyphs themselves (often bitmaps from old
          // TeX workflows) and frequently carry no Unicode mapping — the text
          // quality check in document.js names them as the cause.
          if (f && f.isType3Font) type3Fonts.add(it.fontName);
        } catch {
          // font object not available — keep the internal id
        }
        fontNames[it.fontName] = name;
      }
      const t = it.transform;
      const r = {
        str: it.str,
        x: t[4] - x0,
        y: t[5] - y0,
        w: it.width,
        size: Math.round(Math.hypot(t[2], t[3]) * 10) / 10,
        font: fontNames[it.fontName],
      };
      if (type3Fonts.has(it.fontName)) r.type3 = true;
      runs.push(r);
    }
    pages.push({ position: p - 1, pageW, pageH, runs, graphics: graphicsFromOperators(opList, pdfjs.OPS, pageW, pageH) });
    page.cleanup();
  }
  let pageLabels = null;
  try {
    pageLabels = await doc.getPageLabels(); // printed page numbers, if the PDF defines them
  } catch {
    // not defined
  }
  return { pages, tagged, pageLabels, handle: doc };
}

// Frees a document opened by readPdf (the method moved between pdf.js
// versions: PDFDocumentProxy.destroy or its loading task's destroy).
async function closePdf(handle) {
  if (!handle) return;
  if (typeof handle.destroy === "function") return handle.destroy();
  if (handle.loadingTask && typeof handle.loadingTask.destroy === "function") return handle.loadingTask.destroy();
  if (typeof handle.cleanup === "function") return handle.cleanup();
}

// PNG of a page (box = null) or a region of it (box in PDF coordinates,
// origin bottom-left), at most maxPx wide/high.
async function renderRegion(handle, position, box = null, { maxPx = 1400, margin = 8 } = {}) {
  const { createCanvas } = await loadCanvas();
  const page = await handle.getPage(position + 1);
  const [, , pw, ph] = page.view;
  const region = box ? [Math.max(0, box[0] - margin), Math.max(0, box[1] - margin), Math.min(pw, box[2] + margin), Math.min(ph, box[3] + margin)] : [0, 0, pw, ph];
  const rw = region[2] - region[0];
  const rh = region[3] - region[1];
  const scale = Math.max(1, Math.min(4, maxPx / Math.max(rw, rh)));
  const viewport = page.getViewport({ scale });
  const cc = handle.canvasFactory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  try {
    await page.render({ canvasContext: cc.context, viewport }).promise;
  } catch {
    await page.render({ canvas: cc.canvas, viewport }).promise;
  }
  const [vx0, vy0] = viewport.convertToViewportPoint(region[0], region[3]);
  const [vx1, vy1] = viewport.convertToViewportPoint(region[2], region[1]);
  const w = Math.max(1, Math.round(vx1 - vx0));
  const h = Math.max(1, Math.round(vy1 - vy0));
  const out = createCanvas(w, h);
  out.getContext("2d").drawImage(cc.canvas, Math.round(vx0), Math.round(vy0), w, h, 0, 0, w, h);
  page.cleanup();
  return { png: out.toBuffer("image/png"), width: w, height: h };
}

// ---------------------------------------------------------------------------
// HTML (Zotero snapshots; synced snapshots can be ZIP archives)
// ---------------------------------------------------------------------------

const isZip = (b) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;

// Minimal ZIP reader (central directory; stored/deflated entries) — enough
// for Zotero's snapshot archives. Returns { name: Buffer }.
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a readable ZIP archive");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("broken ZIP directory");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(local + 26);
    const lExtraLen = buf.readUInt16LE(local + 28);
    const start = local + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + csize);
    if (method === 0) files[name] = Buffer.from(data);
    else if (method === 8) files[name] = inflateRawSync(data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

// The HTML text of a snapshot file (plain HTML or Zotero's ZIP).
function snapshotHtml(bytes, filename) {
  if (!isZip(bytes)) return bytes.toString("utf8");
  const files = unzip(bytes);
  const names = Object.keys(files);
  const main = names.find((n) => n === filename) || names.find((n) => /\.x?html?$/i.test(n));
  if (!main) throw new Error("no HTML file inside the snapshot archive");
  return files[main].toString("utf8");
}

// An HTML snapshot parsed into a tree (parse5, loaded on first use).
async function parseHtml(html) {
  let parse5;
  try {
    parse5 = await import("parse5");
  } catch (e) {
    throw new Error(`HTML support isn't installed (parse5): ${e.message}. Re-run the installer.`);
  }
  return parse5.parse(html);
}

export { closePdf, graphicsFromOperators, mergeBoxes, openPdfDocument, readPdf, renderRegion, unzip, isZip, snapshotHtml, parseHtml, loadPdfjs };
