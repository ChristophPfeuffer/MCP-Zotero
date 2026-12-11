#!/usr/bin/env node
// Installer for the Zotero MCP server (Windows and macOS). Start it with
// installWIN.cmd (Windows) or installMAC.command (macOS); they make sure a
// suitable Node.js is there first. Or run `node install.js` directly.
//
// Steps, each compared before anything is written (unchanged = untouched,
// and you're only asked when something would change):
//   1. Checks in this repo: dependencies (npm ci) and the test suite. Stops on
//      failure — nothing is installed from a repo that fails its own tests.
//      Then the Zotero plugin (zotero-plugin/): is the committed .xpi current,
//      is the plugin installed in Zotero and up to date. Only reports, never
//      stops: the MCP runs without the plugin.
//   2. Install to %LOCALAPPDATA%\zotero-mcp (macOS: ~/Library/Application
//      Support/zotero-mcp): index.js, package.json, package-lock.json, then
//      `npm ci --omit=dev` there when the dependencies changed. The repo is
//      only the source; Claude Desktop never runs files from it.
//   3. Claude Desktop entry "zotero" (backup before every write). The config
//      file used is printed first; if several exist (standard and Store
//      install), the one with the "zotero" entry is used, else you pick.
//
// Choices (install folder, node-wrapper folder, API mode and key) are asked
// on the first run and remembered: the folders via install.json in the
// install folder, mode and key in the Claude Desktop entry itself. A Web API
// entry without a key is asked for its key on every run. To change:
//   node install.js --change-locations     re-open the folder dialog
//   node install.js --change-settings      re-ask local/Web API and the key
//   NEW_API_KEY=<key> node install.js      replace the key directly
//
// Your Zotero API key is written only to your own local
// claude_desktop_config.json and masked in everything printed.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import lib from "./installer/install-lib.cjs";
import { availableParallelism, homedir, totalmem } from "node:os";
import { spawnSync } from "node:child_process";
import { codeHash, CODE_FILES } from "./zotero-write.js";
import { physicalCores } from "./jobs.js";
import { xpiData, PLUGIN_DIR } from "./tools/build-zotero-plugin.mjs";

const { out } = lib;
const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_NAME = "zotero";
const APP_FILES = ["index.js", "source.js", "sync-check.js", "document.js", "pdf-engine.js", "zotero-write.js", "analysis-fingerprint.js", "assess.js", "assess-worker.js", "jobs.js", "build-info.js", "package.json", "package-lock.json"];
const MARKER_FILE = "install.json";
const MARKER_ID = "zotero-mcp-installer";

// ---------------------------------------------------------------------------
// Pure helpers (tested in install_test.js)
// ---------------------------------------------------------------------------

// Folders remembered from an earlier run: the existing entry's index.js lives
// in a folder that holds our install.json marker.
export function rememberedLocations(existingEntry, readFile = readFileSync) {
  const indexPath = existingEntry && Array.isArray(existingEntry.args) ? existingEntry.args[0] : null;
  if (typeof indexPath !== "string" || !indexPath.endsWith("index.js")) return null;
  const targetDir = dirname(indexPath);
  try {
    const marker = JSON.parse(readFile(join(targetDir, MARKER_FILE), "utf8"));
    if (marker && marker.installedBy === MARKER_ID) {
      return { targetDir, wrapperDir: typeof marker.wrapperDir === "string" ? marker.wrapperDir : null };
    }
  } catch {
    // No marker: an older setup (e.g. run straight from a repo or vault folder).
  }
  return null;
}

// The folder the existing entry runs index.js from, if that isn't the chosen
// target — i.e. an old copy that will no longer be used.
export function oldLocation(existingEntry, targetDir) {
  const indexPath = existingEntry && Array.isArray(existingEntry.args) ? existingEntry.args[0] : null;
  if (typeof indexPath !== "string") return null;
  const dir = dirname(indexPath);
  return resolve(dir) === resolve(targetDir) ? null : dir;
}

// Mode and key from the existing entry (null if there is no entry yet).
export function existingSettings(existingEntry) {
  if (!existingEntry) return null;
  const env = (existingEntry.env && typeof existingEntry.env === "object" && existingEntry.env) || {};
  return {
    useLocal: env.ZOTERO_LOCAL === "true",
    apiKey: typeof env.ZOTERO_API_KEY === "string" ? env.ZOTERO_API_KEY : "",
  };
}

