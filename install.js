#!/usr/bin/env node
// Installer for the Zotero MCP server (Windows and macOS). Start it with
// installWIN.cmd (Windows) or installMAC.command (macOS); they make sure a
// suitable Node.js is there first. Or run `node install.js` directly.
//
// Steps, each compared before anything is written (unchanged = untouched,
// and you're only asked when something would change):
//   1. Checks in this repo: dependencies (npm ci) and the test suite. Stops on
//      failure — nothing is installed from a repo that fails its own tests.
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
import { availableParallelism, homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { codeHash, CODE_FILES } from "./zotero-write.js";

const { out } = lib;
const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_NAME = "zotero";
const APP_FILES = ["index.js", "document.js", "pdf-engine.js", "zotero-write.js", "analysis-fingerprint.js", "assess.js", "assess-worker.js", "jobs.js", "build-info.js", "package.json", "package-lock.json"];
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

// Worker threads for the assessment jobs: 2 — measured on the Lenovo T450
// (2 cores, 4 threads; 2026-11-29): 1 worker 30.8 s, 2 26.2 s, 4 24.9 s for 20
// PDFs, each worker about +150–200 MB. Never more than the machine's
// parallelism; at most 4 (Zotero asks for at most 4 concurrent requests).
export function defaultConcurrency(parallelism = availableParallelism()) {
  return Math.max(1, Math.min(2, parallelism, 4));
}

// The entry: other fields and env keys the user added are kept; command,
// args and the two Zotero settings are set. ZOTERO_CONCURRENCY and
// ZOTERO_DATA_DIR are added when missing — a value the user set is kept.
export function buildEntry({ existingEntry, command, targetDir, useLocal, apiKey, concurrency, dataDir }) {
  const env = { ...((existingEntry && existingEntry.env) || {}), ZOTERO_LOCAL: useLocal ? "true" : "false" };
  if (!useLocal && apiKey) env.ZOTERO_API_KEY = apiKey;
  else delete env.ZOTERO_API_KEY;
  if (concurrency !== undefined && env.ZOTERO_CONCURRENCY === undefined) env.ZOTERO_CONCURRENCY = String(concurrency);
  if (dataDir && env.ZOTERO_DATA_DIR === undefined) env.ZOTERO_DATA_DIR = dataDir;
  return { ...(existingEntry || {}), command, args: [join(targetDir, "index.js")], env };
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

export async function main() {
  const changeLocations = process.argv.includes("--change-locations");
  const changeSettings = process.argv.includes("--change-settings");
  if (!existsSync(join(HERE, "index.js"))) out.fail(`index.js not found next to this script (in ${HERE}).`);
  runChecks();

  const prompter = lib.createPrompter();
  try {
    const { path: configPath, others } = await lib.chooseConfigPath(prompter, { serverName: SERVER_NAME });
    const config = lib.readClaudeConfig(configPath);
    const existingEntry = config.mcpServers[SERVER_NAME];
    const otherKey = lib.secretFromConfigs(others, SERVER_NAME, "ZOTERO_API_KEY");
    const { targetDir, wrapperDir } = await chooseLocations(prompter, config, existingEntry, changeLocations);
    const { useLocal, apiKey } = await chooseSettings(prompter, existingEntry, changeSettings, { otherKey });
    const command = await installFiles(prompter, targetDir, wrapperDir);

    out.section("3/3 — Claude Desktop");
    const entry = buildEntry({ existingEntry, command, targetDir, useLocal, apiKey, concurrency: defaultConcurrency(), dataDir: defaultDataDir() || undefined });
    const status = await lib.applyClaudeEntry({ configPath, name: SERVER_NAME, entry, prompter });
    if (status === "new" || status === "changed") {
      out.warn(`Restart Claude Desktop (${process.platform === "darwin" ? "Cmd+Q" : "fully quit, not just close the window"}) to load "${SERVER_NAME}".`);
      const old = oldLocation(existingEntry, targetDir);
      if (old) out.debug(`The old copy in ${old} is no longer used; delete it once everything works.`);
    }
    if (!useLocal && !apiKey) out.warn("No API key set — the Web API mode won't work until one is added. Re-run the installer to set it.");
  } finally {
    prompter.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => out.fail(e.stack || e.message));
}
