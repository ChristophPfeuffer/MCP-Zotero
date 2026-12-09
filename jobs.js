// Assessment jobs: the text-layer assessment of many PDF attachments as a
// background job inside the MCP, so the model can start it, watch it and
// decide where needed. One unit per PDF attachment: read the file, analyse
// it, then write the result to Zotero (tags and, with a finding, a note).
//
// Overview (each point is explained where the code does it):
// - Stages: load → buffer → worker → follow-up. Workers (worker threads,
//   assess-worker.js) only analyse; the main thread does all I/O.
// - Two separate limits: the number of workers (at most the machine's
//   physical cores) and the Zotero requests (at most 4 at once, for all jobs
//   together).
// - No "in progress" tag: an attachment keeps its last complete assessment
//   until the new one is written; the note is written first, the tags last;
//   an unchanged result writes nothing.
// - A job is a file (CACHE_DIR/jobs/<id>.json). After a restart it shows as
//   'interrupted' and 'resume' goes on; units are idempotent, so a unit cut
//   off mid-way simply runs again.
// - Writing runs need code that is in git (build.commit) and ZOTERO_WRITE;
//   dry runs always work and write nothing.
// - Attachments assessed by another build wait for the user's decision
//   ('keep' or 'rerun'); attachments assessed by this build are skipped
//   ('current') unless the job asks for a recheck or the file changed.
// - Never from a cache: every unit reads the file and analyses it afresh.

import { Worker } from "node:worker_threads";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { assessment } from "./assess.js";
import { indexAssessment } from "./document.js";

// Decision: at most 4 Zotero requests at once — for all jobs of this MCP
//   together, preparing included. Every Zotero request of a job (download,
//   full-text index, reading and writing notes and tags) takes one of these
//   slots; reading a file from Zotero's local storage is not a request.
// Why: Zotero's rule for API clients — "Clients should also generally make no
//   more than 4 concurrent requests" (Web API v3, Basics, "Rate Limiting",
//   https://www.zotero.org/support/dev/web_api/v3/basics). It is a rule kept,
//   not a measured value.
// Alternatives: (a) as many requests as workers — more workers would mean
//   more requests than Zotero asks for; (b) a slot pool per job — two jobs at
//   once would make 8.
const ZOTERO_MAX_CONCURRENT_REQUESTS = 4;

// Decision: the worker count is limited to the machine's physical cores
//   (logical cores when the physical ones can't be found out); a higher value
//   is refused with a message, not cut down silently.
// Why: each worker analyses one PDF at a time on one core (pdf.js is
//   single-threaded, the analysis is CPU-bound: workers ~90 % busy). Two
//   hyper-threads share one core's arithmetic units, so a second worker on
//   the same core adds little — on the Alienware (8 physical / 16 logical
//   cores, 100 DarTwin PDFs, 2026-11-30) 12 workers were slower than 8. That
//   is one example, not a general figure.
// Alternatives: (a) a fixed maximum (e.g. 4) — wrong for both small and big
//   machines; (b) no limit — more workers than cores only share cores and
//   cost memory; (c) logical cores — see Why.
// The default when ZOTERO_CONCURRENCY is missing (the installer normally sets
// it, see install.js automaticConcurrency): 2, never more than the limit.
const DEFAULT_CONCURRENCY = 2;

// Decision: job files of finished jobs ('done', 'cancelled', 'failed') are
//   removed this many days after they finished, checked whenever a job
//   starts; interrupted jobs and jobs waiting for a decision are kept until
//   they are resumed or decided.
// Why: the job file is needed for status and resume, but not forever; the
//   cache folder should stay small. A week leaves time to look at a result.
// Alternatives: (a) keep everything — the folder only grows; (b) delete when
//   the job ends — status of a finished job would be gone at once.
const JOB_RETENTION_DAYS = 7;

// How often a running job saves its file at most (it also saves at the start
// and at the end).
// Decision: analysis results are not saved locally; after an abort, units
//   that were analysed but not yet written are analysed again on resume.
// Why: what an abort can lose is small — the follow-up queue held at most 5
//   PDFs (100 DarTwin PDFs, 1–8 workers, dry run, 2026-11-30), under a
//   second of analysis; what is inside the workers is lost either way. Zotero
//   (the tags) decides what counts as assessed, not a local file.
// Alternatives: (a) append each result to a results file and reuse it on
//   resume when MD5 and analysis fingerprint still match — a few ms per PDF,
//   but one more file to keep consistent and clean up, for under a second.
const SAVE_EVERY_MS = 2000;