// The automatic worker count for ZOTERO_CONCURRENCY: {value, why} — why is
// the reason shown to the user.
// Decision: half the machine's physical cores (at least 1, no fixed upper
//   value), and the workers together at most a quarter of the memory at
//   WORKER_MB each. Physical cores as for the job's limit (jobs.js
//   physicalCores); unknown → the logical ones.
// Why: the job runs in the background while the machine is in use, and the
//   gain flattens out towards all cores: Alienware (8 physical cores, 100
//   DarTwin PDFs, 2026-11-30): 4 workers 13.6 s / ~1.4 GB, 8 workers 11.1 s /
//   ~2.5 GB. A worker needs about 150–300 MB.
// Alternatives: (a) a fixed 2 — too few on big machines (Alienware: 4 workers
//   are 1.4 times as fast as 2 on 20 PDFs); (b) all physical cores — little
//   gain for twice the memory, and the machine is fully busy; (c) a fixed
//   upper value (e.g. 4) — arbitrary on bigger machines; (d) logical cores −
//   1 — counts hyper-threads, see jobs.js.
const WORKER_MB = 300;
export function automaticConcurrency(physical = physicalCores(), totalBytes = totalmem(), logical = availableParallelism()) {
  const cores = physical || logical;
  const byCores = Math.max(1, Math.floor(cores / 2));
  const memoryMB = Math.round(totalBytes / 2 ** 20);
  const byMemory = Math.max(1, Math.floor(memoryMB / 4 / WORKER_MB));
  const value = Math.min(byCores, byMemory);
  const coreText = physical ? `${physical} physical cores` : `${logical} logical cores (the physical ones could not be found out)`;
  const why = value < byCores ? `limited by memory: ${(memoryMB / 1024).toFixed(0)} GB, a quarter of it at ${WORKER_MB} MB per worker` : `half of ${coreText}`;
  return { value, why };
}
// Just the automatic value.
export const defaultConcurrency = (...args) => automaticConcurrency(...args).value;

// ZOTERO_CONCURRENCY for the entry. Returns the value to write.
// Decision: the entry has no value → the automatic one, without asking; the
//   same value → nothing asked; another value → both are shown with the
//   reason, and the user chooses (Enter = automatic, "n" keeps the entry's).
// Why: the installer can't tell a value set by hand from one an earlier
//   installer wrote; asking on a difference keeps a deliberate choice and
//   still lets a machine pick up the automatic value.
// Alternatives: (a) always keep an existing value — an old default would
//   stay forever; (b) always overwrite — a deliberate value would be lost.
export async function chooseConcurrency(prompter, existingEntry, automatic = automaticConcurrency(), { log = out } = {}) {
  const current = existingEntry && existingEntry.env ? existingEntry.env.ZOTERO_CONCURRENCY : undefined;
  if (current === undefined || current === "") {
    log.debug(`ZOTERO_CONCURRENCY: ${automatic.value} (${automatic.why}).`);
    return automatic.value;
  }
  if (String(current) === String(automatic.value)) {
    log.debug(`ZOTERO_CONCURRENCY: ${current} — the same as the automatic value (${automatic.why}).`);
    return automatic.value;
  }
  log.warn(`ZOTERO_CONCURRENCY in the entry: ${current}. Automatic for this machine: ${automatic.value} (${automatic.why}).`);
  const useAutomatic = await prompter.confirm(`Use the automatic value ${automatic.value}? No = keep ${current}`);
  return useAutomatic ? automatic.value : current;
}

// The entry: other fields and env keys the user added are kept; command,
// args and the two Zotero settings are set. ZOTERO_CONCURRENCY is the value
// chooseConcurrency settled on; ZOTERO_DATA_DIR is added when missing — a
// value the user set is kept.
export function buildEntry({ existingEntry, command, targetDir, useLocal, apiKey, concurrency, dataDir }) {
  const env = { ...((existingEntry && existingEntry.env) || {}), ZOTERO_LOCAL: useLocal ? "true" : "false" };
  if (!useLocal && apiKey) env.ZOTERO_API_KEY = apiKey;
  else delete env.ZOTERO_API_KEY;
  if (concurrency !== undefined) env.ZOTERO_CONCURRENCY = String(concurrency);
  if (dataDir && env.ZOTERO_DATA_DIR === undefined) env.ZOTERO_DATA_DIR = dataDir;
  return { ...(existingEntry || {}), command, args: [join(targetDir, "index.js")], env };
}

