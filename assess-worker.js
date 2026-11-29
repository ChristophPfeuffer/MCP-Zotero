// Worker thread of the assessment jobs: analyses one PDF at a time (pdf.js is
// CPU-bound and single-threaded, so the pool runs several of these). Gets the
// file's bytes, sends back what the assessment needs (assess.js) — or the
// error.

import { parentPort } from "node:worker_threads";
import { readPdf, closePdf } from "./pdf-engine.js";
import { buildPdfDocument } from "./document.js";
import { assessmentInput } from "./assess.js";

parentPort.on("message", async ({ id, bytes }) => {
  const t0 = performance.now();
  try {
    const r = await readPdf(Buffer.from(bytes));
    const doc = buildPdfDocument(r.pages, { tagged: r.tagged, pageLabels: r.pageLabels });
    await closePdf(r.handle).catch(() => {});
    parentPort.postMessage({ id, ok: true, ms: Math.round(performance.now() - t0), input: assessmentInput(doc) });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, ms: Math.round(performance.now() - t0), error: String((e && e.message) || e).split("\n")[0].slice(0, 300) });
  }
});
parentPort.postMessage({ ready: true });
