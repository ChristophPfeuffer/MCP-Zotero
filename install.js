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
//   3. Claude Desktop entry "zotero" (backup before every write).
//
// Choices (install folder, node-wrapper folder, API mode and key) are asked
// on the first run and remembered: the folders via install.json in the
// install folder, mode and key in the Claude Desktop entry itself. To change:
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

const { out } = lib;
const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_NAME = "zotero";
const APP_FILES = ["index.js", "package.json", "package-lock.json"];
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

// The entry: other fields and env keys the user added are kept; command,
// args and the two Zotero settings are set.
export function buildEntry({ existingEntry, command, targetDir, useLocal, apiKey }) {
  const env = { ...((existingEntry && existingEntry.env) || {}), ZOTERO_LOCAL: useLocal ? "true" : "false" };
  if (!useLocal && apiKey) env.ZOTERO_API_KEY = apiKey;
  else delete env.ZOTERO_API_KEY;
  return { ...(existingEntry || {}), command, args: [join(targetDir, "index.js")], env };
}

// Dependencies in the install folder need (re)installing when they're missing
// or package.json / package-lock.json changed.
export function needsTargetInstall(changedFiles, targetDir, exists = existsSync) {
  return (
    changedFiles.includes("package.json") ||
    changedFiles.includes("package-lock.json") ||
    !exists(join(targetDir, "node_modules", "@modelcontextprotocol", "sdk"))
  );
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

function runChecks() {
  out.section("1/3 — Checking this repository");
  const [major] = process.versions.node.split(".").map(Number);
  if (major < 18) out.fail(`Need Node 18+ (native fetch). You have ${process.version}.`);
  out.ok(`Node.js ${process.version}`);
  // index.js only needs Node 18, but a dependency of the MCP SDK
  // (@hono/node-server) declares node >=20 -> warn only.
  if (major < 20) out.warn("Node 20+ is recommended: a dependency of the MCP SDK declares node >=20.");

  if (!existsSync(join(HERE, "node_modules", "@modelcontextprotocol", "sdk")) || process.env.FORCE_DEPS === "1") {
    out.debug("Installing dependencies (npm ci, exact versions from package-lock.json) …");
    if (lib.runNpm(["ci", "--no-fund", "--no-audit"], HERE) !== 0) out.fail("npm ci failed — see output above.");
  }
  out.debug("Running tests …");
  if (lib.runNpm(["test"], HERE) !== 0) out.fail("Tests failed — fix first, then re-run. Nothing was installed.");
  out.ok("All tests passed.");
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

async function chooseSettings(prompter, existingEntry, changeSettings) {
  const existing = existingSettings(existingEntry);
  const newKey = process.env.NEW_API_KEY && process.env.NEW_API_KEY.trim();
  if (existing && !changeSettings) {
    const apiKey = newKey || existing.apiKey;
    if (newKey) out.ok("API key replaced (NEW_API_KEY).");
    out.debug(`Mode: ${existing.useLocal ? "local API (Zotero desktop app)" : "Web API"}${!existing.useLocal && apiKey ? `, key ${lib.maskSecret(apiKey)}` : ""} — kept (--change-settings to change).`);
    return { useLocal: existing.useLocal, apiKey };
  }
  const useLocal = !(await prompter.confirm("Use the Web API (zotero.org)? No = local API of the Zotero desktop app", !(existing && existing.useLocal)));
  let apiKey = (existing && existing.apiKey) || "";
  if (!useLocal) {
    if (newKey) {
      apiKey = newKey;
    } else if (!apiKey || !(await prompter.confirm(`Keep the stored API key ${lib.maskSecret(apiKey)}?`))) {
      out.warn("Input below is NOT masked — visible on screen.");
      apiKey = (await prompter.ask("Zotero API key (zotero.org/settings/keys): ")).trim();
      if (!apiKey) out.warn("No key set — add ZOTERO_API_KEY later, or re-run with --change-settings.");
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
  const marker = JSON.stringify({ installedBy: MARKER_ID, wrapperDir }, null, 2) + "\n";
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

  const configPath = lib.resolveConfigPath(lib.candidateConfigPaths()).path;
  const config = lib.readClaudeConfig(configPath);
  const existingEntry = config.mcpServers[SERVER_NAME];

  const prompter = lib.createPrompter();
  try {
    const { targetDir, wrapperDir } = await chooseLocations(prompter, config, existingEntry, changeLocations);
    const { useLocal, apiKey } = await chooseSettings(prompter, existingEntry, changeSettings);
    const command = await installFiles(prompter, targetDir, wrapperDir);

    out.section("3/3 — Claude Desktop");
    const entry = buildEntry({ existingEntry, command, targetDir, useLocal, apiKey });
    const status = await lib.applyClaudeEntry({ configPath, name: SERVER_NAME, entry, prompter });
    if (status === "new" || status === "changed") {
      out.warn(`Restart Claude Desktop (${process.platform === "darwin" ? "Cmd+Q" : "fully quit, not just close the window"}) to load "${SERVER_NAME}".`);
      const old = oldLocation(existingEntry, targetDir);
      if (old) out.debug(`The old copy in ${old} is no longer used; delete it once everything works.`);
    }
    if (!useLocal && !apiKey) out.warn("No API key set — the Web API mode won't work until one is added.");
  } finally {
    prompter.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => out.fail(e.stack || e.message));
}