// The server information printed at the end of every run, to copy into any
// MCP client: the transport, the client entry (mcpServers format, the API key
// replaced by a placeholder — secrets are never printed) and the command that
// prints every tool's input and output schema (index.js --list-tools).
export const API_KEY_PLACEHOLDER = "<your Zotero API key>";
export function serverInfoText(name, entry) {
  const env = { ...(entry.env || {}) };
  if (typeof env.ZOTERO_API_KEY === "string" && env.ZOTERO_API_KEY) env.ZOTERO_API_KEY = API_KEY_PLACEHOLDER;
  const quote = (s) => (/[\s"]/.test(s) ? `"${s}"` : s);
  const lines = [
    "Transport: stdio — the MCP client starts the command below and talks to it over stdin/stdout; there is no network address.",
    "Client entry (the mcpServers format of Claude Desktop, which many MCP clients read):",
    JSON.stringify({ mcpServers: { [name]: { command: entry.command, args: entry.args, env } } }, null, 2),
  ];
  if (env.ZOTERO_API_KEY === API_KEY_PLACEHOLDER) lines.push(`Replace ${API_KEY_PLACEHOLDER} with the key (https://www.zotero.org/settings/keys).`);
  lines.push("Tools with their input and output schemas (JSON, the same as MCP's tools/list):", `  ${[entry.command, ...(entry.args || []), "--list-tools"].map(quote).join(" ")}`);
  return lines.join("\n");
}

// Dependencies in the install folder need (re)installing when they're missing
// or package.json / package-lock.json changed.
// Declared dependencies missing from package-lock.json (lock not updated
// after package.json changed) — then `npm install` has to refresh the lock
// before `npm ci` can work.
export function lockOutOfSync(pkg, lock) {
  const want = pkg.dependencies || {};
  const have = (lock && lock.packages && lock.packages[""] && lock.packages[""].dependencies) || {};
  return Object.keys(want).filter((k) => have[k] !== want[k]);
}

// Do the dependencies in the install folder need (re)installing?
export function needsTargetInstall(changedFiles, targetDir, exists = existsSync) {
  return (
    changedFiles.includes("package.json") ||
    changedFiles.includes("package-lock.json") ||
    !exists(join(targetDir, "node_modules", "@modelcontextprotocol", "sdk"))
  );
}

// What install.json records about the installed build, for writing
// assessment runs (build-info.js): the git commit of this repository, the
// code hash of the program files, and program files with uncommitted changes
// (then writing runs are refused). git(args) → {status, stdout} (injectable).
export function buildRecord(repoDir, code, git = (args) => spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8", windowsHide: true })) {
  const head = git(["rev-parse", "--short", "HEAD"]);
  if (head.error || head.status !== 0) return { commit: null, code };
  const st = git(["status", "--porcelain", "--", ...CODE_FILES]);
  const uncommitted = st.error || st.status !== 0 ? ["(git status failed)"] : st.stdout.split("\n").filter(Boolean).map((l) => l.slice(3).trim());
  return { commit: head.stdout.trim(), code, ...(uncommitted.length ? { uncommitted } : {}) };
}

// Zotero's data folder (holds 'storage'): its default place, if it is there.
export function defaultDataDir(home = homedir(), exists = existsSync) {
  const d = join(home, "Zotero");
  return exists(join(d, "storage")) ? d : null;
}

// ---------------------------------------------------------------------------
// Zotero plugin check (zotero-plugin/). Never stops the installer: the MCP
// runs without the plugin (Web API; local reads in the hybrid mode need the
// plugin and fall back to the Web API without it).
// ---------------------------------------------------------------------------

export const PLUGIN_STATE_URL = "http://127.0.0.1:23119/mcp-zotero/sync-state?library=users/0";

// -1, 0 or 1 for dotted versions ("0.2.0" vs "0.10.1"); missing parts are 0.
export function compareVersions(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

// The installed plugin vs the repo's, from the local server's answer.
// reply: {status, body} (body parsed JSON or null) or {error} when Zotero
// didn't answer. Returns {level: "ok"|"warn"|"info", text, install}; install
// = the install hint should follow.
export function pluginStatus(reply, repoVersion) {
  if (!reply || reply.error) return { level: "info", text: "Zotero plugin not checked — Zotero is not running (start Zotero and re-run to check).", install: false };
  const body = reply.body || {};
  if (reply.status === 404) return { level: "warn", text: `Zotero plugin not installed (the repo has ${repoVersion}). The MCP works without it (Web API).`, install: true };
  if (reply.status === 501) {
    const missing = Array.isArray(body.missing) ? body.missing.join(", ") : "?";
    return { level: "warn", text: `Zotero plugin ${body.plugin || "?"} is installed but doesn't work with Zotero ${body.zotero || "?"} (missing: ${missing}).`, install: false };
  }
  const installed = body.plugin;
  if (reply.status !== 200 || !installed) return { level: "warn", text: `Zotero plugin: unexpected answer (HTTP ${reply.status}) — check it with node tools/check-sync-state.mjs.`, install: false };
  const c = compareVersions(installed, repoVersion);
  if (c < 0) return { level: "warn", text: `Zotero plugin outdated: ${installed} installed, the repo has ${repoVersion}.`, install: true };
  if (c > 0) return { level: "warn", text: `Zotero plugin ${installed} installed is newer than the repo's ${repoVersion} — is this repo up to date (git pull)?`, install: false };
  return { level: "ok", text: `Zotero plugin ${installed} installed (current).`, install: false };
}

// The committed .xpi vs a fresh build of zotero-plugin/ (the build is
// reproducible). Returns null when current, else the warning.
export function xpiStatus(fresh, committed) {
  if (!committed) return `zotero-plugin/dist/${fresh.name} is missing — build it (node tools/build-zotero-plugin.mjs) and commit it.`;
  if (!fresh.data.equals(committed)) return `zotero-plugin/dist/${fresh.name} doesn't match zotero-plugin/ — rebuild it (node tools/build-zotero-plugin.mjs) and commit it.`;
  return null;
}

// Asks Zotero's local server; {status, body} or {error}. Read only.
async function askPlugin(fetchImpl = fetch, timeoutMs = 3000) {
  try {
    const r = await fetchImpl(PLUGIN_STATE_URL, { signal: AbortSignal.timeout(timeoutMs) });
    let body = null;
    try {
      body = await r.json();
    } catch {
      // 404 from Zotero's server is plain text
    }
    return { status: r.status, body };
  } catch (e) {
    return { error: e.message };
  }
}

async function checkPlugin() {
  const fresh = xpiData();
  const xpiFile = join(PLUGIN_DIR, "dist", fresh.name);
  const stale = xpiStatus(fresh, existsSync(xpiFile) ? readFileSync(xpiFile) : null);
  if (stale) out.warn(stale);
  const status = pluginStatus(await askPlugin(), fresh.version);
  (status.level === "ok" ? out.ok : status.level === "warn" ? out.warn : out.debug)(status.text);
  if (status.install) out.debug(`To install: Zotero → Tools → Plugins → gear menu → "Install Plugin From File…" → ${xpiFile}`);
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

function runChecks() {
  out.section("1/3 — Checking this repository");
  const [major, minor] = process.versions.node.split(".").map(Number);
  // pdfjs-dist (PDF analysis for item_fulltext) declares node >=22.13
  if (major < 22 || (major === 22 && minor < 13)) out.fail(`Need Node.js 22.13+ (PDF support). You have ${process.version}.`);
  out.ok(`Node.js ${process.version}`);

  // package.json got new dependencies but the lock wasn't updated yet:
  // `npm install` refreshes package-lock.json (commit it afterwards).
  const pkg = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8"));
  let lock = null;
  try {
    lock = JSON.parse(readFileSync(join(HERE, "package-lock.json"), "utf8"));
  } catch {
    // no lock yet
  }
  const stale = lockOutOfSync(pkg, lock);
  if (stale.length) {
    out.debug(`package-lock.json doesn't list ${stale.join(", ")} yet — updating it (npm install) …`);
    if (lib.runNpm(["install", "--no-fund", "--no-audit"], HERE) !== 0) out.fail("npm install failed — see output above.");
    out.warn("package-lock.json was updated — commit it together with package.json.");
  } else if (!existsSync(join(HERE, "node_modules", "pdfjs-dist")) || !existsSync(join(HERE, "node_modules", "@modelcontextprotocol", "sdk")) || process.env.FORCE_DEPS === "1") {
    out.debug("Installing dependencies (npm ci, exact versions from package-lock.json) …");
    if (lib.runNpm(["ci", "--no-fund", "--no-audit"], HERE) !== 0) out.fail("npm ci failed — see output above.");
  }
  out.debug("Running tests …");
  if (!lib.runTests(["test"], HERE)) out.fail("Fix the failing tests first, then re-run. Nothing was installed.");
}

// Install folder and node-wrapper folder: the remembered ones (asked only with
// --change-locations or on the first run). Returns {targetDir, wrapperDir}.
async function chooseLocations(prompter, config, existingEntry, changeLocations) {
  const remembered = rememberedLocations(existingEntry);
  if (remembered && !changeLocations) {
    out.debug(`Install folder: ${remembered.targetDir}`);
    const wrapperDir = await lib.chooseWrapperDir(prompter, { rememberedDir: remembered.wrapperDir, config });
    out.debug("Remembered from the last run (node install.js --change-locations to change).");
    return { targetDir: remembered.targetDir, wrapperDir };
  }
  const targetDir = await prompter.askPath("Install the Zotero MCP to", (remembered && remembered.targetDir) || lib.defaultTarget("zotero-mcp"));
  // An existing node-wrapper.cmd (e.g. the one the Obsidian bridge entry
  // already uses) is taken as is; the folder is only asked for when there is
  // none yet.
  const wrapperDir = await lib.chooseWrapperDir(prompter, { rememberedDir: remembered && remembered.wrapperDir, config, changeLocations });
  return { targetDir, wrapperDir };
}

// Mode and key. An existing entry's choices are kept (--change-settings
// re-asks) — except a Web API entry without a key: then the key is asked on
// every run until one is set. otherKey ({ value, path } or null): a key this
// server's entry holds in another Claude Desktop config file; offered first.
export async function chooseSettings(prompter, existingEntry, changeSettings, { otherKey = null, newKey = process.env.NEW_API_KEY && process.env.NEW_API_KEY.trim(), log = out } = {}) {
  const existing = existingSettings(existingEntry);
  const askKey = async (current) => {
    if (otherKey && otherKey.value !== current && (await prompter.confirm(`Use the API key ${lib.maskSecret(otherKey.value)} from ${otherKey.path}?`))) return otherKey.value;
    log.warn("Input below is NOT masked — visible on screen.");
    const key = (await prompter.ask("Zotero API key (zotero.org/settings/keys): ")).trim();
    if (!key) log.warn("No key set — the Web API mode won't work until one is added. The next run of the installer asks again.");
    return key;
  };
  if (existing && !changeSettings) {
    let apiKey = newKey || existing.apiKey;
    if (newKey) log.ok("API key replaced (NEW_API_KEY).");
    if (!existing.useLocal && !apiKey) {
      log.warn("The Claude Desktop entry uses the Web API but has no API key.");
      apiKey = await askKey("");
    }
    log.debug(`Mode: ${existing.useLocal ? "local API (Zotero desktop app)" : "Web API"}${!existing.useLocal && apiKey ? `, key ${lib.maskSecret(apiKey)}` : ""} — kept (--change-settings to change).`);
    return { useLocal: existing.useLocal, apiKey };
  }
  const useLocal = !(await prompter.confirm("Use the Web API (zotero.org)? No = local API of the Zotero desktop app", !(existing && existing.useLocal)));
  let apiKey = (existing && existing.apiKey) || "";
  if (!useLocal) {
    if (newKey) {
      apiKey = newKey;
    } else if (!apiKey || !(await prompter.confirm(`Keep the stored API key ${lib.maskSecret(apiKey)}?`))) {
      apiKey = await askKey(apiKey);
    }
  }
  return { useLocal, apiKey };
}

// Copies the program files (only changed ones), installs the dependencies when
// needed, writes install.json and the node wrapper. Returns the command for
// Claude Desktop's entry.
async function installFiles(prompter, targetDir, wrapperDir) {
  out.section("2/3 — Installing");
  const changed = lib.filesDiffer(HERE, targetDir, APP_FILES);
  const result = lib.syncFiles(HERE, targetDir, APP_FILES);
  for (const f of APP_FILES) {
    const s = result.created.includes(f) ? "created" : result.updated.includes(f) ? "updated" : "unchanged";
    (s === "unchanged" ? out.debug : out.ok)(`${f}: ${s}`);
  }
  if (needsTargetInstall(changed, targetDir)) {
    out.debug(`Installing runtime dependencies in ${targetDir} (npm ci --omit=dev) …`);
    if (lib.runNpm(["ci", "--omit=dev", "--no-fund", "--no-audit"], targetDir) !== 0) out.fail("npm ci in the install folder failed — see output above.");
    out.ok("Runtime dependencies installed.");
  } else {
    out.debug("Runtime dependencies unchanged.");
  }
  const build = buildRecord(HERE, codeHash(targetDir));
  if (!build.commit) out.warn("No git commit known for this code — the MCP will only do dry assessment runs (no writes to Zotero).");
  else if (build.uncommitted) out.warn(`Uncommitted changes in ${build.uncommitted.join(", ")} — the MCP will only do dry assessment runs until the code is committed and installed again.`);
  else out.debug(`Build: commit ${build.commit}, code ${build.code}.`);
  const marker = JSON.stringify({ installedBy: MARKER_ID, wrapperDir, ...build }, null, 2) + "\n";
  const m = lib.writeIfChanged(join(targetDir, MARKER_FILE), marker);
  (m === "unchanged" ? out.debug : out.ok)(`${MARKER_FILE}: ${m}`);
  const node = await lib.ensureNodeWrapper(prompter, { wrapperDir });
  if (node.status !== "not-needed") (node.status === "unchanged" ? out.debug : out.ok)(`node-wrapper.cmd: ${node.status}`);
  return node.command;
}

// The installer: config file, locations, settings, files, then the Claude
// Desktop entry (shown and asked before it is written).
export async function main() {
  const changeLocations = process.argv.includes("--change-locations");
  const changeSettings = process.argv.includes("--change-settings");
  if (!existsSync(join(HERE, "index.js"))) out.fail(`index.js not found next to this script (in ${HERE}).`);
  runChecks();
  await checkPlugin();

  const prompter = lib.createPrompter();
  try {
    const candidates = lib.candidateConfigPaths(); // asks Windows for the Claude package once
    const claude = lib.claudeDesktopInstalled({ candidates });
    let entry;
    if (claude.installed) {
      const { path: configPath, others } = await lib.chooseConfigPath(prompter, { serverName: SERVER_NAME, candidates });
      const config = lib.readClaudeConfig(configPath);
      const existingEntry = config.mcpServers[SERVER_NAME];
      const otherKey = lib.secretFromConfigs(others, SERVER_NAME, "ZOTERO_API_KEY");
      const { targetDir, wrapperDir } = await chooseLocations(prompter, config, existingEntry, changeLocations);
      const { useLocal, apiKey } = await chooseSettings(prompter, existingEntry, changeSettings, { otherKey });
      const command = await installFiles(prompter, targetDir, wrapperDir);

      out.section("3/3 — Claude Desktop");
      const concurrency = await chooseConcurrency(prompter, existingEntry);
      entry = buildEntry({ existingEntry, command, targetDir, useLocal, apiKey, concurrency, dataDir: defaultDataDir() || undefined });
      const status = await lib.applyClaudeEntry({ configPath, name: SERVER_NAME, entry, prompter });
      if (status === "new" || status === "changed") {
        out.warn(`Restart Claude Desktop (${process.platform === "darwin" ? "Cmd+Q" : "fully quit, not just close the window"}) to load "${SERVER_NAME}".`);
        const old = oldLocation(existingEntry, targetDir);
        if (old) out.debug(`The old copy in ${old} is no longer used; delete it once everything works.`);
      }
      if (!useLocal && !apiKey) out.warn("No API key set — the Web API mode won't work until one is added. Re-run the installer to set it.");
    } else {
      // No Claude Desktop: install for another MCP client. Nothing is written
      // to a Claude Desktop config; the folders are remembered through the
      // install folder's install.json, mode and key are asked on every run.
      out.warn(`Claude Desktop not found (${claude.reason}) — installing for another MCP client; no Claude Desktop config is written.`);
      const noConfig = { mcpServers: {} };
      const knownInstall = { args: [join(lib.defaultTarget("zotero-mcp"), "index.js")] };
      const { targetDir, wrapperDir } = await chooseLocations(prompter, noConfig, knownInstall, changeLocations);
      const { useLocal, apiKey } = await chooseSettings(prompter, undefined, changeSettings);
      const command = await installFiles(prompter, targetDir, wrapperDir);
      out.section("3/3 — MCP client");
      const concurrency = await chooseConcurrency(prompter, undefined);
      entry = buildEntry({ existingEntry: undefined, command, targetDir, useLocal, apiKey, concurrency, dataDir: defaultDataDir() || undefined });
    }

    out.section("Server information — copy into any MCP client");
    console.log(serverInfoText(SERVER_NAME, entry));
  } finally {
    prompter.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => out.fail(e.stack || e.message));
}
