// Measures an assessment job from this checkout: one dry run (nothing is
// written to Zotero) per worker count, on the same item keys.
//
//   node tools/measure-assessment.mjs <keys.json> <worker counts, e.g. 1,2,4> [--local]
//
// Reads ZOTERO_API_KEY and ZOTERO_DATA_DIR from Claude Desktop's config
// (entry "zotero"). --local reads through Zotero desktop's local API (Zotero
// must be running). Each worker count runs in its own process, so the peak
// memory is that run's alone. Prints one JSON line per run: time, time per
// PDF, how busy the workers were, Zotero's index requests, preparing, peak
// memory, where the files came from (local storage or download), the classes
// found. Worker counts above the machine's physical
// cores are refused by the job (jobs.js workerLimit).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = () =>
  process.platform === "win32"
    ? join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Claude", "claude_desktop_config.json")
    : process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : join(homedir(), ".config", "Claude", "claude_desktop_config.json");

const [keysFile, counts, ...flags] = process.argv.slice(2);
if (process.env.MEASURE_CHILD) await child();
else if (!keysFile || !counts) {
  console.error("usage: node tools/measure-assessment.mjs <keys.json> <worker counts, e.g. 1,2,4> [--local]");
  process.exit(2);
} else {
  for (const n of counts.split(",").map(Number)) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), keysFile, String(n), ...flags], { env: { ...process.env, MEASURE_CHILD: "1" }, encoding: "utf8" });
    const line = (r.stdout || "").split("\n").find((l) => l.startsWith("{"));
    console.log(line || JSON.stringify({ workers: n, error: (r.stderr || "").trim().split("\n").slice(-3).join(" | ") }));
  }
}

async function child() {
  const env = JSON.parse(readFileSync(configPath(), "utf8")).mcpServers.zotero.env || {};
  process.env.ZOTERO_API_KEY = env.ZOTERO_API_KEY || "";
  if (env.ZOTERO_DATA_DIR) process.env.ZOTERO_DATA_DIR = env.ZOTERO_DATA_DIR;
  process.env.ZOTERO_LOCAL = flags.includes("--local") ? "true" : "false";
  delete process.env.ZOTERO_WRITE; // dry runs only
  const imp = (f) => import(pathToFileURL(join(REPO, f)));
  const { assessmentAttachments, assessmentFile, resolveFullText } = await imp("index.js");
  const { createJobManager } = await imp("jobs.js");
  const { createWriter } = await imp("zotero-write.js");
  const { analysisFingerprint } = await imp("analysis-fingerprint.js");
  const keys = JSON.parse(readFileSync(keysFile, "utf8"));
  const t = { index: [], list: 0 };
  const dir = mkdtempSync(join(tmpdir(), "measure-"));
  const m = createJobManager({
    dir,
    workerUrl: pathToFileURL(join(REPO, "assess-worker.js")),
    deps: {
      listAttachments: async (input, z) => {
        const a = performance.now();
        const r = await assessmentAttachments(input, z);
        t.list = performance.now() - a;
        return r;
      },
      getFile: assessmentFile,
      getIndex: async (att) => {
        const a = performance.now();
        const r = await resolveFullText(att.key, att.library.type, att.library.id);
        t.index.push(performance.now() - a);
        return r.status === "content" ? r.content : null;
      },
      writer: createWriter({ apiKey: process.env.ZOTERO_API_KEY, enabled: false }),
      build: { commit: null, reason: "measurement" },
      fingerprint: analysisFingerprint,
    },
  });
  let j;
  try {
    j = await m.start({ library: { type: "group", id: "6606399" }, itemKeys: keys }, { dryRun: true, concurrency: Number(counts) });
  } catch (e) {
    console.log(JSON.stringify({ workers: Number(counts), refused: String((e && e.message) || e) }));
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
  await m.settled(j.jobId);
  const s = m.status(j.jobId, { detail: true });
  const busy = s.items.reduce((x, u) => x + (u.ms || 0), 0);
  const sorted = t.index.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      mode: process.env.ZOTERO_LOCAL === "true" ? "local" : "web",
      workers: s.concurrency,
      physicalCores: s.physicalCores,
      state: s.state,
      counts: s.counts,
      elapsedS: s.time.elapsedMs !== null ? +(s.time.elapsedMs / 1000).toFixed(1) : null,
      workerUtilisation: s.time.elapsedMs ? +(busy / (s.time.elapsedMs * s.concurrency)).toFixed(2) : null,
      msPerPdf: s.time.msPerPdf,
      indexMedianMs: sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)]) : null,
      preparingS: +(t.list / 1000).toFixed(1),
      peakRssMB: s.time.peakRssMB,
      // where the PDFs came from: Zotero's local storage or a download
      files: s.items.reduce((acc, u) => (u.file ? { ...acc, [u.file]: (acc[u.file] || 0) + 1 } : acc), {}),
      classes: s.classes,
      ...(s.error ? { error: s.error } : {}),
    })
  );
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}
