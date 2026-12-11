// Shared installer helpers.
// Shared file: identical copies ship with every installer that uses the
// shared Node.js folder (each under installer/). Change it in one
// repository, copy the change to every other copy, and run their tests.
//
// Rules every installer built on this follows:
//   - Install targets live in the per-user app-data folder, not in the repo:
//       Windows  %LOCALAPPDATA%\<name>
//       macOS    ~/Library/Application Support/<name>
//     The repo is only the source. Each target can be changed in the console
//     dialog; the choice is remembered where the installed thing itself
//     records it (e.g. the Claude Desktop entry), so re-runs don't re-ask.
//   - Compare before writing: a file or config entry that would not change is
//     left alone, and the user is only asked when something would change.
//   - Claude Desktop's config is backed up before every write.
//   - Secrets (API keys) are masked in everything printed.
//
// CommonJS on purpose: a .cjs file can be required by CommonJS installers and
// imported by ESM ones.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const out = {
  section(title) {
    console.log(`\n\x1b[1m${title}\x1b[0m`);
  },
  debug(msg) {
    console.log(`\x1b[2m  · ${msg}\x1b[0m`);
  },
  ok(msg) {
    console.log(`  \x1b[32m✔\x1b[0m ${msg}`);
  },
  warn(msg) {
    console.log(`  \x1b[33m⚠\x1b[0m ${msg}`);
  },
  fail(msg) {
    console.error(`  \x1b[31m✘\x1b[0m ${msg}`);
    process.exit(1);
  },
};