// The MCP's own tags: MCP-build:<commit> names the build that assessed the
// attachment; text:<value> the result. 'assessing' is listed so that such tags
// written by early builds count as the MCP's own and are replaced.
const BUILD_TAG = /^MCP-build:([0-9a-f]{7,40})$/;
const TEXT_TAG = /^text:(plausible|ocr|repaired|image-only|garbled|assessing|no-file|error)$/;

// Checks the MCP's existing note against the attachment's tags: the note's
// marker must name the build of the MCP-build tag and the attachment's
// current MD5. marker: {commit, md5} or null. Returns what doesn't match
// ({tags} | {build: {note, tags}} | {md5: {note, file}}), or null — also when
// there is no note yet. A mismatch means an earlier run stopped between note
// and tags, or the file was replaced since.
function noteMismatch(marker, { build, md5 }) {
  if (!marker) return null;
  const out = {};
  if (!build) out.tags = "no MCP-build tag, but a note of the MCP";
  else if (marker.commit !== build) out.build = { note: marker.commit || null, tags: build };
  if (md5 && marker.md5 && marker.md5 !== md5) out.md5 = { note: marker.md5, file: md5 };
  return Object.keys(out).length ? out : null;
}

// The most workers this machine runs: {max, basis} — its physical cores, or
// its logical cores when those can't be found out. basis is the wording used
// in messages.
function workerLimit(physical = physicalCores(), logical = availableParallelism()) {
  return physical ? { max: physical, basis: "physical cores" } : { max: Math.max(1, logical), basis: "logical cores (the physical ones could not be found out)" };
}

// Validates a job's worker count: a whole number from 1 to the machine's
// limit. Returns the number; throws with an explanation otherwise.
function checkConcurrency(n, limit = workerLimit()) {
  const v = Number(n);
  if (!Number.isInteger(v) || v < 1) throw new Error(`concurrency must be a whole number of at least 1 (got ${JSON.stringify(n)}).`);
  if (v > limit.max) throw new Error(`concurrency ${v} is more than this machine's ${limit.max} ${limit.basis}: each worker analyses on one core, more workers only share cores. Use at most ${limit.max}.`);
  return v;
}

// The default worker count from ZOTERO_CONCURRENCY: {value, note}. A value
// that is missing, not a whole number ≥ 1 or above the machine's limit
// doesn't stop the MCP: the job uses DEFAULT_CONCURRENCY (at most the limit)
// or the limit, and note says so (it goes into the job's notes).
function defaultConcurrencyFrom(env, limit = workerLimit()) {
  const fallback = Math.min(DEFAULT_CONCURRENCY, limit.max);
  if (env === undefined || env === null || env === "") return { value: fallback, note: `ZOTERO_CONCURRENCY is not set (manual install?) — using ${fallback} workers.` };
  const v = Number(env);
  if (!Number.isInteger(v) || v < 1) return { value: fallback, note: `ZOTERO_CONCURRENCY=${JSON.stringify(env)} is not a whole number of at least 1 — using ${fallback} workers.` };
  if (v > limit.max) return { value: limit.max, note: `ZOTERO_CONCURRENCY=${v} is more than this machine's ${limit.max} ${limit.basis} — using ${limit.max} workers.` };
  return { value: v, note: null };
}

// Counts the physical cores in a Linux /proc/cpuinfo text: the distinct
// (physical id, core id) pairs. null when there are none.
function countFromCpuinfo(text) {
  const pairs = new Set();
  let phys = "0";
  for (const line of String(text).split("\n")) {
    const m = line.match(/^(physical id|core id)\s*:\s*(\d+)/);
    if (!m) continue;
    if (m[1] === "physical id") phys = m[2];
    else pairs.add(`${phys}:${m[2]}`);
  }
  return pairs.size || null;
}

