// Assessment jobs: the text-layer assessment of many PDF attachments, one
// unit per attachment (read the file, analyse it, write tags and note), run
// in the background inside the MCP so the model can start and watch it.
//
// - No "in progress" tag: an attachment keeps its last complete assessment
//   until the new one is written (note first, tags last); an unchanged
//   result writes nothing.
// - A job is persisted (CACHE_DIR/jobs/<id>.json) after every unit: after a
//   restart of Claude Desktop it shows as 'interrupted' and 'resume' goes on
//   where it stopped (a unit cut off mid-way runs again — units are
//   idempotent: an unchanged result writes nothing).
// - The analysis runs in a pool of worker threads (assess-worker.js); the
//   main thread does the I/O. The pool size is ZOTERO_CONCURRENCY (set by
//   the installer; default 2, at most 4).
// - Writing runs need code from git (build.commit) and ZOTERO_WRITE=true;
//   dry runs work always and write nothing.
// - An attachment assessed by another build (its MCP-build tag) is not
//   decided by the job: it waits in 'needs-decision' until the user says
//   'keep' (old result stays) or 'rerun' for that build. The other units go on.
// - Never from a cache: every unit reads the file and analyses it afresh.
//   An attachment already assessed by the running build (its MCP-build tag)
//   is skipped ('current') unless the job is started with recheck.

import { Worker } from "node:worker_threads";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { assessment } from "./assess.js";
import { indexAssessment } from "./document.js";

const MAX_CONCURRENCY = 4;
const DEFAULT_CONCURRENCY = 2;
const SAVE_EVERY_MS = 2000;
const BUILD_TAG = /^MCP-build:([0-9a-f]{7,40})$/;
const TEXT_TAG = /^text:(plausible|ocr|repaired|image-only|garbled|assessing|no-file|error)$/;

// The MCP's note against the attachment's tags: the note's marker must name
// the build of the MCP-build tag and the attachment's current MD5. Returns
// what doesn't match, or null (also when there is no note or no tags yet).
function noteMismatch(marker, { build, md5 }) {
  if (!marker) return null;
  const out = {};
  if (!build) out.tags = "no MCP-build tag, but a note of the MCP";
  else if (marker.commit !== build) out.build = { note: marker.commit || null, tags: build };
  if (md5 && marker.md5 && marker.md5 !== md5) out.md5 = { note: marker.md5, file: md5 };
  return Object.keys(out).length ? out : null;
}

const clampConcurrency =(n) => Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(Number(n)) || DEFAULT_CONCURRENCY));

// The MCP's own tags on an attachment: which build assessed it, which values.
function previousAssessment(tags) {
  const build = (tags || []).map((t) => String(t.tag).match(BUILD_TAG)).find(Boolean);
  const values = (tags || []).map((t) => String(t.tag).match(TEXT_TAG)).filter(Boolean).map((m) => m[1]);
  return { build: build ? build[1] : null, values };
}