// Masks a secret in the middle so it can be shown for confirmation without
// re-displaying it in full.
function maskSecret(secret) {
  if (typeof secret !== "string") return secret;
  if (secret.length <= 8) return "*".repeat(secret.length);
  return `${secret.slice(0, 4)}${"*".repeat(secret.length - 8)}${secret.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Console dialog
//
// One shared readline interface consumed as an async iterator: rl.question()
// loses input on the second and later prompts when stdin is piped (Node reads
// all available lines up front, question() only listens just-in-time).
// ---------------------------------------------------------------------------

function createPrompter(input = process.stdin, output = process.stdout) {
  const rl = readline.createInterface({ input, output, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  async function ask(query) {
    output.write(`\x1b[1m❯\x1b[0m ${query}`);
    const { value, done } = await lines.next();
    return done ? "" : String(value);
  }
  return {
    ask,
    // Shows the default; Enter keeps it, anything else replaces it.
    async askPath(label, defaultPath) {
      const answer = (await ask(`${label}\n    [${defaultPath}]\n    Enter = keep, or type another folder: `)).trim();
      return answer === "" ? defaultPath : path.resolve(stripQuotes(answer));
    },
    async confirm(query, defaultYes = true) {
      return isYes(await ask(`${query} ${defaultYes ? "[Y/n]" : "[y/N]"}: `), defaultYes);
    },
    close() {
      rl.close();
    },
  };
}

// Paths dragged into a terminal often arrive wrapped in quotes.
function stripQuotes(s) {
  const t = s.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) {
    return t.slice(1, -1);
  }
  return t;
}

// A yes/no answer (y, yes, j, ja); empty = the default.
function isYes(answer, defaultYes) {
  const a = String(answer).trim().toLowerCase();
  if (a === "") return defaultYes;
  return a === "y" || a === "yes" || a === "j" || a === "ja";
}

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

// The per-user app-data root: %LOCALAPPDATA% on Windows,
// ~/Library/Application Support on macOS (Apple's place for per-user app
// support files), $XDG_DATA_HOME or ~/.local/share elsewhere.
function appDataRoot({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === "win32") return env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  if (platform === "darwin") return path.join(home, "Library", "Application Support");
  return env.XDG_DATA_HOME || path.join(home, ".local", "share");
}

// Default install folder for one component, e.g. defaultTarget("zotero-mcp").
function defaultTarget(name, opts) {
  return path.join(appDataRoot(opts), name);
}

// The Claude Desktop packages Windows has installed for this user, asked
// from Windows itself (Get-AppxPackage), e.g. ["Claude_pzs8sxrjxfjjc"].
// Store, WinGet and claude-setup.exe all install Claude Desktop as such a
// package (MSIX); its config then lives either in %LOCALAPPDATA%\Claude-Data\
// <package>\ (current layout) or in the package's redirected "Roaming" folder
// (older layout), and %APPDATA%\Claude\ is not read (Claude's own "Edit
// Config" button may still open that one). [] on other systems, without a
// package, or when PowerShell can't be asked.
function installedClaudePackages({ platform = process.platform, run = spawnSync } = {}) {
  if (platform !== "win32") return [];
  let r;
  try {
    r = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-AppxPackage -Name '*Claude*' | ForEach-Object { $_.PackageFamilyName }"], { encoding: "utf8", windowsHide: true, timeout: 20000 });
  } catch {
    return [];
  }
  if (!r || r.error || r.status !== 0) return [];
  const names = String(r.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => /^Claude_[A-Za-z0-9]+$/.test(l));
  return [...new Set(names)];
}

// Every plausible Claude Desktop config location. On Windows, an installed
// Claude package (installedClaudePackages) comes first, tagged "installed":
// that is the file the app reads. A package can keep its config in two places:
// %LOCALAPPDATA%\Claude-Data\<package>\ (current layout) or
// %LOCALAPPDATA%\Packages\<package>\LocalCache\Roaming\Claude\ (older
// layout). The "installed" candidate is the one that exists (Claude-Data wins
// if both do); if neither file exists yet, the one whose folder exists; if
// neither folder exists, the older layout. A second existing file of the same
// package stays in the list as "store", so it is reported, not silently used.
// Then the standard %APPDATA% one, then any other %LOCALAPPDATA%\Packages\
// Claude_* folder (e.g. left over from an uninstalled version), tagged "store".
function candidateConfigPaths({ platform = process.platform, env = process.env, home = os.homedir(), packages, exists = fs.existsSync } = {}) {
  const candidates = [];
  if (platform === "win32") {
    const installed = packages || installedClaudePackages({ platform });
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const packagesDir = path.join(localAppData, "Packages");
    const dataConfig = (name) => path.join(localAppData, "Claude-Data", name.toLowerCase(), "claude_desktop_config.json");
    const roamingConfig = (name) => path.join(packagesDir, name, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json");
    const dirExists = (file) => exists(path.dirname(file));
    // The package's config files, the one the app reads first.
    const packageConfigs = (name) => {
      const files = [dataConfig(name), roamingConfig(name)];
      const pick = files.find((f) => exists(f)) || files.find(dirExists) || roamingConfig(name);
      return [pick, ...files.filter((f) => f !== pick)];
    };
    for (const name of installed) {
      const [first, ...rest] = packageConfigs(name);
      candidates.push({ path: first, tag: "installed" });
      for (const f of rest) if (exists(f)) candidates.push({ path: f, tag: "store" });
    }
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    candidates.push({ path: path.join(appData, "Claude", "claude_desktop_config.json"), tag: "standard" });
    try {
      for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith("Claude_") && !installed.includes(entry.name)) {
          candidates.push({ path: roamingConfig(entry.name), tag: "store" });
          if (exists(dataConfig(entry.name))) candidates.push({ path: dataConfig(entry.name), tag: "store" });
        }
      }
    } catch {
      // No Packages folder — one fewer place to check.
    }
  } else if (platform === "darwin") {
    candidates.push({ path: path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"), tag: "standard" });
  } else {
    candidates.push({ path: path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "Claude", "claude_desktop_config.json"), tag: "standard" });
  }
  return candidates;
}

// The config Claude Desktop reads: an installed package's, whether its file
// exists yet or not; otherwise the first existing candidate; if none exists
// yet, the Store one (that's where a Store app looks), else the standard one.
function resolveConfigPath(candidates, exists = fs.existsSync) {
  return (
    candidates.find((c) => c.tag === "installed") ||
    candidates.find((c) => exists(c.path)) ||
    candidates.find((c) => c.tag === "store") ||
    candidates[0]
  );
}

// Whether Claude Desktop is installed for this user, and why we think so:
// { installed, reason }. Windows: an installed Claude package, the classic
// installer's folder (%LOCALAPPDATA%\AnthropicClaude) or an existing config
// file. macOS: Claude.app in /Applications or ~/Applications, or an existing
// config file. Elsewhere: an existing config file. Without one of these the
// installer writes nothing to Claude Desktop (a wrong "no" does no harm: the
// server information is printed on every run anyway).
function claudeDesktopInstalled({ platform = process.platform, env = process.env, home = os.homedir(), exists = fs.existsSync, candidates } = {}) {
  const cands = candidates || candidateConfigPaths({ platform, env, home });
  const installedPkg = cands.find((c) => c.tag === "installed");
  if (installedPkg) return { installed: true, reason: `Windows package ${(installedPkg.path.match(/Claude_[A-Za-z0-9]+/) || ["Claude"])[0]}` };
  const apps = [];
  if (platform === "win32") apps.push(path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "AnthropicClaude"));
  if (platform === "darwin") apps.push("/Applications/Claude.app", path.join(home, "Applications", "Claude.app"));
  const app = apps.find((a) => exists(a));
  if (app) return { installed: true, reason: app };
  const cfg = cands.find((c) => exists(c.path));
  if (cfg) return { installed: true, reason: `config file ${cfg.path}` };
  return { installed: false, reason: "no Claude Desktop app or config file found" };
}

// Which Claude Desktop config to use — always printed, never silent. With
// exactly one installed Claude package (Windows), that package's file, without
// asking; other existing files are reported as not read by Claude Desktop.
// Otherwise, with one existing file (or none yet) that one / resolveConfigPath's choice.
// With several (e.g. a standard and a Store install side by side): the one
// that already holds this server's entry; if that doesn't decide, the files
// are listed (newest first) and the user picks one. Returns
// { path, others } — others: the other existing config files.
async function chooseConfigPath(prompter, { serverName, candidates = candidateConfigPaths(), exists = fs.existsSync, read = readClaudeConfig, mtime = (p) => fs.statSync(p).mtimeMs, log = out, print = console.log } = {}) {
  const present = candidates.filter((c) => exists(c.path));
  const installed = candidates.filter((c) => c.tag === "installed");
  let chosen;
  if (installed.length === 1) {
    chosen = installed[0];
    log.debug("Claude Desktop is installed as a Windows package — using that package's config.");
    for (const c of present.filter((c) => c.path !== chosen.path)) log.warn(`Not read by Claude Desktop (left as it is): ${c.path}`);
  } else if (present.length <= 1) {
    chosen = present[0] || resolveConfigPath(candidates, exists);
  } else {
    const hasEntry = (c) => {
      try {
        return Boolean(read(c.path).mcpServers[serverName]);
      } catch {
        return false;
      }
    };
    const withEntry = present.filter(hasEntry);
    if (withEntry.length === 1) {
      chosen = withEntry[0];
      log.debug(`${present.length} Claude Desktop config files exist — using the one with the "${serverName}" entry.`);
    } else {
      const sorted = [...present].sort((a, b) => mtime(b.path) - mtime(a.path));
      print(`\n  ${present.length} Claude Desktop config files exist (${withEntry.length ? `several have "${serverName}"` : `none has "${serverName}" yet`}):`);
      sorted.forEach((c, i) => print(`    ${i + 1}) ${c.path}  [${c.tag}, last changed ${new Date(mtime(c.path)).toLocaleString()}]`));
      const answer = (await prompter.ask("Which one does Claude Desktop use? Number [1]: ")).trim();
      const n = answer === "" ? 1 : Number(answer);
      if (!Number.isInteger(n) || n < 1 || n > sorted.length) throw new Error(`'${answer}' is not one of 1–${sorted.length} — nothing was changed, re-run the installer.`);
      chosen = sorted[n - 1];
    }
  }
  log.ok(`Claude Desktop config: ${chosen.path}`);
  return { path: chosen.path, others: present.filter((c) => c.path !== chosen.path).map((c) => c.path) };
}

// A secret (e.g. ZOTERO_API_KEY) that this server's entry holds in one of
// the given config files: { value, path } of the first one found, or null.
function secretFromConfigs(paths, serverName, keyName, read = readClaudeConfig) {
  for (const p of paths || []) {
    try {
      const entry = read(p).mcpServers[serverName];
      const value = entry && entry.env && entry.env[keyName];
      if (typeof value === "string" && value.trim()) return { value: value.trim(), path: p };
    } catch {
      // unreadable config — not a source for a key
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Compare-before-write
// ---------------------------------------------------------------------------

// Deep equality for JSON-like values; object key order doesn't matter.
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

// Writes `content` only if the file doesn't already hold exactly that.
// Returns "created" | "updated" | "unchanged".
function writeIfChanged(file, content) {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file).equals(data)) return "unchanged";
    fs.writeFileSync(file, data);
    return "updated";
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return "created";
}

// Copies a file only if the content differs (see writeIfChanged).
function copyIfChanged(src, dst) {
  return writeIfChanged(dst, fs.readFileSync(src));
}

// Copies a list of files (relative to srcDir) into dstDir, each only if it
// changed. Returns { created: [], updated: [], unchanged: [] }.
function syncFiles(srcDir, dstDir, relPaths) {
  const result = { created: [], updated: [], unchanged: [] };
  for (const rel of relPaths) {
    const status = copyIfChanged(path.join(srcDir, rel), path.join(dstDir, rel));
    result[status].push(rel);
  }
  return result;
}

// Would syncFiles change anything? (Without writing.)
function filesDiffer(srcDir, dstDir, relPaths) {
  return relPaths.filter((rel) => {
    const dst = path.join(dstDir, rel);
    return !fs.existsSync(dst) || !fs.readFileSync(path.join(srcDir, rel)).equals(fs.readFileSync(dst));
  });
}

// ---------------------------------------------------------------------------
// Claude Desktop config
// ---------------------------------------------------------------------------

function readClaudeConfig(configPath) {
  if (!fs.existsSync(configPath)) return { mcpServers: {} };
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (e) {
    throw new Error(`${configPath} isn't valid JSON (${e.message}) — fix or remove it, then re-run.`);
  }
  if (!config || typeof config !== "object") config = {};
  if (!config.mcpServers || typeof config.mcpServers !== "object") config.mcpServers = {};
  return config;
}