// Asks the operating system for the machine's physical CPU cores — Node only
// reports logical ones (os.availableParallelism(); with hyper-threading twice
// the physical ones):
//   Windows: Win32_Processor.NumberOfCores, summed over all CPUs (PowerShell)
//   macOS:   sysctl -n hw.physicalcpu (on Apple Silicon: performance and
//            efficiency cores together)
//   Linux:   /proc/cpuinfo (countFromCpuinfo)
// Returns a positive whole number, or null when it can't be found out.
// platform, run(cmd, args) → stdout and readFile(path) → text are
// replaceable (tests).
function detectPhysicalCores({ platform = process.platform, run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 10000, windowsHide: true }), readFile = (p) => readFileSync(p, "utf8") } = {}) {
  const positive = (out) => {
    const n = Number(String(out).trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  try {
    if (platform === "win32") return positive(run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum"]));
    if (platform === "darwin") return positive(run("sysctl", ["-n", "hw.physicalcpu"]));
    if (platform === "linux") return countFromCpuinfo(readFile("/proc/cpuinfo"));
  } catch {
    // not found out: null below
  }
  return null;
}

// The machine's physical cores (detectPhysicalCores), asked once per process:
// the hardware doesn't change while the MCP runs.
let physicalCoresMemo;
function physicalCores() {
  if (physicalCoresMemo === undefined) physicalCoresMemo = detectPhysicalCores();
  return physicalCoresMemo;
}

// A limiter: run(fn) calls fn when fewer than max calls are running, else it
// waits; waiting calls go first come, first served. Returns fn's result (or
// throws its error); a finished call — also a failed one — frees its place.
function createLimiter(max) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active < max && waiting.length) {
      active++;
      waiting.shift()();
    }
  };
  async function run(fn) {
    await new Promise((resolve) => {
      waiting.push(resolve);
      next();
    });
    try {
      return await fn();
    } finally {
      active--;
      next();
    }
  }
  return { run };
}

// The MCP's own tags on an attachment: {build: commit | null, values: the
// text: values}. tags: Zotero's [{tag}] list.
function previousAssessment(tags) {
  const build = (tags || []).map((t) => String(t.tag).match(BUILD_TAG)).find(Boolean);
  const values = (tags || []).map((t) => String(t.tag).match(TEXT_TAG)).filter(Boolean).map((m) => m[1]);
  return { build: build ? build[1] : null, values };
}