// deps:
//   listAttachments(input) → [{key, library: {type, id}, data}] (PDF attachments; data with
//     parentItem, md5, filename, tags, title)
//   getFile(att) → {bytes, source: 'local'|'download'} or {unavailable: reason}
//   getIndex(att) → Zotero's index text or null
//   writer: zotero-write.js writer (for writing runs)
//   build: {commit|null, reason?}   fingerprint: () => Promise<analysis hash>
function createJobManager({ dir, deps, concurrency = process.env.ZOTERO_CONCURRENCY, workerUrl = new URL("./assess-worker.js", import.meta.url), now = () => new Date() }) {
  const jobsDir = join(dir, "jobs");
  const live = new Map(); // id → {job, cancel: bool, done: Promise}
  const defaultConcurrency = clampConcurrency(concurrency);
  const concurrencyNote = concurrency ? null : `ZOTERO_CONCURRENCY is not set (manual install?) — using ${DEFAULT_CONCURRENCY} workers.`;

  const file = (id) => join(jobsDir, `${id}.json`);
  function save(job) {
    mkdirSync(jobsDir, { recursive: true });
    const tmp = `${file(job.id)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(job));
    renameSync(tmp, file(job.id));
  }
  function load(id) {
    if (!/^[a-z0-9-]+$/i.test(String(id))) throw new Error(`Invalid job id '${id}'.`);
    if (live.has(id)) return live.get(id).job;
    if (!existsSync(file(id))) throw new Error(`No assessment job '${id}'.`);
    const job = JSON.parse(readFileSync(file(id), "utf8"));
    // a job that was running when the MCP stopped
    if (["preparing", "running"].includes(job.state)) {
      job.state = "interrupted";
      for (const u of job.units) if (u.state === "running") u.state = "pending";
    }
    return job;
  }

  // --- summary for the model --------------------------------------------------
  function summary(job, { detail = false } = {}) {
    const counts = {};
    const classes = {};
    const decisions = {};
    for (const u of job.units) {
      counts[u.state] = (counts[u.state] || 0) + 1;
      if (u.values) classes[u.values.join("+")] = (classes[u.values.join("+")] || 0) + 1;
      if (u.state === "needs-decision") decisions[u.oldBuild] = (decisions[u.oldBuild] || 0) + 1;
    }
    const ms = job.units.filter((u) => u.ms).map((u) => u.ms).sort((a, b) => a - b);
    const out = {
      jobId: job.id,
      state: job.state,
      dryRun: job.dryRun,
      build: job.build,
      analysis: job.analysis,
      concurrency: job.concurrency,
      units: job.units.length,
      counts,
      classes,
      time: {
        started: job.started || null,
        finished: job.finished || null,
        elapsedMs: job.startedMs ? (job.finishedMs || Date.now()) - job.startedMs : null,
        msPerPdf: ms.length ? { median: ms[Math.floor(ms.length / 2)], max: ms[ms.length - 1], pdfs: ms.length } : null,
        peakRssMB: job.peakRssMB || null,
      },
    };
    if (Object.keys(decisions).length) {
      out.needsDecision = {
        byOldBuild: decisions,
        ask: "These attachments were assessed by another build. Ask the user, per old build: 'keep' (the old result stays) or 'rerun' (assess again with this build), then call assessment_job with action 'decide'.",
      };
    }
    const report = (st) => job.units.filter((u) => u.state === st).slice(0, 50).map((u) => ({ key: u.key, title: u.title, ...(u.error ? { error: u.error } : {}) }));
    if (counts.failed) out.failed = report("failed");
    if (counts["no-parent"]) out.noParent = { note: "PDFs without a parent item must not exist in the library — assign them to an item; they were skipped.", items: report("no-parent") };
    if (counts["no-file"]) out.noFile = report("no-file");
    const changed = job.units.filter((u) => u.fileChanged);
    if (changed.length) out.fileChanged = { note: "The file changed since the MCP's note was written (MD5): assessed again although this build had assessed it.", items: changed.slice(0, 50).map((u) => u.key) };
    const mism = job.units.filter((u) => u.noteMismatch);
    if (mism.length) out.noteMismatch = { note: "The MCP's note didn't match the tags before this run (an earlier run stopped between note and tags, or the file changed); this run wrote both anew unless it was a dry run.", items: mism.slice(0, 50).map((u) => ({ key: u.key, ...u.noteMismatch })) };
    const edited = job.units.filter((u) => u.note && /edited/.test(u.note.action));
    if (edited.length) out.editedNotes = edited.slice(0, 50).map((u) => ({ key: u.key, parentKey: u.parentKey, ...u.note }));
    if (job.notes && job.notes.length) out.notes = job.notes;
    if (job.error) out.error = job.error;
    if (detail) out.items = job.units.map((u) => ({ key: u.key, state: u.state, values: u.values || null, finding: u.finding ?? null, file: u.file || null, ms: u.ms || null, ...(u.oldBuild ? { oldBuild: u.oldBuild } : {}), ...(u.note ? { note: u.note.action } : {}), ...(u.tags ? { tags: u.tags } : {}), ...(u.error ? { error: u.error } : {}) }));
    return out;
  }

  // --- running ------------------------------------------------------------------
  async function run(job, entry) {
    const persisted = { at: 0 };
    const persist = (force = false) => {
      if (force || Date.now() - persisted.at > SAVE_EVERY_MS) {
        save(job);
        persisted.at = Date.now();
      }
    };
    const sampler = setInterval(() => (job.peakRssMB = Math.max(job.peakRssMB || 0, Math.round(process.memoryUsage().rss / 2 ** 20))), 250);
    const workers = [];
    try {
      job.state = "running";
      job.started ||= now().toISOString();
      job.startedMs = Date.now() - (job.elapsedBeforeMs || 0);
      persist(true);
      const current = job.build.commit || "uncommitted";
      // units that may run now; the others wait for a decision
      const runnable = [];
      for (const u of job.units) {
        if (!["pending", "needs-decision"].includes(u.state)) continue;
        // assessed by this very build: the result would be the same (the
        // analysis is deterministic) — skipped, unless a recheck is asked for
        // or the file changed since: the MCP's note names the MD5 of the file
        // it was written for (only PDFs with a finding have a note; for the
        // others a replaced file is only seen with recheck)
        const fileChanged = Boolean(u.noteMd5 && u.data.md5 && u.noteMd5 !== u.data.md5);
        if (fileChanged) u.fileChanged = true;
        if (u.oldBuild && u.oldBuild === current && !job.recheck && !fileChanged) {
          u.state = "current";
          continue;
        }
        if (!job.dryRun && u.oldBuild && u.oldBuild !== current) {
          const d = job.decisions[u.oldBuild];
          if (!d) {
            u.state = "needs-decision";
            continue;
          }
          if (d === "keep") {
            u.state = "kept";
            continue;
          }
        }
        u.state = "pending";
        runnable.push(u);
      }
      persist(true);
      const library = job.library;
      // No "in progress" tag (decided 2026-11-29): an attachment keeps its
      // last complete assessment (or none = not assessed) until the new one
      // is written, and an unchanged result writes nothing. Where a run
      // stopped is in this job file ('interrupted', open units, 'resume'); a
      // unit cut off between its note and its tags shows up as a note whose
      // marker doesn't match the tags (noteMismatch, reported in the status).
      const n = Math.min(job.concurrency, runnable.length || 1);
      const queue = [...runnable];
      const pending = new Map();
      let nextId = 0;
      const analyse = (w, bytes) =>
        new Promise((resolve) => {
          const id = nextId++;
          pending.set(id, resolve);
          w.postMessage({ id, bytes }, [bytes.buffer]);
        });
      for (let i = 0; i < n; i++) {
        const w = new Worker(workerUrl);
        await new Promise((res, rej) => {
          w.once("message", (m) => (m.ready ? res() : rej(new Error("worker did not start"))));
          w.once("error", rej);
        });
        w.on("message", (m) => {
          const r = pending.get(m.id);
          if (r) {
            pending.delete(m.id);
            r(m);
          }
        });
        workers.push(w);
      }
      const fingerprint = job.analysis;
      const one = async (w, u) => {
        u.state = "running";
        const att = { key: u.key, library, data: u.data };
        try {
          if (!u.parentKey) {
            u.state = "no-parent";
            return;
          }
          const f = await deps.getFile(att);
          if (f.unavailable) {
            u.state = "no-file";
            u.error = f.unavailable;
            if (!job.dryRun) await deps.writer.setTextTags(library, [{ key: u.key, values: ["no-file"] }]);
            return;
          }
          u.file = f.source;
          const bytes = new Uint8Array(f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength));
          const res = await analyse(w, bytes);
          u.ms = res.ms;
          if (!res.ok) throw new Error(res.error);
          const input = res.input;
          const idx = await deps.getIndex(att).catch(() => null);
          input.documentAssessment = { ...input.documentAssessment, index: indexAssessment(idx) };
          const a = assessment(input, { attachmentKey: u.key });
          u.values = a.values;
          u.finding = a.finding;
          // does the MCP's existing note belong to the existing tags? (an
          // earlier run cut off between note and tags, or a changed file)
          const prior = deps.writer.inspectNote ? await deps.writer.inspectNote(library, u.parentKey, u.key).catch(() => null) : null;
          const mismatch = noteMismatch(prior && prior.marker, { build: u.oldBuild, md5: u.data.md5 });
          if (mismatch) u.noteMismatch = { note: prior.key, ...mismatch };
          if (!job.dryRun) {
            // the note first, the tags last: the tags say the unit is complete
            const marker = { attachmentKey: u.key, md5: u.data.md5 || null, analysis: fingerprint };
            u.note = a.finding ? await deps.writer.upsertNote(library, u.parentKey, marker, a.content) : await deps.writer.removeNote(library, u.parentKey, u.key);
            const t = await deps.writer.setTextTags(library, [{ key: u.key, values: a.values }]);
            if (t.failed.length) throw new Error(`writing the tags failed: ${t.failed[0].code} ${t.failed[0].message}`);
            if (t.unchanged.length) u.tags = "unchanged";
          } else {
            u.wouldWrite = { tags: a.values, note: a.finding ? a.content : null };
          }
          u.state = "done";
        } catch (e) {
          u.state = "failed";
          u.error = String((e && e.message) || e).split("\n")[0].slice(0, 300);
          if (!job.dryRun) await deps.writer.setTextTags(library, [{ key: u.key, values: ["error"] }]).catch(() => {});
        } finally {
          persist();
        }
      };
      await Promise.all(
        workers.map(async (w) => {
          while (queue.length && !entry.cancel) await one(w, queue.shift());
        })
      );
      job.finishedMs = Date.now();
      job.finished = now().toISOString();
      job.state = entry.cancel ? "cancelled" : job.units.some((u) => u.state === "needs-decision") ? "needs-decision" : "done";
    } catch (e) {
      job.state = "failed";
      job.error = String((e && e.message) || e).split("\n")[0];
    } finally {
      clearInterval(sampler);
      await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
      job.elapsedBeforeMs = (job.finishedMs || Date.now()) - job.startedMs;
      save(job);
      live.delete(job.id);
    }
  }

  function launch(job) {
    const entry = { job, cancel: false };
    live.set(job.id, entry);
    entry.done = run(job, entry);
    return entry;
  }

  // --- API ------------------------------------------------------------------------

  // Starts a job and returns at once (the work goes on in the background).
  // input: {library: {type,id}, itemKeys?, collection?, tag?, all?}
  async function start(input, { dryRun = true, concurrency: c, recheck = false } = {}) {
    const build = deps.build;
    if (!dryRun) {
      if (!build.commit) throw new Error(`Writing runs need code that is in git: ${build.reason || "no commit known"}. Commit (and install) the code, or start a dry run (dryRun: true).`);
      await deps.writer.checkWriteAccess(input.library);
    }
    const id = `${now().toISOString().slice(0, 10)}-${randomBytes(3).toString("hex")}`;
    const job = {
      id,
      created: now().toISOString(),
      input,
      library: input.library,
      dryRun,
      concurrency: c ? clampConcurrency(c) : defaultConcurrency,
      recheck: Boolean(recheck),
      build: { commit: build.commit || null, ...(build.commit ? {} : { reason: build.reason || null }) },
      analysis: null,
      decisions: {},
      notes: concurrencyNote && !c ? [concurrencyNote] : [],
      state: "preparing",
      units: [],
    };
    save(job);
    // listing the input and the fingerprint take seconds: in the background too
    const entry = { job, cancel: false };
    live.set(job.id, entry);
    entry.done = (async () => {
      try {
        job.analysis = await deps.fingerprint();
        const attachments = await deps.listAttachments(input);
        // the MCP's notes of the library at once (one request per 100), for
        // the MD5 of the file each was written for
        const notes = deps.listNoteMarkers ? await deps.listNoteMarkers(input.library) : new Map();
        job.units = attachments.map((a) => {
          const prev = previousAssessment(a.data.tags);
          const note = notes.get(a.key);
          return { key: a.key, parentKey: a.data.parentItem || null, title: a.data.title || null, data: { md5: a.data.md5 || null, filename: a.data.filename || null, parentItem: a.data.parentItem || null }, oldBuild: prev.build, oldValues: prev.values, noteMd5: (note && note.md5) || null, state: "pending" };
        });
      } catch (e) {
        job.state = "failed";
        job.error = `preparing the job: ${String((e && e.message) || e).split("\n")[0]}`;
      }
      if (job.state !== "failed" && !job.units.length) {
        job.state = "done";
        job.notes.push("No PDF attachments in the input.");
      }
      if (job.state !== "preparing") {
        save(job);
        live.delete(job.id);
        return;
      }
      if (entry.cancel) {
        job.state = "cancelled";
        save(job);
        live.delete(job.id);
        return;
      }
      await run(job, entry);
    })();
    return { ...summary(job), note: "Started: preparing the list of PDFs, then analysing in the background. Follow it with assessment_job." };
  }

  function status(id, opts) {
    return summary(load(id), opts);
  }

  function list() {
    if (!existsSync(jobsDir)) return [];
    return readdirSync(jobsDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const j = load(f.slice(0, -5));
        return { jobId: j.id, created: j.created, state: j.state, dryRun: j.dryRun, units: j.units.length };
      })
      .sort((a, b) => b.created.localeCompare(a.created));
  }

  function resume(id) {
    if (live.has(id)) return summary(live.get(id).job);
    const job = load(id);
    if (!job.dryRun && !deps.build.commit) throw new Error(`Writing runs need code that is in git: ${deps.build.reason || "no commit known"}.`);
    if (!job.dryRun && (deps.build.commit || null) !== job.build.commit) throw new Error(`This job was started with build ${job.build.commit}; the MCP now runs ${deps.build.commit}. Start a new job instead.`);
    for (const u of job.units) if (["running", "failed"].includes(u.state)) {
      u.state = "pending";
      delete u.error;
    }
    job.finishedMs = null;
    job.finished = null;
    launch(job);
    return summary(job);
  }

  function cancel(id) {
    const entry = live.get(id);
    if (!entry) return summary(load(id));
    entry.cancel = true;
    return { ...summary(entry.job), note: "Cancelling: running units finish, no new ones start." };
  }

  // decisions: {<old build>: 'keep'|'rerun'} or {all: 'keep'|'rerun'}
  function decide(id, decisions) {
    if (live.has(id)) throw new Error("The job is still running — decide once it shows 'needs-decision'.");
    const job = load(id);
    for (const [build, d] of Object.entries(decisions || {})) {
      if (!["keep", "rerun"].includes(d)) throw new Error(`Decision for '${build}' must be 'keep' or 'rerun'.`);
      if (build === "all") {
        for (const u of job.units) if (u.state === "needs-decision") job.decisions[u.oldBuild] = d;
      } else job.decisions[build] = d;
    }
    save(job);
    return resume(id);
  }

  // for tests: wait until a job's background work is done
  const settled = (id) => (live.get(id) ? live.get(id).done : Promise.resolve());

  return { start, status, list, resume, cancel, decide, settled };
}

export { createJobManager, previousAssessment, noteMismatch, clampConcurrency, DEFAULT_CONCURRENCY, MAX_CONCURRENCY };