// Decides what to do with one server entry:
//   { status: "unchanged" }             identical — nothing to ask, nothing to write
//   { status: "new", entry }            not there yet
//   { status: "changed", entry, changes } differs; `changes` lists the fields
function planEntry(config, name, newEntry) {
  const existing = config.mcpServers && config.mcpServers[name];
  if (!existing) return { status: "new", entry: newEntry, changes: [] };
  if (deepEqual(existing, newEntry)) return { status: "unchanged", entry: existing, changes: [] };
  return { status: "changed", entry: newEntry, changes: describeChanges(existing, newEntry) };
}

// Human-readable field differences between two entries, secrets masked.
function describeChanges(oldEntry, newEntry, secretKeys = ["ZOTERO_API_KEY", "OBSIDIAN_API_KEY"]) {
  const lines = [];
  const show = (key, v) => (secretKeys.includes(key) && typeof v === "string" ? JSON.stringify(maskSecret(v)) : JSON.stringify(v));
  for (const key of new Set([...Object.keys(oldEntry || {}), ...Object.keys(newEntry || {})])) {
    if (key === "env") continue;
    if (!deepEqual(oldEntry[key], newEntry[key])) {
      lines.push(`${key}: ${show(key, oldEntry[key])} → ${show(key, newEntry[key])}`);
    }
  }
  const oe = (oldEntry && oldEntry.env) || {};
  const ne = (newEntry && newEntry.env) || {};
  for (const key of new Set([...Object.keys(oe), ...Object.keys(ne)])) {
    if (!deepEqual(oe[key], ne[key])) {
      lines.push(`env.${key}: ${oe[key] === undefined ? "(none)" : show(key, oe[key])} → ${ne[key] === undefined ? "(removed)" : show(key, ne[key])}`);
    }
  }
  return lines;
}