// The job manager. Returns {start, status, list, resume, cancel, decide,
// settled}.
//   dir: the cache folder (job files go to dir/jobs)
//   concurrency: ZOTERO_CONCURRENCY (the default worker count)
//   cores / logicalCores: the machine's physical and logical cores (the
//     worker limit); retentionDays: see JOB_RETENTION_DAYS
//   workerUrl: the worker module; now: the clock (both replaceable for tests)
//   deps:
//     listAttachments(input, zotero) → {attachments: [{key, library, data}],
//       markers: Map attachment key → marker of the MCP's note} — or just the
//       attachments (then no notes are known); data with parentItem, md5,
//       filename, tags, title
//     getFile(att, zotero) → {bytes, source: 'local' | 'download'} or
//       {unavailable: reason}; zotero(fn) runs fn in one of the Zotero slots
//       (getFile wraps its download in it; a local read needs none)
//     getIndex(att) → Zotero's full-text index text, or null
//     writer: the zotero-write.js writer (writing runs)
//     build: {commit | null, reason?}; fingerprint: () → Promise<analysis hash>
function createJobManager({ dir, deps, concurrency = process.env.ZOTERO_CONCURRENCY, cores = physicalCores, logicalCores = availableParallelism, retentionDays = JOB_RETENTION_DAYS, workerUrl = new URL("./assess-worker.js", import.meta.url), now = () => new Date() }) {
  const jobsDir = join(dir, "jobs");
  const live = new Map(); // id → {job, cancel, done: Promise, wake?: () => void}
  // the Zotero slots: one pool for all jobs of this manager (see
  // ZOTERO_MAX_CONCURRENT_REQUESTS)
  const slots = createLimiter(ZOTERO_MAX_CONCURRENT_REQUESTS);
  const zotero = (fn) => slots.run(fn);
  const limit = () => workerLimit(cores(), logicalCores());

  // Removes the files of finished jobs older than retentionDays and
  // temporary files a crash left behind (see JOB_RETENTION_DAYS). Running
  // jobs and files that can't be read are left alone. Returns how many job
  // files were removed.
  function cleanup() {
    if (!existsSync(jobsDir)) return 0;
    const cutoff = now().getTime() - retentionDays * 24 * 3600 * 1000;
    let removed = 0;
    for (const name of readdirSync(jobsDir)) {
      const path = join(jobsDir, name);
      try {
        if (name.endsWith(".tmp")) {
          if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
          continue;
        }
        if (!name.endsWith(".json")) continue;
        const id = name.slice(0, -5);
        if (live.has(id)) continue;
        const j = JSON.parse(readFileSync(path, "utf8"));
        const at = Date.parse(j.finished || j.created || "");
        if (["done", "cancelled", "failed"].includes(j.state) && Number.isFinite(at) && at < cutoff) {
          unlinkSync(path);
          removed++;
        }
      } catch {
        // a file that can't be read is left alone
      }
    }
    return removed;
  }

  // Saves a job atomically (temporary file, then rename) and loads one; a job
  // that was running when the MCP stopped loads as 'interrupted', its running
  // units as 'pending'.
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
    if (["preparing", "running"].includes(job.state)) {
      job.state = "interrupted";
      for (const u of job.units) if (u.state === "running") u.state = "pending";
    }
    return job;
  }

  // The job as the model sees it: state, counts per unit state, classes,
  // time and memory, worker count and limit, and whatever needs attention
  // (decisions, failures, PDFs without parent or file, changed files,
  // mismatching or edited notes). detail: every unit too.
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
      physicalCores: job.physicalCores ?? null,
      maxConcurrency: job.maxConcurrency ?? null,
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

  // Runs a prepared job to its end: decides which units run, starts the
  // workers and drives the stages. entry: the job's live entry (cancel flag,
  // wake).
  async function run(job, entry) {
    const persisted = { at: 0 };
    const persist = (force = false) => {
      if (force || Date.now() - persisted.at > SAVE_EVERY_MS) {
        save(job);
        persisted.at = Date.now();
      }
    };
    // Peak memory: sampled at the start, every 250 ms and at the end, before
    // the workers are terminated (worker threads count towards the process's
    // RSS) — so a job shorter than one interval reports it too.
    const sample = () => (job.peakRssMB = Math.max(job.peakRssMB || 0, Math.round(process.memoryUsage().rss / 2 ** 20)));
    sample();
    const sampler = setInterval(sample, 250);
    const workers = [];
    try {
      job.state = "running";
      job.started ||= now().toISOString();
      job.startedMs = Date.now() - (job.elapsedBeforeMs || 0);
      persist(true);
      const current = job.build.commit || "uncommitted";
      // Which units run now. Assessed by this very build: skipped ('current'),
      // because the analysis is deterministic — unless the job asks for a
      // recheck or the file changed (the MCP's note names the MD5 of the file
      // it was written for; PDFs without a finding have no note, there only a
      // recheck sees a replaced file). Assessed by another build: in a
      // writing run it waits for the user's decision ('keep' / 'rerun').
      const runnable = [];
      for (const u of job.units) {
        if (!["pending", "needs-decision"].includes(u.state)) continue;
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
      const n = Math.min(job.concurrency, runnable.length || 1);
      const queue = [...runnable];

      // The workers: each gets one PDF at a time (the bytes are moved, not
      // copied) and answers with the analysis input or the error.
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
      const writer = deps.writer;
      // A unit that failed: its error, and in a writing run the tag text:error.
      const fail = async (u, e) => {
        u.state = "failed";
        u.error = String((e && e.message) || e).split("\n")[0].slice(0, 300);
        if (!job.dryRun) await zotero(() => writer.setTextTags(library, [{ key: u.key, values: ["error"] }])).catch(() => {});
      };

      // Decision: three stages running side by side — load (the file; a
      //   Zotero slot only for a download) → buffer → worker (analysis, no
      //   Zotero) → follow-up (index, note, tags; Zotero slots). The buffer
      //   holds at most n PDFs (loaded or loading); a worker never waits for
      //   the follow-up, it hands its result on and takes the next PDF.
      // Why: the files are what costs memory, so only they are bounded; the
      //   results are small (about 1 KB per paper, 10 KB per 200-page book,
      //   measured on DarTwin 2026-11-30), so the follow-up queue needs no
      //   bound. With the worker waiting for the follow-up, 1 worker was busy
      //   only 42 % of the time (100 PDFs: 93.5 s; without waiting 43.2 s).
      // Alternatives: (a) two phases, first download everything, then
      //   analyse — every file held at once, and an abort in between is
      //   harder to resume; (b) each worker loading its own file and doing its
      //   own follow-up — the Zotero requests then grow with the workers;
      //   (c) bounding the follow-up queue too — workers wait for Zotero.
      // Every change wakes all waiting loops; each checks its own condition.
      const buffer = []; // [{u, bytes}] loaded, waiting for a worker
      let loading = 0;
      let loaderDone = false;
      let waiters = [];
      const changed = () => {
        const w = waiters;
        waiters = [];
        for (const r of w) r();
      };
      const nextChange = () => new Promise((r) => waiters.push(r));
      entry.wake = changed; // cancel() wakes the loops

      // Loads one unit's file into the buffer — or ends the unit (no parent,
      // no file, error).
      const load = async (u) => {
        const att = { key: u.key, library, data: u.data };
        try {
          if (!u.parentKey) {
            u.state = "no-parent";
            return;
          }
          const f = await deps.getFile(att, zotero);
          if (f.unavailable) {
            u.state = "no-file";
            u.error = f.unavailable;
            if (!job.dryRun) await zotero(() => writer.setTextTags(library, [{ key: u.key, values: ["no-file"] }]));
            return;
          }
          u.file = f.source;
          buffer.push({ u, bytes: new Uint8Array(f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength)) });
        } catch (e) {
          await fail(u, e);
        } finally {
          loading--;
          persist();
          changed();
        }
      };
      // The loader: starts loads while there is room in the buffer.
      const loader = (async () => {
        const loads = [];
        while (queue.length && !entry.cancel) {
          if (loading + buffer.length >= n) {
            await nextChange();
            continue;
          }
          const u = queue.shift();
          u.state = "running";
          loading++;
          loads.push(load(u));
        }
        await Promise.all(loads);
        loaderDone = true;
        changed();
      })();

      // The follow-up of one analysed unit: Zotero's index (for the index
      // verdict), the assessment, the check of the MCP's existing note (as
      // found while preparing the job — no request of its own), then in a
      // writing run the note first and the tags last (the tags say the unit
      // is complete); a dry run records what it would write.
      const followUp = async (u, res) => {
        const att = { key: u.key, library, data: u.data };
        try {
          if (!res.ok) throw new Error(res.error);
          const input = res.input;
          const idx = await zotero(() => deps.getIndex(att)).catch(() => null);
          input.documentAssessment = { ...input.documentAssessment, index: indexAssessment(idx) };
          const a = assessment(input, { attachmentKey: u.key });
          u.values = a.values;
          u.finding = a.finding;
          const mismatch = noteMismatch(u.priorNote, { build: u.oldBuild, md5: u.data.md5 });
          if (mismatch) u.noteMismatch = { note: u.priorNote.key, ...mismatch };
          if (!job.dryRun) {
            const marker = { attachmentKey: u.key, md5: u.data.md5 || null, analysis: fingerprint };
            u.note = await zotero(() => (a.finding ? writer.upsertNote(library, u.parentKey, marker, a.content) : writer.removeNote(library, u.parentKey, u.key)));
            const t = await zotero(() => writer.setTextTags(library, [{ key: u.key, values: a.values }]));
            if (t.failed.length) throw new Error(`writing the tags failed: ${t.failed[0].code} ${t.failed[0].message}`);
            if (t.unchanged.length) u.tags = "unchanged";
          } else {
            u.wouldWrite = { tags: a.values, note: a.finding ? a.content : null };
          }
          u.state = "done";
        } catch (e) {
          await fail(u, e);
        } finally {
          persist();
        }
      };
      // A worker's loop: next PDF from the buffer, analyse, hand on.
      const followUps = [];
      const work = async (w) => {
        for (;;) {
          if (entry.cancel) return;
          if (!buffer.length) {
            if (loaderDone) return;
            await nextChange();
            continue;
          }
          const { u, bytes } = buffer.shift();
          changed(); // room for the loader
          const res = await analyse(w, bytes);
          u.ms = res.ms;
          followUps.push(followUp(u, res));
        }
      };
      await Promise.all(workers.map(work));
      await loader;
      await Promise.all(followUps);
      // cancelled: PDFs loaded but not analysed go back to 'pending'
      for (const { u } of buffer.splice(0)) u.state = "pending";
      job.finishedMs = Date.now();
      job.finished = now().toISOString();
      job.state = entry.cancel ? "cancelled" : job.units.some((u) => u.state === "needs-decision") ? "needs-decision" : "done";
    } catch (e) {
      job.state = "failed";
      job.error = String((e && e.message) || e).split("\n")[0];
    } finally {
      clearInterval(sampler);
      sample();
      await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
      job.elapsedBeforeMs = (job.finishedMs || Date.now()) - job.startedMs;
      save(job);
      live.delete(job.id);
    }
  }

  // Registers a job as live and runs it in the background.
  function launch(job) {
    const entry = { job, cancel: false };
    live.set(job.id, entry);
    entry.done = run(job, entry);
    return entry;
  }

  // Starts a job and returns at once with its summary; listing the input and
  // the analysis fingerprint take seconds and run in the background too.
  // input: {library: {type, id}, itemKeys?, collection? (a key or keys), tag?, all?}.
  // Options: dryRun (default true), concurrency (checked against the
  // machine's limit), recheck. Finished old job files are cleaned up first.
  async function start(input, { dryRun = true, concurrency: c, recheck = false } = {}) {
    const build = deps.build;
    if (!dryRun) {
      if (!build.commit) throw new Error(`Writing runs need code that is in git: ${build.reason || "no commit known"}. Commit (and install) the code, or start a dry run (dryRun: true).`);
      await deps.writer.checkWriteAccess(input.library);
    }
    const lim = limit();
    const concurrencyChosen = c ? checkConcurrency(c, lim) : null;
    const { value: defaultConcurrency, note: concurrencyNote } = defaultConcurrencyFrom(concurrency, lim);
    const removed = cleanup();
    const id = `${now().toISOString().slice(0, 10)}-${randomBytes(3).toString("hex")}`;
    const job = {
      id,
      created: now().toISOString(),
      input,
      library: input.library,
      dryRun,
      concurrency: concurrencyChosen || defaultConcurrency,
      physicalCores: cores(),
      maxConcurrency: lim.max,
      recheck: Boolean(recheck),
      build: { commit: build.commit || null, ...(build.commit ? {} : { reason: build.reason || null }) },
      analysis: null,
      decisions: {},
      notes: [...(concurrencyNote && !c ? [concurrencyNote] : []), ...(removed ? [`Removed the files of ${removed} finished job(s) older than ${retentionDays} days.`] : [])],
      state: "preparing",
      units: [],
    };
    save(job);
    const entry = { job, cancel: false };
    live.set(job.id, entry);
    entry.done = (async () => {
      try {
        job.analysis = await deps.fingerprint();
        const listed = await deps.listAttachments(input, zotero);
        const attachments = Array.isArray(listed) ? listed : listed.attachments;
        const notes = (!Array.isArray(listed) && listed.markers) || new Map();
        job.units = attachments.map((a) => {
          const prev = previousAssessment(a.data.tags);
          const note = notes.get(a.key);
          return { key: a.key, parentKey: a.data.parentItem || null, title: a.data.title || null, data: { md5: a.data.md5 || null, filename: a.data.filename || null, parentItem: a.data.parentItem || null }, oldBuild: prev.build, oldValues: prev.values, noteMd5: (note && note.md5) || null, priorNote: note ? { key: note.noteKey || null, commit: note.commit || null, md5: note.md5 || null } : null, state: "pending" };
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

  // A job's summary (see summary).
  function status(id, opts) {
    return summary(load(id), opts);
  }

  // All jobs that still have a file, newest first.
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

  // Goes on with a job's open and failed units. A writing run only resumes
  // with the build it was started with (note and tags must name one build).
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

  // Cancels a running job: running units finish, no new ones start.
  function cancel(id) {
    const entry = live.get(id);
    if (!entry) return summary(load(id));
    entry.cancel = true;
    if (entry.wake) entry.wake();
    return { ...summary(entry.job), note: "Cancelling: running units finish, no new ones start." };
  }

  // Records the user's decisions for attachments assessed by another build —
  // {<old build>: 'keep' | 'rerun'} or {all: 'keep' | 'rerun'} — and resumes.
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

  // For tests: resolves when a job's background work is done.
  const settled = (id) => (live.get(id) ? live.get(id).done : Promise.resolve());

  return { start, status, list, resume, cancel, decide, settled };
}

export { createJobManager, previousAssessment, noteMismatch, checkConcurrency, defaultConcurrencyFrom, workerLimit, createLimiter, physicalCores, detectPhysicalCores, countFromCpuinfo, DEFAULT_CONCURRENCY, JOB_RETENTION_DAYS, ZOTERO_MAX_CONCURRENT_REQUESTS };