// Entry with every secret env value masked, for display.
function maskEntry(entry, secretKeys = ["ZOTERO_API_KEY", "OBSIDIAN_API_KEY"]) {
  if (!entry || !entry.env) return entry;
  const env = { ...entry.env };
  for (const k of secretKeys) if (typeof env[k] === "string") env[k] = maskSecret(env[k]);
  return { ...entry, env };
}

// Writes the config with the one entry set, after a timestamped backup.
// Returns the backup path (or null if there was no file before).
function writeClaudeEntry(configPath, config, name, entry) {
  let backupPath = null;
  if (fs.existsSync(configPath)) {
    backupPath = `${configPath}.bak-${Date.now()}`;
    fs.copyFileSync(configPath, backupPath);
  } else {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
  }
  const next = { ...config, mcpServers: { ...config.mcpServers, [name]: entry } };
  fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  return backupPath;
}

// Full compare → show → ask → write flow for one entry. Asks only when the
// entry would actually change. Returns the plan's status.
async function applyClaudeEntry({ configPath, name, entry, prompter, log = out }) {
  const config = readClaudeConfig(configPath);
  const plan = planEntry(config, name, entry);
  if (plan.status === "unchanged") {
    log.ok(`Claude Desktop entry "${name}" is up to date — nothing to change.`);
    return "unchanged";
  }
  if (plan.status === "new") {
    log.debug(`New entry "${name}":`);
    for (const line of JSON.stringify(maskEntry(entry), null, 2).split("\n")) log.debug(`  ${line}`);
  } else {
    log.debug(`Entry "${name}" would change:`);
    for (const line of plan.changes) log.debug(`  ${line}`);
  }
  if (!(await prompter.confirm(`${plan.status === "new" ? "Add" : "Update"} Claude Desktop entry "${name}"?`))) {
    log.warn(`Claude Desktop entry "${name}" left as it was.`);
    return "declined";
  }
  const backup = writeClaudeEntry(configPath, config, name, entry);
  if (backup) log.debug(`Backup: ${backup}`);
  log.ok(`${plan.status === "new" ? "Added" : "Updated"} "${name}" in ${configPath}`);
  return plan.status;
}

// ---------------------------------------------------------------------------
// Node command for Claude Desktop
// ---------------------------------------------------------------------------

// Windows: Claude Desktop's launch environment can't reliably resolve plain
// "node", so the entry points at a small wrapper that forwards to the exact
// Node binary running this installer. macOS: Claude Desktop doesn't inherit
// the shell PATH either, but an absolute path works directly — no wrapper.
function nodeWrapperContent(execPath) {
  return (
    "@echo off\r\n" +
    "rem Generated by the Zotero MCP / Obsidian MCP installers. Forwards to the\r\n" +
    "rem Node.js binary found when an installer last ran. Re-run it to refresh.\r\n" +
    `"${execPath}" %*\r\n` +
    "exit /b %errorlevel%\r\n"
  );
}

// Returns { command, status } where status tells what happened to the
// wrapper ("created" | "updated" | "unchanged" | "not-needed").
function ensureNodeCommand({ wrapperDir, platform = process.platform, execPath = process.execPath } = {}) {
  if (platform !== "win32") return { command: execPath, status: "not-needed" };
  const wrapperPath = path.join(wrapperDir, "node-wrapper.cmd");
  const status = writeIfChanged(wrapperPath, nodeWrapperContent(execPath));
  return { command: wrapperPath, status };
}

const WRAPPER_FILE = "node-wrapper.cmd";

// The Node binary an existing node-wrapper.cmd forwards to, or null.
function readWrapperTarget(file, readFile = fs.readFileSync) {
  let text;
  try {
    text = readFile(file, "utf8");
  } catch {
    return null;
  }
  const m = /^"([^"\r\n]+)" %\*\r?$/m.exec(text);
  return m ? m[1] : null;
}

// Places a node-wrapper.cmd may already be, most specific first, no duplicates:
// the folder remembered by this installer, folders other Claude Desktop
// entries already use (the wrapper is shared by the Zotero MCP and the
// Obsidian bridge), and the default %LOCALAPPDATA%\node-wrapper.
function wrapperCandidates({ rememberedDir = null, config = null, defaultDir = defaultTarget("node-wrapper", { platform: "win32" }) } = {}) {
  const dirs = [];
  const add = (d) => {
    if (d && !dirs.some((x) => x.toLowerCase() === d.toLowerCase())) dirs.push(d);
  };
  add(rememberedDir);
  const servers = (config && config.mcpServers) || {};
  for (const entry of Object.values(servers)) {
    const cmd = entry && typeof entry.command === "string" ? entry.command : "";
    if (path.win32.basename(cmd).toLowerCase() === WRAPPER_FILE) add(path.win32.dirname(cmd));
  }
  add(defaultDir);
  return dirs;
}

// Windows only (null elsewhere). Uses an existing wrapper without asking —
// wherever it is found among the candidates — and only asks for a folder when
// there is none yet, or when --change-locations was given.
async function chooseWrapperDir(prompter, { rememberedDir = null, config = null, changeLocations = false, platform = process.platform, exists = fs.existsSync, execPath = process.execPath, log = out, defaultDir } = {}) {
  if (platform !== "win32") return null;
  const candidates = wrapperCandidates({ rememberedDir, config, ...(defaultDir ? { defaultDir } : {}) });
  if (!changeLocations) {
    for (const dir of candidates) {
      const file = path.join(dir, WRAPPER_FILE);
      if (!exists(file)) continue;
      const target = readWrapperTarget(file);
      log.debug(
        target && target.toLowerCase() === execPath.toLowerCase()
          ? `Node wrapper: ${file} (already there, up to date)`
          : `Node wrapper: ${file} (already there; points to ${target || "an unknown Node"}, this Node is ${execPath})`
      );
      return dir;
    }
  }
  return prompter.askPath("Node wrapper folder", candidates[0]);
}

// Like ensureNodeCommand, but asks before changing an existing wrapper that
// points to another Node (it's shared, so the other MCP uses it too).
// Returns { command, status }: status "created" | "updated" | "unchanged" |
// "kept" (user declined the update) | "not-needed" (macOS/Linux).
async function ensureNodeWrapper(prompter, { wrapperDir, platform = process.platform, execPath = process.execPath, log = out } = {}) {
  if (platform !== "win32") return { command: execPath, status: "not-needed" };
  const file = path.join(wrapperDir, WRAPPER_FILE);
  if (fs.existsSync(file)) {
    const target = readWrapperTarget(file);
    if (fs.readFileSync(file, "utf8") === nodeWrapperContent(execPath)) return { command: file, status: "unchanged" };
    const q = `node-wrapper.cmd points to ${target || "an unknown Node"}. Point it to ${execPath}? (shared by all MCP entries using it)`;
    if (!(await prompter.confirm(q))) {
      log.warn("node-wrapper.cmd left as it was.");
      return { command: file, status: "kept" };
    }
  }
  return { command: file, status: writeIfChanged(file, nodeWrapperContent(execPath)) };
}

// ---------------------------------------------------------------------------
// Obsidian vaults (used by the plugin and the bridge installers)
// ---------------------------------------------------------------------------

// Where Obsidian keeps its list of known vaults.
function obsidianConfigPath({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (platform === "win32") return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "obsidian", "obsidian.json");
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "obsidian", "obsidian.json");
  return path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "obsidian", "obsidian.json");
}

// Vault folders from obsidian.json, most recently used first.
function parseVaultList(jsonText) {
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch {
    return [];
  }
  const vaults = data && typeof data.vaults === "object" && data.vaults ? Object.values(data.vaults) : [];
  return vaults
    .filter((v) => v && typeof v.path === "string" && v.path)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0))
    .map((v) => v.path);
}

// Picks the vault: a remembered one that still exists is used as is; with
// exactly one known vault that one is used; otherwise the known vaults are
// listed (Enter = most recently used) or a folder can be typed/dragged in.
// Throws if the result isn't an Obsidian vault (no .obsidian folder).
async function chooseVault(prompter, { remembered = null, vaults, log = out, exists = fs.existsSync } = {}) {
  const known = vaults || parseVaultList(readTextOrEmpty(obsidianConfigPath()));
  let vault;
  if (remembered && exists(remembered)) {
    vault = remembered;
    log.debug(`Vault: ${vault} (remembered)`);
  } else if (known.length === 1) {
    vault = known[0];
    log.debug(`Vault: ${vault} (the only vault Obsidian knows about)`);
  } else if (known.length > 1) {
    console.log("\n  Vaults Obsidian knows about:");
    known.forEach((v, i) => console.log(`    ${i + 1}) ${v}`));
    const answer = (await prompter.ask("Vault number, or a vault folder [1]: ")).trim();
    const n = answer === "" ? 1 : Number(answer);
    vault = Number.isInteger(n) && n >= 1 && n <= known.length ? known[n - 1] : path.resolve(stripQuotes(answer));
  } else {
    vault = path.resolve(stripQuotes(await prompter.ask("Vault folder (drag it in here): ")));
  }
  if (!exists(path.join(vault, ".obsidian"))) {
    throw new Error(`${vault} doesn't look like an Obsidian vault (no .obsidian folder).`);
  }
  return vault;
}

// A file's text, or "" when it can't be read.
function readTextOrEmpty(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// npm
// ---------------------------------------------------------------------------

// How to start npm without a shell. npm is itself a Node program
// (npm-cli.js) that ships next to the Node binary, so the installers run it
// with the very Node that runs them: no PATH lookup, no npm.cmd, no shell.
//   Windows:      <dir of node.exe>\node_modules\npm\bin\npm-cli.js
//   macOS/Linux:  <prefix>/lib/node_modules/npm/bin/npm-cli.js (node in <prefix>/bin)
// Only if that file isn't found: macOS/Linux start `npm` from PATH (no shell
// needed there); Windows has to go through the shell, because npm.cmd can't
// be started otherwise (CVE-2024-27980). Then the command is one fixed string
// and every argument is checked against a strict pattern first — passing an
// argument list together with shell: true is what Node warns about (DEP0190),
// since those arguments would be concatenated unescaped.
const SAFE_NPM_ARG = /^[A-Za-z0-9:=._@/-]+$/;

// How to run npm: {command, args, shell} — npm-cli.js next to this Node
// binary when it is there (no shell), else npm itself (on Windows through
// the shell; the arguments are checked against SAFE_NPM_ARG).
function npmInvocation(args, { platform = process.platform, execPath = process.execPath, exists = fs.existsSync } = {}) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const cliCandidates =
    platform === "win32"
      ? [p.join(p.dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js")]
      : [p.join(p.dirname(execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")];
  const cli = cliCandidates.find((c) => exists(c));
  if (cli) return { command: execPath, args: [cli, ...args], shell: false };
  if (platform !== "win32") return { command: "npm", args, shell: false };
  for (const a of args) {
    if (!SAFE_NPM_ARG.test(a)) throw new Error(`Refusing to pass "${a}" to npm through the shell.`);
  }
  return { command: ["npm", ...args].join(" "), args: null, shell: true };
}

// Runs npm with its output captured. { status, output }.
function captureNpm(args, cwd, opts = {}) {
  const inv = npmInvocation(args, opts);
  const spawnOpts = {
    cwd,
    shell: inv.shell,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  };
  // A test run started from inside another test run would otherwise report
  // to the outer runner instead of printing its own summary.
  delete spawnOpts.env.NODE_TEST_CONTEXT;
  const r = inv.args === null ? spawnSync(inv.command, spawnOpts) : spawnSync(inv.command, inv.args, spawnOpts);
  if (r.error) throw new Error(`Couldn't run npm (${r.error.message}).`);
  return { status: r.status, output: `${r.stdout || ""}${r.stderr || ""}` };
}

// Runs npm and returns its exit status. Quiet: npm's own output is only shown
// when the command fails.
function runNpm(args, cwd, { verbose = false, log = out, ...opts } = {}) {
  if (verbose) {
    const inv = npmInvocation(args, opts);
    const spawnOpts = { cwd, shell: inv.shell, stdio: "inherit" };
    const r = inv.args === null ? spawnSync(inv.command, spawnOpts) : spawnSync(inv.command, inv.args, spawnOpts);
    if (r.error) throw new Error(`Couldn't run npm (${r.error.message}).`);
    return r.status;
  }
  const { status, output } = captureNpm(args, cwd, opts);
  if (status !== 0 && output.trim()) {
    log.warn(`Output of "npm ${args.join(" ")}":`);
    console.log(output.trim());
  }
  return status;
}

// Counts and failures from a test run's output — Node's test runner (spec or
// TAP reporter) and Jest. { counts: {tests, passed, failed, skipped} | null,
// failures: string | null }; null where the output didn't reveal it.
function summarizeTestOutput(output) {
  const text = String(output || "").replace(/\r\n/g, "\n");
  const num = (re) => {
    const all = [...text.matchAll(re)];
    return all.length ? Number(all[all.length - 1][1]) : null;
  };
  let counts = null;
  const nodeTests = num(/^(?:ℹ|#) tests (\d+)/gm);
  if (nodeTests !== null) {
    counts = { tests: nodeTests, passed: num(/^(?:ℹ|#) pass (\d+)/gm) ?? 0, failed: num(/^(?:ℹ|#) fail (\d+)/gm) ?? 0, skipped: num(/^(?:ℹ|#) skipped (\d+)/gm) ?? 0 };
  } else {
    const jest = [...text.matchAll(/^Tests:\s+(.*)$/gm)].pop();
    if (jest) {
      const part = (w) => Number((jest[1].match(new RegExp(`(\\d+) ${w}`)) || [0, 0])[1]);
      counts = { tests: part("total"), passed: part("passed"), failed: part("failed"), skipped: part("skipped") + part("todo") };
    }
  }

  let failures = null;
  const spec = text.indexOf("✖ failing tests:");
  if (spec >= 0) {
    failures = text.slice(spec + "✖ failing tests:".length).split(/\n(?:ℹ|#) tests \d+/)[0].trim();
  } else if (/^\s*not ok \d+/m.test(text)) {
    // TAP: each failing test's block, up to its closing "..."
    const blocks = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(\s*)not ok \d+ - (.*)$/);
      if (!m) continue;
      const block = [lines[i].trim()];
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\s*\.\.\.\s*$/.test(lines[j])) break;
        if (/^\s*(?:not )?ok \d+/.test(lines[j])) break;
        if (/^\s*(error|expected|actual|location|stack|code|name|failureType):/.test(lines[j]) || /^\s{4,}\S/.test(lines[j])) block.push(lines[j].replace(/^\s{2}/, ""));
      }
      blocks.push(block.slice(0, 25).join("\n"));
    }
    failures = blocks.join("\n\n");
  } else {
    const jest = text.indexOf("Summary of all failing tests");
    if (jest >= 0) failures = text.slice(jest).split(/\nTest Suites:/)[0].trim();
    else if (/^\s*●/m.test(text)) failures = text.slice(text.search(/^\s*●/m)).split(/\nTest Suites:/)[0].trim();
  }
  return { counts, failures: failures || null };
}

// Runs `npm <args>` as a test step. Success: one line with the count. Failure:
// the counts and only the failing tests (the whole output if it can't be
// parsed). Returns true when the tests passed.
function runTests(args, cwd, { label = "Tests", log = out, ...opts } = {}) {
  const { status, output } = captureNpm(args, cwd, opts);
  const { counts, failures } = summarizeTestOutput(output);
  const countText = counts
    ? `${counts.tests} tests${counts.failed ? `, ${counts.failed} failed` : ""}${counts.skipped ? `, ${counts.skipped} skipped` : ""}`
    : null;
  if (status === 0) {
    log.ok(`${label} passed${countText ? ` (${countText})` : ""}.`);
    return true;
  }
  log.warn(`${label} failed${countText ? ` (${countText})` : ""}:`);
  console.log((failures || output).trim());
  return false;
}

module.exports = {
  out,
  maskSecret,
  createPrompter,
  stripQuotes,
  isYes,
  appDataRoot,
  defaultTarget,
  installedClaudePackages,
  candidateConfigPaths,
  claudeDesktopInstalled,
  resolveConfigPath,
  chooseConfigPath,
  secretFromConfigs,
  deepEqual,
  writeIfChanged,
  copyIfChanged,
  syncFiles,
  filesDiffer,
  readClaudeConfig,
  planEntry,
  describeChanges,
  maskEntry,
  writeClaudeEntry,
  applyClaudeEntry,
  nodeWrapperContent,
  ensureNodeCommand,
  readWrapperTarget,
  wrapperCandidates,
  chooseWrapperDir,
  ensureNodeWrapper,
  obsidianConfigPath,
  parseVaultList,
  chooseVault,
  npmInvocation,
  captureNpm,
  runNpm,
  summarizeTestOutput,
  runTests,
};
